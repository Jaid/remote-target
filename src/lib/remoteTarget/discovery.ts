import type {TargetTransport} from '../transport/base/TargetTransport.ts'
import type {InvocationDeadline} from './InvocationDeadline.ts'
import type {DiscoveryInfo, LinuxDistribution, OsInfo, RuntimeInfo, RuntimeName, ShellInfo, ShellName} from './types.ts'

import {RemoteTargetError} from './RemoteTargetError.ts'
import {ResultFrame} from './ResultFrame.ts'
import {runProcess} from './runProcess.ts'

/** The sections that still have to be discovered. */
type DiscoverySections = Record<'os' | 'runtimes' | 'shell', boolean>

// Embedded remotely; all runtime dependencies and helper state remain inside this function.
async function collectDiscovery(timeoutMs: number, run: typeof runProcess, runtimeNames: Array<RuntimeName>, sections: DiscoverySections): Promise<Omit<DiscoveryInfo, 'bootstrapRuntime'>> {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const os = await import('node:os')
  const {default: process} = await import('node:process')
  const deadline = performance.now() + timeoutMs
  // These helpers must remain inside the function embedded on the target.
  // eslint-disable-next-line unicorn/consistent-function-scoping
  const normalizePath = (value: string) => value.replaceAll('\\', '/')
  const runtimes: Array<RuntimeInfo> = []
  if (sections.runtimes) {
    let current: RuntimeName = 'node'
    if (typeof Bun === 'object') {
      current = 'bun'
    } else if (typeof (globalThis as {Deno?: unknown}).Deno === 'object') {
      current = 'deno'
    }
    const firstLine = (value: string | undefined) => value?.split(/\r?\n/u).find(line => line.trim())?.trim()
    // Bun prepends a temporary folder with links to itself, named “bun” and “node”, which the shell of the target does not know about.
    const paths = Object.entries(process.env).find(([key]) => key.toLowerCase() === 'path')?.[1]?.split(path.delimiter).filter(directory => !/[/\\]bun-node-[^/\\]+[/\\]*$/u.test(directory)) ?? []
    const findExecutable = (name: string) => {
      const suffixes = process.platform === 'win32' ? ['', '.exe', '.com'] : ['']
      for (const directory of paths) {
        for (const suffix of suffixes) {
          const file = path.join(directory.replaceAll(/^"|"$/gu, ''), name + suffix)
          try {
            if (!fs.statSync(file).isFile()) {
              continue
            }
            fs.accessSync(file, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK)
            return file
          } catch {}
        }
      }
      // PATH takes precedence because it can contain a wrapper script that prepares the environment for the actual executable.
      if (name === current) {
        return process.execPath
      }
    }
    for (const name of runtimeNames) {
      const file = findExecutable(name)
      if (!file) {
        continue
      }
      const remaining = Math.ceil(deadline - performance.now())
      if (remaining <= 0) {
        throw new Error('Discovery timed out.')
      }
      const result = await run([file, '--version'], {
        timeoutMs: Math.min(2000, remaining),
        maxOutputBytes: 64_000,
      })
      if (result.failure && !(result.failure === 'spawn' && result.errorCode === 'ENOENT')) {
        throw new Error(result.stderr ?? 'Runtime probe failed.')
      }
      if (result.exitCode !== 0) {
        continue
      }
      let version = firstLine(result.stdout)
      if (name === 'deno') {
        version = version?.startsWith('deno ') ? version.slice(5) : undefined
      }
      if (!version || !(name === 'node' ? /^v\d/u : /^\d/u).test(version)) {
        continue
      }
      runtimes.push({
        file: normalizePath(file),
        name,
        version,
      })
    }
  }
  let osInfo: OsInfo = {name: 'unknown'}
  if (sections.os) {
    let distribution: LinuxDistribution = 'unknown'
    if (process.platform === 'linux') {
      try {
        const release: Record<string, string | undefined> = Object.fromEntries(fs.readFileSync('/etc/os-release', 'utf8').split(/\r?\n/u).flatMap(line => {
          const match = /^([A-Z_]+)=(.*)$/u.exec(line)
          if (!match) {
            return []
          }
          return [[match[1], match[2].replace(/^(["'])(.*)\1$/u, '$2')]]
        }))
        const ids = new Set([release.ID, ...release.ID_LIKE?.split(/\s+/u) ?? []])
        if (ids.has('nixos')) {
          distribution = 'nixos'
        } else if (ids.has('arch')) {
          distribution = 'arch'
        } else if (ids.has('debian') || ids.has('ubuntu')) {
          distribution = 'debian'
        }
      } catch {}
    }
    osInfo = process.platform === 'linux' ? {
      name: 'linux',
      distribution,
      release: os.release(),
    } : {
      name: process.platform === 'win32' ? 'windows' : 'unknown',
      release: os.release(),
    }
  }
  let shell: ShellInfo = {name: 'unknown'}
  if (sections.shell) {
    const shellFile = process.platform === 'win32' ? process.env.ComSpec : process.env.SHELL
    const basename = path.basename(shellFile ?? '').toLowerCase().replace(/\.exe$/u, '')
    const shellNames: Array<ShellName> = ['bash', 'cmd', 'fish', 'powershell', 'sh', 'zsh']
    shell = {
      name: shellNames.find(name => name === (basename === 'pwsh' ? 'powershell' : basename)) ?? 'unknown',
      ...shellFile ? {file: normalizePath(shellFile)} : {},
    }
  }
  return {
    os: osInfo,
    runtimes,
    shell,
  }
}

export const getRuntimeCommand = ({file, name}: RuntimeInfo) => {
  if (name === 'bun') {
    return [file, '-']
  }
  if (name === 'deno') {
    return [file, 'run', '-A', '-']
  }
  return [file, '--input-type=module', '-']
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null
const isDiscoveryInfo = (value: Record<string, unknown>): value is Omit<DiscoveryInfo, 'bootstrapRuntime'> => {
  if (!isRecord(value.os) || !isRecord(value.shell) || !Array.isArray(value.runtimes)) {
    return false
  }
  const {os, shell, runtimes} = value
  if (!['linux', 'unknown', 'windows'].includes(String(os.name)) || os.release !== undefined && typeof os.release !== 'string') {
    return false
  }
  if (os.name === 'linux' && !['arch', 'debian', 'nixos', 'unknown'].includes(String(os.distribution))) {
    return false
  }
  if (!['bash', 'cmd', 'fish', 'powershell', 'sh', 'unknown', 'zsh'].includes(String(shell.name)) || shell.file !== undefined && typeof shell.file !== 'string') {
    return false
  }
  return runtimes.every((runtime: unknown) => isRecord(runtime) && typeof runtime.file === 'string' && ['bun', 'deno', 'node'].includes(String(runtime.name)) && (runtime.version === undefined || typeof runtime.version === 'string'))
}

export const discoverTarget = async (transport: TargetTransport, bootstrapRuntime: RuntimeInfo, runtimeNames: Array<RuntimeName>, deadline: InvocationDeadline, sections: DiscoverySections): Promise<DiscoveryInfo> => {
  const frame = new ResultFrame(65_536)
  const result = await transport.runShellNeutralCommand(getRuntimeCommand(bootstrapRuntime), {
    ...deadline.options(),
    frame: frame.options(),
    maxOutputBytes: 65_536,
    requireStdinDelivery: true,
    stdin: `const run = ${runProcess.toString()}
const collect = ${collectDiscovery.toString()}
console.log(${JSON.stringify(frame.marker)} + JSON.stringify({ok: true, ...await collect(${deadline.remaining() ?? Number.POSITIVE_INFINITY}, run, ${JSON.stringify(runtimeNames)}, ${JSON.stringify(sections)})}))`,
  })
  const raw = frame.read(result, `Failed to discover target details using ${bootstrapRuntime.name}.`)
  if (!isDiscoveryInfo(raw)) {
    throw new RemoteTargetError('Invalid discovery payload.', result)
  }
  const runtimes = raw.runtimes
  return {
    bootstrapRuntime: runtimes.find(runtime => runtime.name === bootstrapRuntime.name) ?? bootstrapRuntime,
    os: raw.os,
    runtimes,
    shell: transport.getShell() ?? raw.shell,
  }
}

const probe = async (transport: TargetTransport, command: Array<string>, deadline: InvocationDeadline) => {
  const result = await transport.runShellNeutralCommand(command, {
    ...deadline.options(),
    maxOutputBytes: 65_536,
  })
  if (result.failure && !(result.failure === 'spawn' && result.errorCode === 'ENOENT') || result.exitCode === 255 || result.exitCode === 124) {
    throw new RemoteTargetError('Transport failed during runtime discovery.', result)
  }
  return result
}
const discoverOsWithoutRuntime = async (transport: TargetTransport, deadline: InvocationDeadline): Promise<OsInfo> => {
  const kernel = await probe(transport, ['uname', '-s'], deadline)
  if (kernel.exitCode === 0 && kernel.stdout?.trim().toLowerCase() === 'linux') {
    return {
      name: 'linux',
      distribution: 'unknown',
    }
  }
  const shellName = transport.getShell()?.name
  return {name: shellName === 'powershell' || shellName === 'cmd' ? 'windows' : 'unknown'}
}

export const discoverWithoutRuntime = async (transport: TargetTransport, deadline: InvocationDeadline, sections: DiscoverySections): Promise<DiscoveryInfo> => {
  const os: OsInfo = sections.os ? await discoverOsWithoutRuntime(transport, deadline) : {name: 'unknown'}
  return {
    os,
    runtimes: [],
    // Probing the OS makes the transport detect its shell.
    shell: transport.getShell() ?? {name: 'unknown'},
  }
}

export const probeBootstrapRuntime = async (transport: TargetTransport, runtimeNames: Array<RuntimeName>, deadline: InvocationDeadline, sections: DiscoverySections): Promise<DiscoveryInfo | undefined> => {
  for (const name of runtimeNames) {
    const result = await probe(transport, [name, '--version'], deadline)
    if (result.exitCode !== 0) {
      continue
    }
    const runtime: RuntimeInfo = {
      file: name,
      name,
      version: result.stdout?.trim().split(/\r?\n/u, 1)[0]?.replace(/^deno /u, ''),
    }
    // A runtime that starts but cannot execute discovery is not an absent runtime.
    return discoverTarget(transport, runtime, runtimeNames, deadline, sections)
  }
}
