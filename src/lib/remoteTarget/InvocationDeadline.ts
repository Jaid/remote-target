import type {InvocationControls, InvocationResult} from './types.ts'

import {RemoteTargetError} from './RemoteTargetError.ts'

export class InvocationTimeoutError extends RemoteTargetError {
  readonly owner: object

  constructor(message: string, result: InvocationResult, owner: object) {
    super(message, result)
    this.name = 'InvocationTimeoutError'
    this.owner = owner
  }
}

export class InvocationDeadline {
  static readonly maxTimeoutMs = 2_147_483_647

  readonly #options: InvocationControls
  readonly #owner: object
  readonly #startedAt = performance.now()

  constructor(options: InvocationControls = {}, owner = {}) {
    this.#options = options
    this.#owner = owner
    if (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 0 || options.timeoutMs > InvocationDeadline.maxTimeoutMs)) {
      throw new RangeError(`timeoutMs must be an integer between 0 and ${InvocationDeadline.maxTimeoutMs}.`)
    }
    this.check()
  }

  get elapsed() {
    return performance.now() - this.#startedAt
  }

  check() {
    this.#options.signal?.throwIfAborted()
    if (this.#options.timeoutMs !== undefined && this.elapsed >= this.#options.timeoutMs) {
      throw this.#timeoutError()
    }
  }

  options() {
    return {
      signal: this.#options.signal,
      timeoutMs: this.remaining(),
    }
  }

  remaining() {
    this.check()
    return this.#options.timeoutMs === undefined ? undefined : Math.max(1, Math.ceil(this.#options.timeoutMs - this.elapsed))
  }

  async wait<Value>(promise: Promise<Value>): Promise<Value> {
    const {signal, timeoutMs} = this.#options
    if (!signal && timeoutMs === undefined) {
      return promise
    }
    // Attach a rejection handler even when the deadline expired immediately after the work was started.
    void promise.catch(() => {})
    this.check()
    let timer: ReturnType<typeof setTimeout> | undefined
    let abort: (() => void) | undefined
    try {
      const result = await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          abort = () => reject(signal?.reason)
          signal?.addEventListener('abort', abort, {once: true})
          const remaining = this.remaining()
          if (remaining !== undefined) {
            timer = setTimeout(() => reject(this.#timeoutError()), remaining)
          }
        }),
      ])
      this.check()
      return result
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer)
      }
      if (abort) {
        signal?.removeEventListener('abort', abort)
      }
    }
  }

  #timeoutError() {
    const message = `Invocation timed out after ${this.#options.timeoutMs} ms.`
    return new InvocationTimeoutError(message, {
      duration: this.elapsed,
      exitCode: 124,
      failure: 'timeout',
      stderr: message,
      system: {pid: 0},
    }, this.#owner)
  }
}
