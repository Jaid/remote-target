import type {TargetTransport} from '../transport/base/TargetTransport.ts'
import type tinyhand from 'tinyhand'

export type SshShell = 'cmd' | 'fish' | 'posix' | 'powershell'

export type WindowsSession = 'desktop' | 'ssh'

export type RuntimeName = 'bun' | 'deno' | 'node'

export type ShellName = 'bash' | 'cmd' | 'fish' | 'powershell' | 'sh' | 'unknown' | 'zsh'

export type LinuxDistribution = 'arch' | 'debian' | 'nixos' | 'unknown'

export type OsInfo =
  | {
    distribution: LinuxDistribution
    name: 'linux'
    release?: string | undefined
  }
  | {
    name: 'unknown' | 'windows'
    release?: string | undefined
  }

export type ShellInfo = {
  file?: string | undefined
  name: ShellName
}

export type ProcessFailure = 'output-limit' | 'protocol' | 'signal' | 'spawn' | 'stdin' | 'stream' | 'timeout'
export type InvocationControls = {
  signal?: AbortSignal | undefined
  timeoutMs?: number | undefined
}

export type InvocationResult = {
  duration: number
  errorCode?: string | undefined
  exitCode: number
  failure?: ProcessFailure | undefined
  stderr?: string | undefined
  stdout?: string | undefined
  system: {pid: number}
}

export type ExecResult = InvocationResult & {command: Array<string>}

export type RuntimeInfo = {
  file: string
  name: RuntimeName
  version?: string | undefined
}

export type DiscoveryInfo = {
  bootstrapRuntime?: RuntimeInfo | undefined
  os: OsInfo
  runtimes: Array<RuntimeInfo>
  shell: ShellInfo
}

export type RemoteTargetAssumptions = {
  os?: OsInfo | undefined
  runtimes?: Array<RuntimeInfo> | undefined
  shell?: ShellInfo | undefined
}

export type RunResult = InvocationResult & {
  exports?: Record<string, unknown> | undefined
  inputCode: string
  normalizedCode: string
  returnValue?: unknown
  runtime: RuntimeInfo
}

export type RemoteTargetOptions = {
  assumptions: RemoteTargetAssumptions
  globals: Record<string, unknown>
  host: string
  initializationTimeoutMs: number
  keyFile?: string | undefined
  knownHostsFile?: string | undefined
  port?: number | undefined
  runtimeCandidates: Array<RuntimeName>
  sshConfigFile?: string | undefined
  sshOptions?: Array<string> | undefined
  sshShell?: SshShell | undefined
  strictHostKeyChecking?: 'accept-new' | 'yes' | undefined
  transport?: TargetTransport | undefined
  user?: string | undefined
  /** Where commands run on Windows SSH targets. `desktop` hands them to the SSH user's interactive desktop session if there is one, `ssh` keeps them in the non-interactive SSH session. Defaults to `desktop`. */
  windowsSession?: WindowsSession | undefined
}

export type RemoteTargetConstructorOptions = Omit<Partial<RemoteTargetOptions>, 'host'>
export type RemoteTargetInputOptions = {host: string} & Partial<RemoteTargetOptions>
export type RemoteTargetInput = tinyhand.Wrap<'host', RemoteTargetInputOptions>
export type RunInput = (() => unknown) | string

export type NormalizedRunInput = {
  exportsKey: string
  hasReturnValue: boolean
  inputCode: string
  normalizedCode: string
  returnValueKey: string
}

export type TransportCommandOptions = {
  /** Structured stdout framing used by RemoteTarget discovery/run/exec. Custom transports must honor this contract when these high-level APIs are used. */
  frame?: {
    marker: string
    maxBytes: number
    onError: (message: string) => void
    onFrame: (json: string) => void
  } | undefined
  maxOutputBytes?: number | undefined
  onStderrChunk?: ((chunk: Uint8Array) => void) | undefined
  onStdoutChunk?: ((chunk: Uint8Array) => void) | undefined
  /** Treat an early stdin closure as failed delivery rather than an ordinary unused pipe. */
  requireStdinDelivery?: boolean | undefined
  signal?: AbortSignal | undefined
  stdin?: string | undefined
  timeoutMs?: number | undefined
}

export type InvocationOptions = Omit<TransportCommandOptions, 'frame' | 'requireStdinDelivery'> & {
  /** Maximum JSON result size, separate from user stdout/stderr. Defaults to 16 million bytes. */
  maxResultBytes?: number | undefined
}
export type RunInvocationOptions = Omit<InvocationOptions, 'stdin'>
