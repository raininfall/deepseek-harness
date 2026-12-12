import { brandNumber } from '@deepseek-ai/dsh-brand'
import { describe, expect, it } from 'vitest'
import {
  EndpointPrimitiveError,
  PRIMITIVE_KILL,
  PRIMITIVE_READ_STREAM,
  PRIMITIVE_SPAWN,
  parsePrimitiveRequest,
  parsePrimitiveResponse,
  primitiveErrorResponse,
  requestIdOf,
  type PrimitiveErrorResponse,
} from '../src/primitives.ts'
import {
  EndpointProtocolError,
  MAX_ENDPOINT_HANDLE,
  MAX_STREAM_PAYLOAD_BYTES,
  OUTPUT_STREAM_STDERR,
  OUTPUT_STREAM_STDOUT,
  type EndpointHandle,
} from '../src/protocol.ts'

const handle = (value: number): EndpointHandle => brandNumber<EndpointHandle>(value)

/** Run the parser and return the failure it reports, failing when it accepts the payload. */
function rejectionOf(payload: Parameters<typeof parsePrimitiveRequest>[0]): EndpointPrimitiveError {
  try {
    parsePrimitiveRequest(payload)
  } catch (error) {
    if (error instanceof EndpointPrimitiveError) return error
    throw error
  }
  throw new Error('request was accepted')
}

describe('endpoint primitive requests', () => {
  it('builds a spawn request from its minimal fields', () => {
    expect(parsePrimitiveRequest({ id: 1, op: PRIMITIVE_SPAWN, commandLine: 'pwsh -Command "exit 0"' })).toEqual({
      op: PRIMITIVE_SPAWN,
      id: 1,
      commandLine: 'pwsh -Command "exit 0"',
    })
  })

  it('keeps explicit spawn cwd, environment, and standard input', () => {
    expect(parsePrimitiveRequest({
      id: 7,
      op: PRIMITIVE_SPAWN,
      commandLine: 'pwsh -Command "exit 0"',
      cwd: 'C:\\work',
      env: { PATH: 'C:\\Windows', Demo: 'value' },
      stdin: 'aGVsbG8=',
    })).toEqual({
      op: PRIMITIVE_SPAWN,
      id: 7,
      commandLine: 'pwsh -Command "exit 0"',
      cwd: 'C:\\work',
      env: { PATH: 'C:\\Windows', Demo: 'value' },
      stdin: 'aGVsbG8=',
    })
  })

  it('keeps an explicit null stdin and accepts an unpadded tail group', () => {
    const explicitNull = parsePrimitiveRequest({ id: 2, op: PRIMITIVE_SPAWN, commandLine: 'x', stdin: null })
    expect('stdin' in explicitNull && explicitNull.stdin).toBeNull()
    const unpadded = parsePrimitiveRequest({ id: 2, op: PRIMITIVE_SPAWN, commandLine: 'x', stdin: 'aGk' })
    expect('stdin' in unpadded && unpadded.stdin).toBe('aGk')
  })

  it('accepts a null environment entry as a removal marker', () => {
    expect(parsePrimitiveRequest({ id: 3, op: PRIMITIVE_SPAWN, commandLine: 'x', env: { PATH: null } }))
      .toEqual({ op: PRIMITIVE_SPAWN, id: 3, commandLine: 'x', env: { PATH: null } })
  })

  it('builds read-stream and kill requests', () => {
    expect(parsePrimitiveRequest({
      id: 3,
      op: PRIMITIVE_READ_STREAM,
      handle: 9,
      stream: OUTPUT_STREAM_STDERR,
      maxBytes: 4096,
    })).toEqual({
      op: PRIMITIVE_READ_STREAM,
      id: 3,
      handle: handle(9),
      stream: OUTPUT_STREAM_STDERR,
      maxBytes: 4096,
    })
    expect(parsePrimitiveRequest({ id: 4, op: PRIMITIVE_KILL, handle: 9 }))
      .toEqual({ op: PRIMITIVE_KILL, id: 4, handle: handle(9) })
  })

  it('accepts a full-size pull limit', () => {
    const request = parsePrimitiveRequest({
      id: 1,
      op: PRIMITIVE_READ_STREAM,
      handle: 0,
      stream: OUTPUT_STREAM_STDOUT,
      maxBytes: MAX_STREAM_PAYLOAD_BYTES,
    })
    expect(request).toMatchObject({ maxBytes: MAX_STREAM_PAYLOAD_BYTES })
  })

  it.each([
    ['a primitive body that is not an object', 'spawn'],
    ['an array body', []],
    ['a null body', null],
  ])('rejects %s', (_label, payload) => {
    const error = rejectionOf(payload)
    expect(error.code).toBe('INVALID_REQUEST')
  })

  it.each([
    ['a missing id', { op: PRIMITIVE_KILL, handle: 1 }],
    ['a zero id', { id: 0, op: PRIMITIVE_KILL, handle: 1 }],
    ['a fractional id', { id: 1.5, op: PRIMITIVE_KILL, handle: 1 }],
    ['a string id', { id: '1', op: PRIMITIVE_KILL, handle: 1 }],
  ])('rejects %s', (_label, payload) => {
    expect(rejectionOf(payload).code).toBe('INVALID_REQUEST')
  })

  it('rejects a request without an op', () => {
    const error = rejectionOf({ id: 1, commandLine: 'x' })
    expect(error.message).toContain('undefined')
  })

  it('rejects an op the primitives do not define', () => {
    const error = rejectionOf({ id: 1, op: 'exec', commandLine: 'x' })
    expect(error.message).toContain('exec')
  })

  it.each([
    ['a missing command line', { id: 1, op: PRIMITIVE_SPAWN }],
    ['a blank command line', { id: 1, op: PRIMITIVE_SPAWN, commandLine: '   ' }],
    ['a non-string command line', { id: 1, op: PRIMITIVE_SPAWN, commandLine: 7 }],
    ['an empty cwd', { id: 1, op: PRIMITIVE_SPAWN, commandLine: 'x', cwd: '' }],
    ['a non-string cwd', { id: 1, op: PRIMITIVE_SPAWN, commandLine: 'x', cwd: 1 }],
    ['an array environment', { id: 1, op: PRIMITIVE_SPAWN, commandLine: 'x', env: [] }],
    ['a non-string environment value', { id: 1, op: PRIMITIVE_SPAWN, commandLine: 'x', env: { A: 1 } }],
    ['an empty environment name', { id: 1, op: PRIMITIVE_SPAWN, commandLine: 'x', env: { '': 'v' } }],
    ['non-base64 stdin', { id: 1, op: PRIMITIVE_SPAWN, commandLine: 'x', stdin: 'not base64!' }],
    ['numeric stdin', { id: 1, op: PRIMITIVE_SPAWN, commandLine: 'x', stdin: 5 }],
    ['an unknown spawn field', { id: 1, op: PRIMITIVE_SPAWN, commandLine: 'x', shell: true }],
  ])('rejects a spawn request with %s', (_label, payload) => {
    expect(rejectionOf(payload).code).toBe('INVALID_REQUEST')
  })

  it.each([
    ['a negative handle', { id: 1, op: PRIMITIVE_READ_STREAM, handle: -1, stream: 1, maxBytes: 1 }],
    ['a handle over the wire range', { id: 1, op: PRIMITIVE_READ_STREAM, handle: 0x1_0000_0000, stream: 1, maxBytes: 1 }],
    ['an unknown stream selector', { id: 1, op: PRIMITIVE_READ_STREAM, handle: 1, stream: 3, maxBytes: 1 }],
    ['a zero pull limit', { id: 1, op: PRIMITIVE_READ_STREAM, handle: 1, stream: 1, maxBytes: 0 }],
    ['a pull limit over one stream payload', {
      id: 1,
      op: PRIMITIVE_READ_STREAM,
      handle: 1,
      stream: 1,
      maxBytes: MAX_STREAM_PAYLOAD_BYTES + 1,
    }],
    ['a fractional pull limit', { id: 1, op: PRIMITIVE_READ_STREAM, handle: 1, stream: 1, maxBytes: 1.5 }],
    ['an unknown read-stream field', { id: 1, op: PRIMITIVE_READ_STREAM, handle: 1, stream: 1, maxBytes: 1, offset: 0 }],
  ])('rejects a read-stream request with %s', (_label, payload) => {
    expect(rejectionOf(payload).code).toBe('INVALID_REQUEST')
  })

  it.each([
    ['a missing handle', { id: 1, op: PRIMITIVE_KILL }],
    ['a string handle', { id: 1, op: PRIMITIVE_KILL, handle: '1' }],
    ['an unknown kill field', { id: 1, op: PRIMITIVE_KILL, handle: 1, force: true }],
  ])('rejects a kill request with %s', (_label, payload) => {
    expect(rejectionOf(payload).code).toBe('INVALID_REQUEST')
  })
})

describe('endpoint primitive request ids', () => {
  it('reads the id from a payload whose other fields are invalid', () => {
    expect(requestIdOf({ id: 12, op: 'unknown' })).toBe(12)
  })

  it('reports no id for a payload without a usable one', () => {
    expect(requestIdOf({ op: 'kill' })).toBeUndefined()
    expect(requestIdOf({ id: '12' })).toBeUndefined()
    expect(requestIdOf([1])).toBeUndefined()
    expect(requestIdOf('id')).toBeUndefined()
  })
})

describe('endpoint primitive error responses', () => {
  it('keeps the failure class of a primitive error', () => {
    expect(primitiveErrorResponse(5, new EndpointPrimitiveError('unknown handle', 'HANDLE_UNKNOWN'))).toEqual({
      id: 5,
      ok: false,
      code: 'HANDLE_UNKNOWN',
      message: 'unknown handle',
    })
  })

  it('classifies any other failure as internal', () => {
    const response: PrimitiveErrorResponse = primitiveErrorResponse(6, new Error('boom'))
    expect(response.code).toBe('INTERNAL')
    expect(response.message).toBe('boom')
  })

  it('renders a thrown value that is not an error', () => {
    expect(primitiveErrorResponse(7, 42)).toEqual({ id: 7, ok: false, code: 'INTERNAL', message: '42' })
  })
})

/** Run the response parser and return the failure it reports, failing when it accepts the payload. */
function responseRejectionOf(payload: Parameters<typeof parsePrimitiveResponse>[0]): EndpointProtocolError {
  try {
    parsePrimitiveResponse(payload)
  } catch (error) {
    if (error instanceof EndpointProtocolError) return error
    throw error
  }
  throw new Error('response was accepted')
}

describe('endpoint primitive responses', () => {
  it('accepts a spawn answer with its handle', () => {
    expect(parsePrimitiveResponse({ id: 1, ok: true, handle: 5 })).toEqual({ id: 1, ok: true, handle: handle(5) })
  })

  it('accepts a kill acknowledgement without a handle', () => {
    expect(parsePrimitiveResponse({ id: 2, ok: true })).toEqual({ id: 2, ok: true })
  })

  it('accepts a typed error response', () => {
    expect(parsePrimitiveResponse({ id: 3, ok: false, code: 'SPAWN_FAILED', message: 'unknown program' })).toEqual({
      id: 3,
      ok: false,
      code: 'SPAWN_FAILED',
      message: 'unknown program',
    })
  })

  it.each([
    ['a body that is not an object', 'response'],
    ['an array body', []],
    ['a null body', null],
    ['a missing id', { ok: true }],
    ['a zero id', { id: 0, ok: true }],
    ['a fractional id', { id: 1.5, ok: true }],
    ['a string id', { id: '1', ok: true }],
    ['a missing ok flag', { id: 1, handle: 1 }],
    ['a string ok flag', { id: 1, ok: 'yes' }],
    ['an unknown success field', { id: 1, ok: true, message: 'x' }],
    ['a string handle', { id: 1, ok: true, handle: '1' }],
    ['a negative handle', { id: 1, ok: true, handle: -1 }],
    ['a fractional handle', { id: 1, ok: true, handle: 1.5 }],
    ['a handle over the wire range', { id: 1, ok: true, handle: MAX_ENDPOINT_HANDLE + 1 }],
    ['an unknown error field', { id: 1, ok: false, code: 'INTERNAL', message: 'x', handle: 1 }],
    ['a missing failure class', { id: 1, ok: false, message: 'x' }],
    ['an undefined failure class', { id: 1, ok: false, code: 'EVERYTHING', message: 'x' }],
    ['a non-string failure class', { id: 1, ok: false, code: 7, message: 'x' }],
    ['a missing message', { id: 1, ok: false, code: 'INTERNAL' }],
    ['a non-string message', { id: 1, ok: false, code: 'INTERNAL', message: 7 }],
  ])('rejects %s', (_label, payload) => {
    const error = responseRejectionOf(payload)
    expect(error.code).toBe('FRAME_RESPONSE')
  })
})
