import type {LinuxDistribution, RuntimeName} from '#src/main.ts'

import {afterAll, beforeAll, describe, expect, test} from 'bun:test'
import {tmpdir} from 'node:os'

import * as path from 'forward-slash-path'
import fs from 'fs-extra'
import makeSshKeys from 'make-ssh-keys'

import {runProcess} from '#src/lib/remoteTarget/runProcess.ts'
import RemoteTarget from '#src/main.ts'

import {bunImage, runCommand, skipIntegration} from './lib/docker.ts'

type BaseCase = {
  expectedDistribution: LinuxDistribution
  image: string
  kind: 'apt' | 'arch' | 'nix'
}

type RuntimeCase = {
  binarySourcePath: string
  id: RuntimeName
  image: string
}

const baseCases: Array<BaseCase> = [
  {
    expectedDistribution: 'debian',
    image: 'ubuntu:26.10',
    kind: 'apt',
  },
  {
    expectedDistribution: 'debian',
    image: 'debian:13.8-slim',
    kind: 'apt',
  },
  {
    expectedDistribution: 'arch',
    image: 'archlinux:base-20261220.0.641360',
    kind: 'arch',
  },
  {
    expectedDistribution: 'unknown',
    image: 'nixos/nix:2.36.1',
    kind: 'nix',
  },
]
const runtimeCases: Array<RuntimeCase> = [
  {
    binarySourcePath: '/usr/local/bin/bun',
    id: 'bun',
    image: bunImage,
  },
  {
    binarySourcePath: '/usr/bin/deno',
    id: 'deno',
    image: 'denoland/deno:2.9.10',
  },
  {
    binarySourcePath: '/usr/local/bin/node',
    id: 'node',
    image: 'node:26.15.1-trixie-slim',
  },
]
const buildTimeoutMs = 1_500_000
const readyTimeoutMs = 90_000
const commandTimeoutMs = 120_000
const getDockerHostname = async () => {
  const dockerHost = Bun.env.DOCKER_HOST
  if (!dockerHost?.startsWith('ssh://')) {
    return
  }
  const sshConfig = await runCommand(['ssh', '-G', dockerHost])
  return /^hostname (?<hostname>.+)$/mu.exec(sshConfig)?.groups?.hostname
}
const dockerHostname = skipIntegration ? undefined : await getDockerHostname()
const getBaseSetupStep = ({kind}: BaseCase) => {
  if (kind === 'apt') {
    return String.raw`ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install --yes --no-install-recommends ca-certificates dropbear libatomic1 libstdc++6 procps \
 && rm -rf /var/lib/apt/lists/*`
  }
  if (kind === 'arch') {
    return `ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
RUN pacman -Syyu --noconfirm --needed ca-certificates dropbear gcc-libs procps-ng which`
  }
  return `ENV PATH=/usr/local/bin:/root/.nix-profile/bin:/nix/var/nix/profiles/default/bin:/nix/var/nix/profiles/default/sbin:/usr/bin:/bin
RUN nix-env -iA nixpkgs.dropbear nixpkgs.gcc.cc.lib nixpkgs.glibc nixpkgs.nix-ld nixpkgs.procps`
}
const getRuntimeBinaryPath = (runtimeCase: RuntimeCase) => `/opt/remote-target/runtime/${runtimeCase.id}`
const getRuntimeSetupStep = ({kind}: BaseCase, runtimeCase: RuntimeCase) => {
  const runtimeBinaryPath = getRuntimeBinaryPath(runtimeCase)
  if (kind === 'nix') {
    // The runtime cannot start without this wrapper script, so these cases also prove that discovery does not bypass it.
    return String.raw`RUN set -eux; \
  mkdir -p /lib64 /usr/local/bin; \
  cp "$(command -v nix-ld)" /lib64/ld-linux-x86-64.so.2; \
  NIX_LD="$(find /nix/store -name 'ld-linux-x86-64.so.2' | grep -v '/debug/' | tail -n 1)"; \
  NIX_LD_LIBRARY_PATH="$(dirname "$NIX_LD"):/root/.nix-profile/lib"; \
  { \
    echo '#!/bin/sh'; \
    echo "export NIX_LD=$NIX_LD"; \
    echo "export NIX_LD_LIBRARY_PATH=$NIX_LD_LIBRARY_PATH"; \
    echo 'exec ${runtimeBinaryPath} "$@"'; \
  } > /usr/local/bin/${runtimeCase.id}; \
  chmod +x /usr/local/bin/${runtimeCase.id}`
  }
  return `RUN ln -s ${runtimeBinaryPath} /usr/bin/${runtimeCase.id}`
}
const getSshServerSetupStep = ({kind}: BaseCase) => {
  if (kind === 'nix') {
    return String.raw`RUN set -eux; \
  mkdir -p /etc/dropbear /run/dropbear; \
  ROOT_SHELL="$(grep '^root:' /etc/passwd | cut -d: -f7)"; \
  printf '%s\n' "$ROOT_SHELL" /bin/sh > /etc/shells`
  }
  return 'RUN mkdir -p /etc/dropbear /run/dropbear'
}
const renderDockerfile = (baseCase: BaseCase, runtimeCase: RuntimeCase, authorizedKey: string) => {
  return String.raw`FROM ${runtimeCase.image} AS runtime
FROM ${baseCase.image}

${getBaseSetupStep(baseCase)}
COPY --from=runtime --chmod=755 ${runtimeCase.binarySourcePath} ${getRuntimeBinaryPath(runtimeCase)}
${getRuntimeSetupStep(baseCase, runtimeCase)}
${getSshServerSetupStep(baseCase)}

RUN set -eux; \
  mkdir -p /root/.ssh; \
  chmod 700 /root/.ssh; \
  printf '%s' '${Buffer.from(authorizedKey).toBase64()}' | base64 -d > /root/.ssh/authorized_keys; \
  chmod 600 /root/.ssh/authorized_keys

EXPOSE 22
CMD exec "$(command -v dropbear)" -F -E -R -s -g -p 22
`
}
const waitForSsh = async (target: RemoteTarget, containerName: string) => {
  const deadline = performance.now() + readyTimeoutMs
  while (true) {
    const result = await target.transport.runShellNeutralCommand(['true'], {timeoutMs: 5000})
    if (result.exitCode === 0) {
      return
    }
    if (performance.now() >= deadline) {
      const logs = await runProcess(['docker', 'logs', '--tail', '200', containerName], {timeoutMs: 5000})
      throw new Error(`SSH readiness failed.\n${result.stderr ?? ''}\n${logs.stdout ?? ''}\n${logs.stderr ?? ''}`)
    }
    await Bun.sleep(500)
  }
}
const createTarget = async (baseCase: BaseCase, runtimeCase: RuntimeCase, cleanup: AsyncDisposableStack) => {
  const containerName = `remote-target-matrix-${crypto.randomUUID()}`
  const imageTag = `remote-target-matrix:${containerName}`
  const {path: folder} = cleanup.use(await fs.promises.mkdtempDisposable(path.join(tmpdir(), 'remote-target-matrix-')))
  const keyFile = path.join(folder, 'id_ed25519')
  const sshConfigFile = path.join(folder, 'ssh_config')
  const {privateKey, publicKey} = await makeSshKeys({comment: containerName})
  await fs.writeFile(keyFile, `${privateKey.trimEnd()}\n`, {mode: 0o600})
  await fs.writeFile(sshConfigFile, '')
  cleanup.defer(async () => {
    await runProcess(['docker', 'image', 'rm', imageTag], {timeoutMs: commandTimeoutMs})
  })
  await runCommand(['docker', 'build', '--tag', imageTag, '-'], buildTimeoutMs, renderDockerfile(baseCase, runtimeCase, publicKey.trim()))
  cleanup.defer(async () => {
    await runProcess(['docker', 'rm', '--force', containerName], {timeoutMs: commandTimeoutMs})
  })
  await runCommand(['docker', 'run', '--detach', '--publish', `${dockerHostname ? '0.0.0.0' : '127.0.0.1'}::22`, '--name', containerName, imageTag])
  const endpoint = await runCommand(['docker', 'port', containerName, '22/tcp'])
  const options = {
    host: dockerHostname ?? '127.0.0.1',
    keyFile,
    knownHostsFile: path.join(folder, 'known_hosts'),
    port: Number(/:(?<port>\d+)$/mu.exec(endpoint)?.groups?.port),
    sshConfigFile,
    sshOptions: ['IdentitiesOnly=yes', 'LogLevel=ERROR'],
    user: 'root',
  }
  // The first connection stores the host key that the actual target then insists on.
  await waitForSsh(new RemoteTarget(options), containerName)
  const target = new RemoteTarget({
    ...options,
    strictHostKeyChecking: 'yes',
  })
  await target.init()
  return target
}
for (const baseCase of baseCases) {
  for (const runtimeCase of runtimeCases) {
    describe.skipIf(skipIntegration)(`${runtimeCase.id} on ${baseCase.image}`, () => {
      const cleanup = new AsyncDisposableStack
      let target: RemoteTarget
      beforeAll(async () => {
        target = await createTarget(baseCase, runtimeCase, cleanup)
      }, {timeout: buildTimeoutMs + readyTimeoutMs + commandTimeoutMs})
      afterAll(async () => {
        await cleanup.disposeAsync()
      }, {timeout: commandTimeoutMs})
      test('discovers the OS and shell and runs the only installed runtime', async () => {
        const discovery = target.getDiscovery()
        expect(discovery.os).toMatchObject({
          name: 'linux',
          distribution: baseCase.expectedDistribution,
        })
        expect(discovery.shell.name).toBe('sh')
        const runtime = target.getRuntime()
        expect(discovery.runtimes).toEqual([runtime])
        expect(runtime.name).toBe(runtimeCase.id)
        expect(path.isAbsolute(runtime.file)).toBe(true)
        expect(runtime.version).toBeTruthy()
        const result = await target.exec([runtimeCase.id, '--version'])
        expect(result.exitCode).toBe(0)
        expect(result.stdout).toContain(runtime.version)
        expect(result.stderr).toBeUndefined()
      }, {timeout: commandTimeoutMs})
      test('runs TypeScript with imports, exports and a top-level return', async () => {
        const result = await target.run(`
          import os from 'node:os'
          export const platform: string = os.platform()
          return os.release()
        `)
        expect(result.exports).toEqual({platform: 'linux'})
        expect(result.returnValue).toBe(target.getDiscovery().os.release)
      }, {timeout: commandTimeoutMs})
    })
  }
}
