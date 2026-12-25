/* eslint-disable unicorn/prefer-temporal -- Date is one of the transported types. */
import {expect, test} from 'bun:test'

import {runProcess} from '#src/lib/remoteTarget/runProcess.ts'
import {deserializeTransportValue, serializeTransportValue} from '#src/lib/remoteTarget/serialize.ts'

const wireRoundTrip = (value: unknown) => {
  // The JSON boundary is the behavior under test; structuredClone would hide wire losses.
  // eslint-disable-next-line unicorn/prefer-structured-clone
  return deserializeTransportValue(JSON.parse(JSON.stringify(serializeTransportValue(value))) as unknown)
}
test('the wire preserves rich values', () => {
  const values = {
    bigint: 10n,
    buffer: Buffer.from('hello'),
    bytes: Uint8Array.from([0, 255]),
    date: new Date(1000),
    envelopeLike: {
      __remoteTargetEnvelope: {
        data: 'user',
        type: 'date',
      },
    },
    floats: Float16Array.from([1, -2]),
    integers: BigInt64Array.from([1n, -2n]),
    map: new Map([[1, new Set(['nested'])]]),
    nan: Number.NaN,
    negativeInfinity: Number.NEGATIVE_INFINITY,
    nothing: undefined,
    pattern: /abc/iu,
    symbol: Symbol.for('demo'),
    url: new URL('https://example.com/demo'),
  }
  const copy = wireRoundTrip(values) as typeof values
  expect(copy).toEqual(values)
  expect(Buffer.isBuffer(copy.buffer)).toBe(true)
  expect(Object.hasOwn(copy, 'nothing')).toBe(true)
})
test('the wire preserves Temporal values including time zones and calendars', () => {
  for (const value of [
    Temporal.Duration.from('P1DT2H'),
    Temporal.Instant.from('2026-01-02T03:04:05.000000006Z'),
    Temporal.PlainDate.from('2026-01-02[u-ca=hebrew]'),
    Temporal.PlainDateTime.from('2026-01-02T03:04:05'),
    Temporal.PlainMonthDay.from('01-02'),
    Temporal.PlainTime.from('03:04:05'),
    Temporal.PlainYearMonth.from('2026-01'),
    Temporal.ZonedDateTime.from('2026-01-02T03:04:05+01:00[Europe/Berlin]'),
  ]) {
    const copy = wireRoundTrip(value) as typeof value
    expect(copy.constructor).toBe(value.constructor)
    expect(String(copy)).toBe(String(value))
  }
})
test('the wire preserves negative zero, invalid dates, sparse holes and view offsets', () => {
  expect(Object.is(wireRoundTrip(-0), -0)).toBe(true)
  expect((wireRoundTrip(new Date(Number.NaN)) as Date).getTime()).toBeNaN()
  const sparse: Array<unknown> = []
  sparse.length = 3
  sparse[1] = undefined
  const sparseCopy = wireRoundTrip(sparse) as typeof sparse
  expect(sparseCopy.length).toBe(3)
  expect(Object.keys(sparseCopy)).toEqual(['1'])
  const view = wireRoundTrip(new DataView(Uint8Array.from([1, 2, 3]).buffer, 1, 1)) as DataView
  expect(view.byteLength).toBe(1)
  expect(view.getUint8(0)).toBe(2)
})
test('errors keep their name, message, stack and cause', () => {
  const error = new TypeError('outer', {cause: new Error('inner')})
  const copy = wireRoundTrip(error) as Error
  expect(copy).toBeInstanceOf(Error)
  expect(copy.name).toBe('TypeError')
  expect(copy.message).toBe('outer')
  expect(copy.stack).toBe(error.stack)
  expect(copy.cause).toMatchObject({message: 'inner'})
})
test('cycles, functions and shared-reference identity remain deliberately lossy', () => {
  const shared = {value: 1}
  const input: Record<string, unknown> = {
    a: shared,
    b: shared,
    fn: () => {},
  }
  input.self = input
  const result = wireRoundTrip(input) as typeof input
  expect(result.a).toEqual(shared)
  expect(result.a).not.toBe(result.b)
  expect(result.self).toBe('[Circular]')
  expect(typeof result.fn).toBe('string')
})
test('malformed payloads are rejected', () => {
  for (const envelope of [
    {},
    {type: 'unknown'},
    {
      data: 'not base64!',
      type: 'buffer',
    },
    {
      data: '2026-01-02',
      name: 'Now',
      type: 'temporal',
    },
    {
      data: '',
      name: 'constructor',
      type: 'typedArray',
    },
  ]) {
    expect(() => deserializeTransportValue({__remoteTargetEnvelope: envelope})).toThrow()
  }
})
test('the serializer source stays self-contained when rebound under another name', async () => {
  const value = new Map([[1, new Set(['nested'])]])
  const result = await runProcess(['bun', '-'], {
    stdin: `const rebound = ${serializeTransportValue.toString()}
console.log(JSON.stringify(rebound(new Map([[1, new Set(['nested'])]]))))`,
  })
  expect(result.stderr).toBeUndefined()
  expect(deserializeTransportValue(JSON.parse(result.stdout!) as unknown)).toEqual(value)
})
