import { brandNumber } from '@deepseek-ai/dsh-brand'
import { describe, expect, it } from 'vitest'
import {
  EndpointFrameDecoder,
  EndpointProtocolError,
  MAX_CONTROL_BODY_BYTES,
  MAX_STREAM_PAYLOAD_BYTES,
  OUTPUT_STREAM_STDERR,
  OUTPUT_STREAM_STDOUT,
  encodeFrame,
  type EndpointFrame,
  type EndpointHandle,
  type ExitResult,
  type StreamFrame,
} from '../src/protocol.ts'

const handle = (value: number): EndpointHandle => brandNumber<EndpointHandle>(value)

/** Frame `[type][bodyLength][body]` bytes for a raw wire probe. */
function rawFrame(type: number, body: Buffer): Buffer {
  const header = Buffer.alloc(5)
  header[0] = type
  header.writeUInt32BE(body.length, 1)
  return Buffer.concat([header, body])
}

/** A stream body with the given output header and payload. */
function streamBody(id: number, stream: number, flags: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(6)
  header.writeUInt32BE(id, 0)
  header[4] = stream
  header[5] = flags
  return Buffer.concat([header, payload])
}

/** Decode exactly one raw frame, failing the test when it is rejected. */
function decodeOne(raw: Buffer): EndpointFrame {
  const frames = new EndpointFrameDecoder().push(raw)
  expect(frames).toHaveLength(1)
  return frames[0]!
}

/** The error one raw push reports. */
function rejectionOf(raw: Buffer): EndpointProtocolError {
  const decoder = new EndpointFrameDecoder()
  try {
    decoder.push(raw)
  } catch (error) {
    if (error instanceof EndpointProtocolError) return error
    throw error
  }
  throw new Error('frame was accepted')
}

describe('endpoint frame codec', () => {
  it('round-trips every frame type', () => {
    const frames: EndpointFrame[] = [
      { type: 'request', payload: { op: 'spawn', argv: ['pwsh', '-Command'], cwd: null } },
      { type: 'response', payload: [1, 'two', null, true] },
      { type: 'stream', handle: handle(9), stream: OUTPUT_STREAM_STDOUT, eof: false, payload: Buffer.from('out') },
      { type: 'stream', handle: handle(9), stream: OUTPUT_STREAM_STDERR, eof: true, payload: Buffer.alloc(0) },
      { type: 'exit', result: { handle: handle(9), code: 0, signal: 'SIGTERM', timedOut: true, aborted: false } },
    ]
    const wire = Buffer.concat(frames.map(frame => encodeFrame(frame)))
    expect(new EndpointFrameDecoder().push(wire)).toEqual(frames)
  })

  it('carries an exit result with only its handle', () => {
    const frame: EndpointFrame = { type: 'exit', result: { handle: handle(0) } }
    expect(decodeOne(encodeFrame(frame))).toEqual(frame)
  })

  it('ignores exit fields the protocol does not define', () => {
    const body = Buffer.from(JSON.stringify({ handle: 3, future: 'ignored' }))
    expect(decodeOne(rawFrame(3, body))).toEqual({ type: 'exit', result: { handle: handle(3) } })
  })

  it('accepts a body at each exact limit and rejects one byte more', () => {
    const text = 'a'.repeat(MAX_CONTROL_BODY_BYTES - 2)
    expect(Buffer.byteLength(JSON.stringify(text))).toBe(MAX_CONTROL_BODY_BYTES)
    const request: EndpointFrame = { type: 'request', payload: text }
    expect(decodeOne(encodeFrame(request))).toEqual(request)
    expect(() => encodeFrame({ type: 'request', payload: `${text}a` })).toThrow(EndpointProtocolError)

    const payload = Buffer.alloc(MAX_STREAM_PAYLOAD_BYTES, 7)
    const stream: StreamFrame = { type: 'stream', handle: handle(1), stream: OUTPUT_STREAM_STDERR, eof: false, payload }
    const decoded = decodeOne(encodeFrame(stream))
    expect(decoded.type).toBe('stream')
    expect(decoded.type === 'stream' && decoded.payload.equals(payload)).toBe(true)
    expect(() => encodeFrame({ ...stream, payload: Buffer.alloc(MAX_STREAM_PAYLOAD_BYTES + 1) })).toThrow(EndpointProtocolError)
  })

  it('reassembles frames delivered one byte at a time', () => {
    const frames: EndpointFrame[] = [
      { type: 'request', payload: 'first' },
      { type: 'stream', handle: handle(2), stream: OUTPUT_STREAM_STDOUT, eof: true, payload: Buffer.from('x') },
      { type: 'exit', result: { handle: handle(2), code: 1 } },
    ]
    const wire = Buffer.concat(frames.map(frame => encodeFrame(frame)))
    const decoder = new EndpointFrameDecoder()
    const decoded: EndpointFrame[] = []
    for (const byte of wire) decoded.push(...decoder.push(Buffer.from([byte])))
    expect(decoded).toEqual(frames)
  })

  it('reassembles a body larger than its buffer from uneven reads', () => {
    const payload = 'y'.repeat(64 * 1024)
    const frame: EndpointFrame = { type: 'request', payload }
    const wire = encodeFrame(frame)
    const decoder = new EndpointFrameDecoder()
    const decoded: EndpointFrame[] = []
    for (let offset = 0; offset < wire.length; offset += 1_000) {
      decoded.push(...decoder.push(wire.subarray(offset, offset + 1_000)))
    }
    expect(decoded).toEqual([frame])
  })

  it('decodes every frame a chunk completes and holds the rest', () => {
    const first: EndpointFrame = { type: 'response', payload: { ok: true } }
    const second: EndpointFrame = { type: 'request', payload: 'second' }
    const secondWire = encodeFrame(second)
    const decoder = new EndpointFrameDecoder()
    expect(decoder.push(Buffer.concat([encodeFrame(first), secondWire.subarray(0, 3)]))).toEqual([first])
    expect(decoder.push(secondWire.subarray(3))).toEqual([second])
  })

  it('rejects an unknown frame type byte', () => {
    expect(rejectionOf(rawFrame(9, Buffer.from('{}'))).code).toBe('FRAME_TYPE')
  })

  it('rejects an over-limit control body from its header alone', () => {
    const header = Buffer.alloc(5)
    header[0] = 0
    header.writeUInt32BE(MAX_CONTROL_BODY_BYTES + 1, 1)
    expect(rejectionOf(header).code).toBe('FRAME_LENGTH')
  })

  it('rejects an over-limit stream body from its header alone', () => {
    const header = Buffer.alloc(5)
    header[0] = 2
    header.writeUInt32BE(MAX_STREAM_PAYLOAD_BYTES + 7, 1)
    expect(rejectionOf(header).code).toBe('FRAME_LENGTH')
  })

  it('rejects a stream body shorter than its header', () => {
    expect(rejectionOf(rawFrame(2, streamBody(1, OUTPUT_STREAM_STDOUT, 0).subarray(0, 5))).code).toBe('FRAME_STREAM')
  })

  it('rejects an undefined output stream id', () => {
    const error = rejectionOf(rawFrame(2, streamBody(1, 3, 0)))
    expect(error.code).toBe('FRAME_STREAM')
    expect(error.message).toContain('output stream byte 3')
  })

  it('rejects an undefined stream flag bit', () => {
    expect(rejectionOf(rawFrame(2, streamBody(1, OUTPUT_STREAM_STDOUT, 0b10))).code).toBe('FRAME_STREAM')
  })

  it('rejects a control body that is not JSON', () => {
    expect(rejectionOf(rawFrame(0, Buffer.from('not json'))).code).toBe('FRAME_JSON')
  })

  it('rejects an exit body that is not an object', () => {
    expect(rejectionOf(rawFrame(3, Buffer.from('null'))).code).toBe('FRAME_RESULT')
    expect(rejectionOf(rawFrame(3, Buffer.from('[]'))).code).toBe('FRAME_RESULT')
  })

  it('rejects an exit handle outside the wire range', () => {
    expect(rejectionOf(rawFrame(3, Buffer.from(JSON.stringify({ handle: 'one' })))).code).toBe('FRAME_RESULT')
    expect(rejectionOf(rawFrame(3, Buffer.from(JSON.stringify({ handle: 1.5 })))).code).toBe('FRAME_RESULT')
    expect(rejectionOf(rawFrame(3, Buffer.from(JSON.stringify({ handle: -1 })))).code).toBe('FRAME_RESULT')
    expect(rejectionOf(rawFrame(3, Buffer.from(JSON.stringify({ handle: 4294967296 })))).code).toBe('FRAME_RESULT')
  })

  it('rejects a wrongly typed outcome field', () => {
    expect(rejectionOf(rawFrame(3, Buffer.from(JSON.stringify({ handle: 1, code: 1.5 })))).code).toBe('FRAME_RESULT')
    expect(rejectionOf(rawFrame(3, Buffer.from(JSON.stringify({ handle: 1, code: '0' })))).code).toBe('FRAME_RESULT')
    expect(rejectionOf(rawFrame(3, Buffer.from(JSON.stringify({ handle: 1, signal: 5 })))).code).toBe('FRAME_RESULT')
    expect(rejectionOf(rawFrame(3, Buffer.from(JSON.stringify({ handle: 1, timedOut: 'yes' })))).code).toBe('FRAME_RESULT')
    expect(rejectionOf(rawFrame(3, Buffer.from(JSON.stringify({ handle: 1, aborted: 1 })))).code).toBe('FRAME_RESULT')
  })

  it('spends the decoder after a rejected frame', () => {
    const decoder = new EndpointFrameDecoder()
    expect(() => decoder.push(rawFrame(9, Buffer.alloc(0)))).toThrow(EndpointProtocolError)
    expect(() => decoder.push(Buffer.alloc(0))).toThrow(
      expect.objectContaining({ code: 'FRAME_DECODER_SPENT' }),
    )
  })

  it('rejects an encode that leaves the wire ranges', () => {
    const result: ExitResult = { handle: handle(-1) }
    expect(() => encodeFrame({ type: 'exit', result })).toThrow(EndpointProtocolError)
    const stream: StreamFrame = { type: 'stream', handle: handle(4294967296), stream: OUTPUT_STREAM_STDOUT, eof: false, payload: Buffer.alloc(0) }
    expect(() => encodeFrame(stream)).toThrow(EndpointProtocolError)
    // A frame type outside the union is rejected instead of encoded.
    // @ts-expect-error - an unknown discriminant reaches the encoder only from untyped callers.
    expect(() => encodeFrame({ type: 'unknown', payload: null })).toThrow(/unreachable variant/)
  })
})
