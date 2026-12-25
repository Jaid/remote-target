import type {RuntimeInfo, TransportCommandOptions} from '#src/main.ts'

import {expect, test} from 'bun:test'

import * as path from 'forward-slash-path'

import RemoteTarget, {RemoteTargetError} from '#src/main.ts'

import {RecordingLocalTransport, StaticTransport} from './lib/transports.ts'

class DelayedTransport extends RecordingLocalTransport {
  failures = 0
  override async runShellNeutralCommand(command: Array<string>, options?: TransportCommandOptions) {
    if (this.commands.length === 0) {
      await Bun.sleep(150)
    }
    if (this.failures > 0) {
      this.failures -= 1
      throw new Error('transient transport failure')
    }
    return super.runShellNeutralCommand(command, options)
  }
}
const createDelayed = () => {
  const transport = new DelayedTransport
  const target = new RemoteTarget('fixture', {transport})
  return {
    target,
    transport,
  }
}
const bunRuntime: RuntimeInfo = {
  file: process.execPath,
  name: 'bun',
}
test('results are unavailable before initialization', () => {
  const target = new RemoteTarget('local')
  expect(() => target.getRuntime()).toThrow('init()')
  expect(() => target.getDiscovery()).toThrow('init()')
})
test('runtimeCandidates constrain bootstrap probing and discovered runtimes', async () => {
  const transport = new RecordingLocalTransport
  const target = new RemoteTarget('fixture', {
    runtimeCandidates: ['node'],
    transport,
  })
  await target.init()
  expect(transport.commands[0]).toEqual(['node', '--version'])
  expect(transport.commands.some(command => command[0] === 'bun')).toBe(false)
  expect(target.getDiscovery().runtimes).toEqual([target.getRuntime()])
  expect(target.getDiscovery().bootstrapRuntime).toEqual(target.getRuntime())
  expect(target.getRuntime().name).toBe('node')
  expect(path.isAbsolute(target.getRuntime().file)).toBe(true)
})
test('assumed bootstrap runtime follows runtimeCandidates order', async () => {
  const transport = new RecordingLocalTransport
  const target = new RemoteTarget('fixture', {
    assumptions: {
      os: {name: 'unknown'},
      runtimes: [
        bunRuntime,
        {
          file: 'node',
          name: 'node',
        },
      ],
    },
    runtimeCandidates: ['node'],
    transport,
  })
  await target.init()
  expect(transport.commands[0]?.[0]).toBe('node')
  expect(target.getDiscovery().bootstrapRuntime?.name).toBe('node')
  expect(target.getRuntime().name).toBe('node')
})
test('complete assumptions skip discovery', async () => {
  const transport = new RecordingLocalTransport
  const assumptions = {
    os: {name: 'windows' as const},
    runtimes: [bunRuntime],
    shell: {name: 'powershell' as const},
  }
  const target = new RemoteTarget('fixture', {
    assumptions,
    transport,
  })
  await target.init()
  expect(transport.commands).toEqual([])
  expect(target.getRuntime()).toEqual(bunRuntime)
  expect(target.getDiscovery()).toEqual({
    ...assumptions,
    bootstrapRuntime: bunRuntime,
  })
})
test('partial assumptions discover missing pieces without rediscovering assumed runtimes', async () => {
  const transport = new RecordingLocalTransport
  const target = new RemoteTarget('fixture', {
    assumptions: {runtimes: [bunRuntime]},
    transport,
  })
  await target.init()
  expect(transport.commands).toEqual([[bunRuntime.file, '-']])
  expect(target.getDiscovery().runtimes).toEqual([bunRuntime])
  expect(target.getDiscovery().os.release).toBeTruthy()
})
test('partial assumptions take precedence over discovered values', async () => {
  const target = new RemoteTarget('fixture', {
    assumptions: {os: {name: 'unknown'}},
    runtimeCandidates: ['bun'],
    transport: new RecordingLocalTransport,
  })
  await target.init()
  expect(target.getDiscovery().os).toEqual({name: 'unknown'})
  expect(target.getRuntime().name).toBe('bun')
})
test('Windows is inferred from the shell when there is no runtime', async () => {
  class WindowsTransport extends StaticTransport {
    override getShell() {
      return {name: 'powershell' as const}
    }
  }
  const target = new RemoteTarget('fixture', {transport: new WindowsTransport({exitCode: 1})})
  await target.init()
  expect(target.getDiscovery()).toEqual({
    os: {name: 'windows'},
    runtimes: [],
    shell: {name: 'powershell'},
  })
})
test('concurrent and repeated initialization share one discovery, even without a runtime', async () => {
  const transport = new StaticTransport({exitCode: 1})
  const target = new RemoteTarget('fixture', {transport})
  await Promise.all([target.init(), target.init()])
  const commandCount = transport.commands.length
  await target.init()
  await target.exec(['missing'])
  expect(transport.commands.slice(commandCount)).toEqual([['missing']])
})
test('already-aborted run, exec and init calls do not start discovery', async () => {
  const {target, transport} = createDelayed()
  const reason = new Error('already canceled')
  const signal = AbortSignal.abort(reason)
  await expect(target.run('return 42', {signal})).rejects.toBe(reason)
  await expect(target.exec(['node', '--version'], {signal})).rejects.toBe(reason)
  await expect(target.init({signal})).rejects.toBe(reason)
  expect(transport.commands).toEqual([])
})
test('canceling one initialization waiter does not cancel other waiters', async () => {
  const {target} = createDelayed()
  const controller = new AbortController
  const reason = new Error('cancel one waiter')
  const first = target.init({signal: controller.signal})
  const second = target.init()
  controller.abort(reason)
  await expect(first).rejects.toBe(reason)
  await second
  expect(target.getDiscovery().runtimes.length).toBeGreaterThan(0)
})
test('invocation deadlines include initialization without poisoning the shared task', async () => {
  const {target} = createDelayed()
  await expect(target.run('return 42', {timeoutMs: 20})).rejects.toBeInstanceOf(RemoteTargetError)
  const exec = await target.exec(['node', '--version'], {timeoutMs: 20})
  expect(exec.exitCode).toBe(124)
  expect(exec.failure).toBe('timeout')
  const run = await target.run('return 42')
  expect(run.returnValue).toBe(42)
})
test('exec rejects a transport timeout during discovery instead of claiming the command ran', async () => {
  const timeout = {
    exitCode: 124,
    failure: 'timeout',
    stderr: 'transport timed out',
  } as const
  const transport = new StaticTransport(timeout)
  const target = new RemoteTarget('fixture', {transport})
  await expect(target.exec(['never-ran'])).rejects.toMatchObject({result: timeout})
  expect(transport.commands).not.toContainEqual(['never-ran'])
})
test('transient initialization failures can be retried', async () => {
  const {target, transport} = createDelayed()
  transport.failures = 1
  await expect(target.init()).rejects.toThrow('transient transport failure')
  await target.init()
  expect(target.getRuntime().file).toBeTruthy()
})
