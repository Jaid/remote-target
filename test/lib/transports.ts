import type {InvocationResult, TransportCommandOptions} from '#src/main.ts'

import {LocalTargetTransport, TargetTransport} from '#src/main.ts'

/** Runs locally and remembers every command. */
export class RecordingLocalTransport extends LocalTargetTransport {
  readonly commands: Array<Array<string>> = []
  override runShellNeutralCommand(command: Array<string>, options?: TransportCommandOptions) {
    this.commands.push([...command])
    return super.runShellNeutralCommand(command, options)
  }
}

/** Answers every command with the same result. */
export class StaticTransport extends TargetTransport {
  readonly commands: Array<Array<string>> = []
  readonly result: Omit<InvocationResult, 'duration' | 'system'>
  constructor(result: Omit<InvocationResult, 'duration' | 'system'>) {
    super()
    this.result = result
  }
  override runShellCommand(command: string, options?: TransportCommandOptions) {
    return this.runShellNeutralCommand([command], options)
  }
  override async runShellNeutralCommand(command: Array<string>, options?: TransportCommandOptions): Promise<InvocationResult> {
    this.commands.push([...command])
    const chunks = this.createChunkEmitter(command, options)
    if (this.result.stdout) {
      chunks.stdout(Buffer.from(this.result.stdout))
    }
    if (this.result.stderr) {
      chunks.stderr(Buffer.from(this.result.stderr))
    }
    return {
      ...this.result,
      duration: 0,
      system: {pid: 0},
    }
  }
}
