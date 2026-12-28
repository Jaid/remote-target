import {spawnSync} from 'node:child_process'
import {tmpdir} from 'node:os'

import * as path from 'forward-slash-path'
import fs from 'fs-extra'

import packageMetadata from '../package.json' with {type: 'json'}

const root = path.resolve(import.meta.dir, '..')
const built = path.join(root, 'dist', packageMetadata.name, 'production')
const run = (command: [string, ...Array<string>], cwd: string) => {
  const [file, ...args] = command
  const result = spawnSync(file, args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120_000,
    killSignal: 'SIGKILL',
    maxBuffer: 4_000_000,
  })
  if (result.error || result.status !== 0) {
    throw new Error(`${command.join(' ')} failed.\n${result.stdout}\n${result.stderr}`, {cause: result.error})
  }
  console.log(`${command.join(' ')} passed.`)
}
await using temporary = await fs.promises.mkdtempDisposable(path.join(tmpdir(), 'remote-target-package-'))
const folder = path.enforceForwardSlashes(temporary.path)
run(['bun', 'run', 'build'], root)
run(['bun', 'pm', 'pack', '--destination', folder], built)
const consumer = path.join(folder, 'consumer')
const unrelated = path.join(folder, 'unrelated')
await fs.mkdir(consumer)
await fs.mkdir(unrelated)
await fs.writeJson(path.join(consumer, 'package.json'), {
  private: true,
  type: 'module',
})
run(['bun', 'add', '--linker', 'isolated', path.join(folder, `${packageMetadata.name}-${packageMetadata.version}.tgz`)], consumer)
// The minified build renames the functions that get embedded into remote programs, which the source tests cannot cover.
const smoke = `
import assert from 'node:assert/strict'
import RemoteTarget, {ContainerTransport, LocalTargetTransport, SshTargetTransport} from 'remote-target'

const run = await RemoteTarget.run('local', 'return {map: new Map([[1, new Set([2])]]), time: Temporal.Instant.fromEpochMilliseconds(1)}')
assert.deepEqual(run.returnValue.map, new Map([[1, new Set([2])]]))
assert.equal(run.returnValue.time.epochMilliseconds, 1)

const transport = new LocalTargetTransport
class ShellLoopback extends SshTargetTransport {
  runSsh(command, options) {
    return transport.runShellCommand(command, options)
  }
}
const shell = new ShellLoopback({host: 'fixture', sshShell: process.platform === 'win32' ? 'powershell' : 'posix', windowsSession: 'ssh'})
const argument = "one argument with 'quotes'"
const echoed = await shell.runShellNeutralCommand([process.execPath, '--eval', 'process.stdout.write(process.argv.at(-1))', argument], {timeoutMs: 30_000})
assert.equal(echoed.exitCode, 0, echoed.stderr)
assert.equal(echoed.stdout, argument)

const loopback = new RemoteTarget('loopback', {transport, runtimeCandidates: ['bun']})
await loopback.init()
const streamed = []
transport.on('stdout', event => streamed.push(event.chunk))
const exec = await loopback.exec(['bun', '--eval', 'process.stdin.pipe(process.stdout)'], {stdin: 'hello stdin', timeoutMs: 10_000})
assert.equal(exec.exitCode, 0)
assert.equal(exec.stdout, 'hello stdin')
assert.equal(Buffer.concat(streamed).toString(), 'hello stdin')

const container = new ContainerTransport('fixture', {dockerCommand: ['bun', '--eval', 'process.stdout.write("42")', '--']})
const invocation = await container.runShellNeutralCommand(['bun', '-'], {stdin: 'program', timeoutMs: 10_000})
assert.equal(invocation.stdout, '42')
`
await fs.writeFile(path.join(consumer, 'smoke.mjs'), smoke)
run(['bun', path.join(consumer, 'smoke.mjs')], unrelated)
run(['node', path.join(consumer, 'smoke.mjs')], unrelated)
const declarations = `
import type {ContainerTransportOptions, DiscoveryInfo, InvocationResult, RemoteTargetAssumptions, RuntimeInfo, TransportChunkEvent} from 'remote-target'
import RemoteTarget, {ContainerTransport, LocalTargetTransport, RemoteTargetError, SshTargetTransport, TargetTransport} from 'remote-target'

class CustomTransport extends LocalTargetTransport {}
const transport: TargetTransport = new CustomTransport
const target = new RemoteTarget('local', {initializationTimeoutMs: 30_000, sshShell: 'posix', transport})
await target.init({timeoutMs: 10_000})
export const discovery: DiscoveryInfo = target.getDiscovery()
export const runtime: RuntimeInfo = target.getRuntime()
export const invocation: InvocationResult = await target.transport.runShellNeutralCommand([runtime.file, '-'], {signal: undefined, stdin: 'console.log(42)'})
export const unsubscribe = transport.on('stdout', (event: TransportChunkEvent) => void event.invocationId)
export const sshClass: typeof SshTargetTransport = SshTargetTransport
export const error = new RemoteTargetError('failure', invocation)
const containerOptions: ContainerTransportOptions = {container: 'fixture', dockerCommand: ['docker', '--context', 'nas'], user: '1000:1000'}
export const container: TargetTransport = new ContainerTransport(containerOptions)
const assumptions: RemoteTargetAssumptions = {os: {name: 'unknown'}, runtimes: [{file: 'bun', name: 'bun'}], shell: {name: 'unknown'}}
export const assumed = new RemoteTarget('assumed', {assumptions, runtimeCandidates: ['bun'], transport: container})
`
await fs.writeFile(path.join(consumer, 'smoke.ts'), declarations)
await fs.writeJson(path.join(consumer, 'tsconfig.json'), {
  compilerOptions: {
    exactOptionalPropertyTypes: true,
    module: 'nodenext',
    noEmit: true,
    strict: true,
    target: 'esnext',
  },
  files: ['smoke.ts'],
})
run(['bun', 'check', '--no-script'], consumer)
