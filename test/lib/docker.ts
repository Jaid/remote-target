import packageMetadata from '#root/package.json' with {type: 'json'}
import {runProcess} from '#src/lib/remoteTarget/runProcess.ts'

export const skipIntegration = Bun.env.REMOTE_TARGET_SKIP_INTEGRATION === '1'
export const bunImage = `oven/bun:${packageMetadata.packageManager.slice('bun@'.length)}`

export const runCommand = async (command: Array<string>, timeoutMs = 30_000, stdin?: string) => {
  const result = await runProcess(command, {
    timeoutMs,
    stdin,
    requireStdinDelivery: stdin !== undefined,
    maxOutputBytes: 2_000_000,
  })
  if (result.exitCode !== 0) {
    throw new Error(`Exit code ${result.exitCode} from ${JSON.stringify(command)}\n${result.stdout ?? ''}\n${result.stderr ?? ''}`)
  }
  return result.stdout?.trim() ?? ''
}
