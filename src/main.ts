import type {DiscoveryInfo, ExecResult, InvocationControls, InvocationOptions, RemoteTargetAssumptions, RemoteTargetConstructorOptions, RemoteTargetInput, RemoteTargetOptions, RunInput, RunInvocationOptions, RunResult, RuntimeInfo, RuntimeName, SshShell, WindowsSession} from './lib/remoteTarget/types.ts'
import type {TargetTransport} from './lib/transport/base/TargetTransport.ts'

import {enforceForwardSlashes} from 'forward-slash-path'
import optis from 'optis'
import tinyhand from 'tinyhand'

import {discoverTarget, discoverWithoutRuntime, getRuntimeCommand, probeBootstrapRuntime} from './lib/remoteTarget/discovery.ts'
import {InvocationDeadline, InvocationTimeoutError} from './lib/remoteTarget/InvocationDeadline.ts'
import {normalizeRunInput} from './lib/remoteTarget/normalize.ts'
import {RemoteTargetError} from './lib/remoteTarget/RemoteTargetError.ts'
import {isInvocationResult, ResultFrame} from './lib/remoteTarget/ResultFrame.ts'
import {deserializeTransportValue} from './lib/remoteTarget/serialize.ts'
import {buildExecWrapper, buildRunWrapper} from './lib/remoteTarget/wrappers.ts'
import {LocalTargetTransport} from './lib/transport/LocalTargetTransport.ts'
import {SshTargetTransport} from './lib/transport/SshTargetTransport.ts'
import {validateCommand} from './lib/transport/validateCommand.ts'

const supportedRuntimeNames = ['bun', 'node', 'deno'] as const satisfies Array<RuntimeName>
const normalizeRuntimeCandidates = (value: Array<RuntimeName> | undefined) => {
  const candidates = [...new Set(value ?? supportedRuntimeNames)]
  for (const candidate of candidates) {
    if (!supportedRuntimeNames.includes(candidate)) {
      throw new Error(`Unsupported runtime candidate: ${candidate}`)
    }
  }
  return candidates.length === 0 ? [...supportedRuntimeNames] : candidates
}
const pickRuntime = (runtimes: Array<RuntimeInfo>, candidates: Array<RuntimeName>) => candidates.map(name => runtimes.find(runtime => runtime.name === name)).find(runtime => runtime !== undefined)
const getExecCommandTimeout = (remaining: number | undefined) => {
  if (remaining === undefined) {
    return
  }
  const resultFlushReserve = Math.min(100, Math.max(1, Math.floor(remaining / 2)))
  return Math.max(1, remaining - resultFlushReserve)
}
const optionsSchema = optis({
  defaults: {
    assumptions: {},
    globals: {},
    initializationTimeoutMs: 30_000,
    runtimeCandidates: [...supportedRuntimeNames] as Array<RuntimeName>,
  },
  normalizations: {
    assumptions: (value: RemoteTargetAssumptions | undefined) => ({
      ...value,
      ...value?.os ? {os: {...value.os}} : {},
      ...value?.runtimes ? {runtimes: value.runtimes.map(runtime => ({...runtime}))} : {},
      ...value?.shell ? {shell: {...value.shell}} : {},
    }),
    globals: (value: Record<string, unknown> | undefined) => ({...value}),
    host: (value: string) => value.trim(),
    keyFile: (value: string | undefined) => {
      return value ? enforceForwardSlashes(value) : undefined
    },
    knownHostsFile: (value: string | undefined) => {
      return value ? enforceForwardSlashes(value) : undefined
    },
    runtimeCandidates: normalizeRuntimeCandidates,
    user: (value: string | undefined) => value?.trim() || undefined,
  },
  optional: {
    keyFile: undefined as string | undefined,
    knownHostsFile: undefined as string | undefined,
    port: undefined as number | undefined,
    sshConfigFile: undefined as string | undefined,
    sshOptions: undefined as Array<string> | undefined,
    sshShell: undefined as SshShell | undefined,
    strictHostKeyChecking: undefined as 'accept-new' | 'yes' | undefined,
    transport: undefined as TargetTransport | undefined,
    user: undefined as string | undefined,
    windowsSession: undefined as WindowsSession | undefined,
  },
  required: {host: ''},
})
class RemoteTarget {
  static exec(target: RemoteTargetInput, command: Array<string>, options?: RemoteTargetConstructorOptions, invocationOptions?: InvocationOptions) {
    return new RemoteTarget(target, options).exec(command, invocationOptions)
  }

  static run(target: RemoteTargetInput, input: RunInput, options?: RemoteTargetConstructorOptions, invocationOptions?: RunInvocationOptions) {
    return new RemoteTarget(target, options).run(input, invocationOptions)
  }

  readonly options: RemoteTargetOptions
  readonly transport: TargetTransport
  #discovery: DiscoveryInfo | undefined
  #initializationPromise: Promise<this> | undefined
  #runtime: RuntimeInfo | undefined

  constructor(input: RemoteTargetInput, extraOptions: RemoteTargetConstructorOptions = {}) {
    this.options = optionsSchema.process({
      ...tinyhand('host', input),
      ...extraOptions,
    })
    if (this.options.host.length === 0) {
      throw new Error('Expected a non-empty host.')
    }
    if (!Number.isSafeInteger(this.options.initializationTimeoutMs) || this.options.initializationTimeoutMs < 1 || this.options.initializationTimeoutMs > InvocationDeadline.maxTimeoutMs) {
      throw new RangeError(`initializationTimeoutMs must be an integer between 1 and ${InvocationDeadline.maxTimeoutMs}.`)
    }
    this.transport = this.options.transport ?? (this.options.host === 'local' ? new LocalTargetTransport : new SshTargetTransport(this.options))
  }

  async exec(command: Array<string>, invocationOptions: InvocationOptions = {}): Promise<ExecResult> {
    validateCommand(command)
    const deadlineOwner = {}
    try {
      const deadline = new InvocationDeadline(invocationOptions, deadlineOwner)
      const frame = this.options.host === 'local' ? undefined : new ResultFrame(invocationOptions.maxResultBytes)
      const runtime = frame ? (await deadline.wait(this.init())).getDiscovery().bootstrapRuntime : undefined
      if (!frame || !runtime) {
        const result = await this.transport.runShellNeutralCommand(command, {
          ...invocationOptions,
          ...deadline.options(),
        })
        return {
          ...result,
          command,
          duration: deadline.elapsed,
        }
      }
      const wrapper = buildExecWrapper(command, frame.marker, {
        ...invocationOptions,
        timeoutMs: getExecCommandTimeout(deadline.remaining()),
      })
      const invocation = await this.runProgram(runtime, wrapper, frame, deadline, invocationOptions)
      if (invocation.exitCode === 124) {
        return {
          ...invocation,
          command,
        }
      }
      const payload = frame.read(invocation, `Remote command execution failed on ${this.options.host}.`)
      if (!isInvocationResult(payload.result)) {
        throw new RemoteTargetError('Invalid exec() result envelope.', invocation)
      }
      return {
        ...payload.result,
        command,
        duration: deadline.elapsed,
      }
    } catch (error) {
      invocationOptions.signal?.throwIfAborted()
      if (error instanceof InvocationTimeoutError && error.owner === deadlineOwner) {
        return {
          ...error.result,
          command,
        }
      }
      throw error
    }
  }

  getDiscovery() {
    if (!this.#discovery) {
      throw new Error('Target has not been initialized yet. Call init() first.')
    }
    return this.#discovery
  }

  getRuntime() {
    if (!this.#runtime) {
      throw new Error('Runtime has not been resolved yet. Call init() or run() first.')
    }
    return this.#runtime
  }

  async init(options: InvocationControls = {}) {
    const deadline = new InvocationDeadline(options)
    this.#initializationPromise ??= this.initialize().catch((error: unknown) => {
      this.#initializationPromise = undefined
      throw error
    })
    return deadline.wait(this.#initializationPromise)
  }

  async run(input: RunInput, invocationOptions: RunInvocationOptions = {}): Promise<RunResult> {
    const deadline = new InvocationDeadline(invocationOptions)
    const frame = new ResultFrame(invocationOptions.maxResultBytes)
    await deadline.wait(this.init())
    const runtime = this.#runtime
    if (!runtime) {
      const available = this.#discovery?.runtimes.map(item => item.name).join(', ') || 'none'
      throw new Error(`No compatible runtime found on ${this.options.host}. Requested candidates: ${this.options.runtimeCandidates.join(', ')}. Available runtimes: ${available}.`)
    }
    const normalized = await deadline.wait(normalizeRunInput(input))
    const wrapper = buildRunWrapper(normalized.normalizedCode, this.options.globals, frame.marker, normalized.exportsKey, normalized.returnValueKey, runtime.name)
    const invocation = await this.runProgram(runtime, wrapper, frame, deadline, invocationOptions)
    const payload = frame.read(invocation, `Remote script execution failed on ${this.options.host}.`)
    try {
      return {
        ...invocation,
        exports: deserializeTransportValue(payload.exports) as Record<string, unknown> | undefined,
        inputCode: normalized.inputCode,
        normalizedCode: normalized.normalizedCode,
        returnValue: normalized.hasReturnValue ? deserializeTransportValue(payload.returnValue) : undefined,
        runtime,
      }
    } catch (error) {
      throw new RemoteTargetError('Invalid run() value encoding.', invocation, {cause: error})
    }
  }

  private async initialize() {
    const {assumptions, initializationTimeoutMs, runtimeCandidates} = this.options
    const {os, runtimes, shell = this.transport.getShell()} = assumptions
    const bootstrapRuntime = runtimes && pickRuntime(runtimes, runtimeCandidates)
    if (os && runtimes && shell) {
      this.#discovery = {
        bootstrapRuntime,
        os,
        runtimes,
        shell,
      }
    } else {
      const deadline = new InvocationDeadline({timeoutMs: initializationTimeoutMs})
      const sections = {
        os: !os,
        runtimes: !runtimes,
        shell: !shell,
      }
      let discovered: DiscoveryInfo | undefined
      if (bootstrapRuntime) {
        discovered = await deadline.wait(discoverTarget(this.transport, bootstrapRuntime, runtimeCandidates, deadline, sections))
      } else if (!runtimes) {
        discovered = await deadline.wait(probeBootstrapRuntime(this.transport, runtimeCandidates, deadline, sections))
      }
      discovered ??= await deadline.wait(discoverWithoutRuntime(this.transport, deadline, sections))
      this.#discovery = {
        bootstrapRuntime: bootstrapRuntime ?? discovered.bootstrapRuntime,
        os: os ?? discovered.os,
        runtimes: runtimes ?? discovered.runtimes,
        shell: shell ?? discovered.shell,
      }
    }
    this.#runtime = pickRuntime(this.#discovery.runtimes, runtimeCandidates)
    return this
  }

  private async runProgram(runtime: RuntimeInfo, stdin: string, frame: ResultFrame, deadline: InvocationDeadline, options: RunInvocationOptions) {
    const invocation = await this.transport.runShellNeutralCommand(getRuntimeCommand(runtime), {
      ...deadline.options(),
      frame: frame.options(),
      maxOutputBytes: options.maxOutputBytes,
      onStderrChunk: options.onStderrChunk,
      onStdoutChunk: options.onStdoutChunk,
      requireStdinDelivery: true,
      stdin,
    })
    return {
      ...invocation,
      duration: deadline.elapsed,
    }
  }
}

export default RemoteTarget
export {RemoteTargetError} from './lib/remoteTarget/RemoteTargetError.ts'

export type * from './lib/remoteTarget/types.ts'
export type {TransportChunkEvent, TransportChunkListener, TransportChunkStream, TransportCommand} from './lib/transport/base/TargetTransport.ts'

export {TargetTransport} from './lib/transport/base/TargetTransport.ts'

export {ContainerTransport} from './lib/transport/ContainerTransport.ts'
export type {ContainerTransportOptions} from './lib/transport/ContainerTransport.ts'

export {LocalTargetTransport} from './lib/transport/LocalTargetTransport.ts'
export type {SshTargetTransportOptions} from './lib/transport/SshTargetTransport.ts'
export {SshTargetTransport} from './lib/transport/SshTargetTransport.ts'
