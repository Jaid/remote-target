import {expect, test} from 'bun:test'
import {sep} from 'node:path'

import {normalizeRunInput} from '#src/lib/remoteTarget/normalize.ts'
import RemoteTarget, {RemoteTargetError} from '#src/main.ts'

import {RecordingLocalTransport} from './lib/transports.ts'

const getFailure = async (invocation: Promise<unknown>) => {
  const error: unknown = await invocation.then(() => undefined, (error_: unknown) => error_)
  if (!(error instanceof RemoteTargetError)) {
    throw new Error('Expected a RemoteTargetError.', {cause: error})
  }
  return error
}
test('constructor merges and normalizes options', () => {
  const {options} = new RemoteTarget({
    host: ' nas ',
    keyFile: String.raw`C:\Users\jaid\.ssh\id_lan`,
    port: 2222,
  }, {
    globals: {password: 'correct horse battery staple'},
    runtimeCandidates: ['node', 'node'],
  })
  expect(options).toMatchObject({
    globals: {password: 'correct horse battery staple'},
    host: 'nas',
    keyFile: 'C:/Users/jaid/.ssh/id_lan',
    port: 2222,
    runtimeCandidates: ['node'],
  })
})
test('run accepts a function', async () => {
  const result = await RemoteTarget.run('local', () => ({platform: process.platform}))
  expect(result.returnValue).toEqual({platform: process.platform})
})
test('run accepts a script of a megabyte', async () => {
  const length = 1_000_000
  const result = await RemoteTarget.run('local', `return ${JSON.stringify('x'.repeat(length))}.length`)
  expect(result.returnValue).toBe(length)
})
test('run compiles TSX without React and without colliding with user bindings', async () => {
  const result = await RemoteTarget.run('local', `
    const __remoteTargetJsx: number = 5
    const __remoteTargetFragment = 6
    export default <span className="demo">{__remoteTargetJsx + __remoteTargetFragment}</span>
  `)
  expect(result.exports).toEqual({
    default: {
      props: {
        children: 11,
        className: 'demo',
      },
      type: 'span',
    },
  })
})
test('only the actual final expression becomes an implicit return value', async () => {
  const result = await RemoteTarget.run('local', 'function answer() { return 42 }\nanswer()')
  expect(result.returnValue).toBe(42)
  for (const source of ['1; const later = 2', '1; type Later = number', 'import type {X} from "./types-only.ts"; 1']) {
    expect((await normalizeRunInput(source)).hasReturnValue).toBe(false)
  }
})
test('top-level returns terminate execution and keep earlier exports', async () => {
  const result = await RemoteTarget.run('local', `
    export const value = 4
    if (value === 4) return value
    throw new Error('continued')
  `)
  expect(result.exports).toEqual({value: 4})
  expect(result.returnValue).toBe(4)
})
test('TypeScript exports retain live values but never load type-only modules', async () => {
  const result = await RemoteTarget.run('local', `
    export type {Settings} from './types-only.ts'
    export {type Input} from './types-only.ts'
    export type * from './types-only.ts'
    export declare const ambient: string
    export {sep as separator, type ParsedPath} from 'node:path'
    export enum State {ready = 'ready'}
    export let value: State | undefined
    value = State.ready
  `)
  expect(result.exports).toEqual({
    separator: sep,
    State: {ready: 'ready'},
    value: 'ready',
  })
})
test('globals keep their structure', async () => {
  const result = await RemoteTarget.run('local', `
    export const href = website.href
    export const mapValue = lookup.get('a')
    export const matched = pattern.test('---AbC---')
    export const setValue = tags.has('x')
    export const time = releasedAt.getTime()
    return double(amount)
  `, {
    globals: {
      amount: 5n,
      double: (value: bigint) => value * 2n,
      lookup: new Map([['a', 3]]),
      pattern: /abc/iu,
      // eslint-disable-next-line unicorn/prefer-temporal
      releasedAt: new Date(1000),
      tags: new Set(['x', 'y']),
      website: new URL('https://example.com/demo'),
    },
  })
  expect(result.exports).toEqual({
    href: 'https://example.com/demo',
    mapValue: 3,
    matched: true,
    setValue: true,
    time: 1000,
  })
  expect(result.returnValue).toBe(10n)
})
test('invalid commands fail before discovery or execution', async () => {
  const transport = new RecordingLocalTransport
  const target = new RemoteTarget('fixture', {transport})
  for (const command of [[], [''], ['tool', 'before\0after']]) {
    await expect(target.exec(command)).rejects.toBeInstanceOf(TypeError)
  }
  expect(transport.commands).toEqual([])
})
test('exec preserves argv boundaries', async () => {
  const result = await RemoteTarget.exec('local', [process.execPath, '--eval', 'console.log(JSON.stringify(Bun.argv.slice(1)))', 'hello world', 'two'])
  expect(result.exitCode).toBe(0)
  expect(result.stdout).toBe('["hello world","two"]\n')
})
test('runtime-backed exec lets the command timeout frame preserve partial output', async () => {
  const target = new RemoteTarget('fixture', {
    runtimeCandidates: ['bun'],
    transport: new RecordingLocalTransport,
  })
  await target.init()
  const result = await target.exec([process.execPath, '--eval', 'process.stdout.write("started"); setTimeout(() => {}, 5000)'], {timeoutMs: 500})
  expect(result.exitCode).toBe(124)
  expect(result.failure).toBe('timeout')
  expect(result.stdout).toBe('started')
})
test('normalization consumes the deadline before an execution process is started', async () => {
  const transport = new RecordingLocalTransport
  const target = new RemoteTarget('fixture', {transport})
  await target.init()
  const commandCount = transport.commands.length
  const source = `return ${JSON.stringify('x'.repeat(1_000_000))}.length`
  const failure = await getFailure(target.run(source, {timeoutMs: 1}))
  expect(failure.result.failure).toBe('timeout')
  expect(transport.commands.length).toBe(commandCount)
})
for (const runtime of ['bun', 'node', 'deno'] as const) {
  const target = new RemoteTarget('local', {runtimeCandidates: [runtime]})
  test.skipIf(!Bun.which(runtime))(`${runtime}: run output budgets exclude structured results`, async () => {
    const result = await target.run('import {Buffer} from "node:buffer"; return {buffer: Buffer.from("hello"), nested: new Map([["a", new Set([1])]]), time: Temporal.Instant.fromEpochMilliseconds(1)}', {maxOutputBytes: 0})
    expect(result.runtime.name).toBe(runtime)
    const {time, ...value} = result.returnValue as {time: Temporal.Instant}
    expect(value).toEqual({
      buffer: Buffer.from('hello'),
      nested: new Map([['a', new Set([1])]]),
    })
    expect(time.epochMilliseconds).toBe(1)
    expect(result.stdout).toBeUndefined()
    expect(result.exitCode).toBe(0)
  })
  test.skipIf(!Bun.which(runtime))(`${runtime}: run failures retain diagnostics and status`, async () => {
    await target.init()
    const exited = await getFailure(target.run('process.exitCode = 7; return 42'))
    expect(exited.exitCode).toBe(7)
    expect(exited.result.failure).toBeUndefined()
    const timedOut = await getFailure(target.run('await new Promise(resolve => setTimeout(resolve, 5000))', {timeoutMs: 250}))
    expect(timedOut.exitCode).toBe(124)
    expect(timedOut.result.failure).toBe('timeout')
    const outputLimited = await getFailure(target.run('console.log("abcdefghijkl"); return 42', {maxOutputBytes: 3}))
    expect(outputLimited.result.failure).toBe('output-limit')
    const resultLimited = await getFailure(target.run('return "x".repeat(10000)', {maxResultBytes: 100}))
    expect(resultLimited.result.failure).toBe('protocol')
    const unframed = await getFailure(target.run('process.exit(0)'))
    expect(unframed.exitCode).toBe(0)
    const thrown = await getFailure(target.run('process.stdout.write("partial"); throw new Error("boom")'))
    expect(thrown.stdout).toBe('partial')
    expect(thrown.cause).toMatchObject({message: 'boom'})
  }, 15_000)
}
