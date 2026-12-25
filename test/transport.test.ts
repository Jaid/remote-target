import type {TransportChunkEvent} from '#src/main.ts'

import {expect, test} from 'bun:test'

import RemoteTarget, {LocalTargetTransport} from '#src/main.ts'

import {StaticTransport} from './lib/transports.ts'

test('chunk events and invocation callbacks receive the output of independent transports', async () => {
  const transport = new StaticTransport({
    exitCode: 0,
    stderr: 'err',
    stdout: 'out',
  })
  const target = new RemoteTarget('fixture', {transport})
  expect(target.transport).toBe(transport)
  const events: Array<TransportChunkEvent> = []
  const callbackChunks: Array<string> = []
  const unsubscribe = transport.on('stdout', event => events.push(event))
  transport.on('stderr', event => events.push(event))
  const command = ['demo', 'argument']
  await transport.runShellNeutralCommand(command, {
    onStderrChunk: chunk => callbackChunks.push(`stderr:${Buffer.from(chunk).toString()}`),
    onStdoutChunk: chunk => callbackChunks.push(`stdout:${Buffer.from(chunk).toString()}`),
  })
  expect(callbackChunks).toEqual(['stdout:out', 'stderr:err'])
  expect(events.map(event => `${event.stream}:${Buffer.from(event.chunk).toString()}`)).toEqual(callbackChunks)
  expect(events.map(event => event.command)).toEqual([command, command])
  expect(events[1]?.invocationId).toBe(events[0].invocationId)
  unsubscribe()
  await transport.runShellNeutralCommand(command)
  expect(events.map(event => event.stream)).toEqual(['stdout', 'stderr', 'stderr'])
  expect(events[2]?.invocationId).not.toBe(events[0].invocationId)
})
test('runtime-backed exec forwards the output of the command without its protocol', async () => {
  class DerivedTransport extends LocalTargetTransport {}
  const transport = new DerivedTransport
  const target = new RemoteTarget('fixture', {
    runtimeCandidates: ['bun'],
    transport,
  })
  await target.init()
  const events: Array<TransportChunkEvent> = []
  const callbackChunks: Array<Uint8Array> = []
  transport.on('stdout', event => events.push(event))
  transport.on('stderr', event => events.push(event))
  const result = await target.exec([process.execPath, '--eval', 'process.stdout.write("out"); process.stderr.write("err")'], {onStdoutChunk: chunk => callbackChunks.push(chunk)})
  expect(result.stdout).toBe('out')
  expect(result.stderr).toBe('err')
  expect(Buffer.concat(callbackChunks).toString()).toBe('out')
  const joinStream = (stream: string) => Buffer.concat(events.filter(event => event.stream === stream).map(event => event.chunk)).toString()
  expect(joinStream('stdout')).toBe('out')
  expect(joinStream('stderr')).toBe('err')
})
