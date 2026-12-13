/**
 * Wire framing for the Windows execution endpoint.
 *
 * Every frame is `[type:1B][bodyLength:4B BE][body]` on one TLS connection. Request, response,
 * and exit bodies are JSON; a stream body is `[handle:4B][stream:1B][flags:1B][payload]`.
 * The decoder rejects an unknown type, a body over the limit its type allows, and a malformed
 * body before it reports a frame, so a connection either carries whole valid frames or fails.
 * @module @deepseek-ai/dsh-windows-endpoint/protocol
 */
import { brandNumber, type BrandedNumber } from '@deepseek-ai/dsh-brand'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { assertNever, type JsonValue } from '@deepseek-ai/dsh-util-values'

/** Bytes of `[type][bodyLength]` that precede every frame body. */
export const FRAME_HEADER_BYTES = 5

/** Wire codes of the four frame types. */
const FRAME_CODE_REQUEST = 0
const FRAME_CODE_RESPONSE = 1
const FRAME_CODE_STREAM = 2
const FRAME_CODE_EXIT = 3

/** Bytes of `[handle][stream][flags]` that precede a stream frame payload. */
const STREAM_HEADER_BYTES = 6

/** Flag bit that marks the last stream frame of one output stream. */
const STREAM_FLAG_EOF = 0b1

/** Wire id of a process's standard output stream. */
export const OUTPUT_STREAM_STDOUT = 1

/** Wire id of a process's standard error stream. */
export const OUTPUT_STREAM_STDERR = 2

/** An output stream a process exposes. */
export type OutputStream = typeof OUTPUT_STREAM_STDOUT | typeof OUTPUT_STREAM_STDERR

/**
 * Largest JSON body carried by a request, response, or exit frame.
 *
 * File primitives travel in these frames, so the limit covers a base64-encoded text or byte
 * payload as well as process control. The endpoint bounds each file payload below this frame
 * limit, which keeps one oversized request or answer a typed failure instead of a broken channel.
 */
export const MAX_CONTROL_BODY_BYTES = 16 * 1024 * 1024

/** Largest stdout or stderr payload carried by one stream frame. */
export const MAX_STREAM_PAYLOAD_BYTES = 1024 * 1024

/** Largest stream body, which is its 6-byte output header plus one payload. */
const MAX_STREAM_BODY_BYTES = STREAM_HEADER_BYTES + MAX_STREAM_PAYLOAD_BYTES

/** Largest handle the 4-byte wire field can carry. */
export const MAX_ENDPOINT_HANDLE = 0xffff_ffff

/**
 * Identifies one spawned process for the lifetime of a connection.
 *
 * The helper assigns handles across the wire, so a host-side value is comparable only within the
 * connection that produced it.
 */
export type EndpointHandle = BrandedNumber<'windows-endpoint-handle'>

/** A control frame request; its primitive semantics belong to the execution-primitive protocol. */
export interface RequestFrame {
  readonly type: 'request'
  readonly payload: JsonValue
}

/** A control frame response; its primitive semantics belong to the execution-primitive protocol. */
export interface ResponseFrame {
  readonly type: 'response'
  readonly payload: JsonValue
}

/** One chunk of a process output stream, with `eof` marking the last chunk of that stream. */
export interface StreamFrame {
  readonly type: 'stream'
  readonly handle: EndpointHandle
  readonly stream: OutputStream
  /** Whether this is the last chunk of `stream`; the payload may be empty on an eof frame. */
  readonly eof: boolean
  readonly payload: Buffer
}

/**
 * The settled outcome of one spawned process.
 *
 * The fields report independent facts: a process can exit with a code after its deadline fired, and
 * a signal and a code can both be present. At least one field other than `handle` is normally
 * present, but a frame with only `handle` is valid and leaves the outcome unknown to the host.
 */
export interface ExitResult {
  readonly handle: EndpointHandle
  /** Exit code the process reported, when it exited on its own. */
  readonly code?: number
  /** Signal name that ended the process, when a signal ended it. */
  readonly signal?: string
  /** Whether the host deadline fired before the process settled. */
  readonly timedOut?: boolean
  /** Whether the caller's abort signal cancelled the process. */
  readonly aborted?: boolean
}

/** Every frame the protocol carries. */
export type EndpointFrame = RequestFrame | ResponseFrame | StreamFrame | ExitFrame

/** A settled process outcome delivered as its own frame rather than as a response error. */
export interface ExitFrame {
  readonly type: 'exit'
  readonly result: ExitResult
}

/** Failure classes a frame codec reports. */
export type EndpointProtocolErrorCode =
  | 'FRAME_TYPE'
  | 'FRAME_LENGTH'
  | 'FRAME_STREAM'
  | 'FRAME_JSON'
  | 'FRAME_RESPONSE'
  | 'FRAME_RESULT'
  | 'FRAME_ENCODE'
  | 'FRAME_DECODER_SPENT'

/** A frame that cannot be encoded or decoded without losing its meaning. */
export class EndpointProtocolError extends HarnessError {
  /** Stable failure class callers route on rather than parsing the message. */
  declare readonly code: EndpointProtocolErrorCode
}

/**
 * Encode one frame as a single buffer.
 * @param frame - frame to serialize.
 * @returns the `[type][bodyLength][body]` bytes for one wire write.
 * @throws EndpointProtocolError when a body exceeds the limit its frame type allows.
 */
export function encodeFrame(frame: EndpointFrame): Buffer {
  switch (frame.type) {
    case 'request': return encodeControl(FRAME_CODE_REQUEST, frame.payload)
    case 'response': return encodeControl(FRAME_CODE_RESPONSE, frame.payload)
    case 'stream': return encodeStream(frame)
    case 'exit': return encodeControl(FRAME_CODE_EXIT, encodeExitResult(frame.result))
    default: return assertNever(frame)
  }
}

/**
 * Incremental decoder for one connection's byte stream.
 *
 * Push the bytes each read delivers; the decoder returns every frame that became whole and keeps
 * the remainder in one growable buffer, so a body delivered in many small reads costs linear
 * copying instead of one full re-copy per read. A rejected chunk spends the decoder: the
 * connection must be closed, because the byte offset of the rejected frame is unrecoverable.
 */
export class EndpointFrameDecoder {
  /** Buffer holding the unread bytes between {@link start} and {@link end}. */
  private buffer: Buffer = Buffer.alloc(0)
  /** Offset of the first unread byte in {@link buffer}. */
  private start = 0
  /** Offset of the first free byte in {@link buffer}. */
  private end = 0
  private spent: boolean = false

  /**
   * Decode every complete frame at the end of the buffered bytes.
   * @param chunk - bytes delivered by one socket read.
   * @returns the frames completed by this chunk, in wire order.
   * @throws EndpointProtocolError when the bytes violate the frame format; the decoder is spent afterwards.
   */
  push(chunk: Buffer): EndpointFrame[] {
    if (this.spent) throw new EndpointProtocolError('frame decoder was already spent by a rejected frame', 'FRAME_DECODER_SPENT')
    this.reserve(chunk.length)
    chunk.copy(this.buffer, this.end)
    this.end += chunk.length
    try {
      return this.drain()
    } catch (error) {
      this.spent = true
      throw error
    }
  }

  private drain(): EndpointFrame[] {
    const frames: EndpointFrame[] = []
    for (;;) {
      if (this.end - this.start < FRAME_HEADER_BYTES) return frames
      const type = decodeFrameType(this.buffer.readUInt8(this.start))
      const bodyLength = this.buffer.readUInt32BE(this.start + 1)
      const limit = maxBodyBytes(type)
      if (bodyLength > limit) {
        throw new EndpointProtocolError(`${type} frame body is ${bodyLength} bytes, over the ${limit}-byte limit`, 'FRAME_LENGTH')
      }
      const bodyStart = this.start + FRAME_HEADER_BYTES
      const frameEnd = bodyStart + bodyLength
      if (frameEnd > this.end) return frames
      frames.push(decodeBody(type, this.buffer.subarray(bodyStart, frameEnd)))
      this.start = frameEnd
    }
  }

  /**
   * Make room for `extra` more bytes after {@link end}, moving the unread bytes to the front or
   * growing by doubling so repeated small reads stay linear.
   * @param extra - bytes the caller is about to append.
   */
  private reserve(extra: number): void {
    if (this.buffer.length - this.end >= extra) return
    const unread = this.end - this.start
    const needed = unread + extra
    if (needed <= this.buffer.length) {
      this.buffer.copy(this.buffer, 0, this.start, this.end)
    } else {
      const grown = Buffer.alloc(Math.max(needed, this.buffer.length * 2))
      this.buffer.copy(grown, 0, this.start, this.end)
      this.buffer = grown
    }
    this.start = 0
    this.end = unread
  }
}

/**
 * Map a wire type byte to its frame tag.
 * @param byte - first byte of a frame.
 * @returns the frame tag the byte names.
 * @throws EndpointProtocolError when no frame type uses the byte.
 */
function decodeFrameType(byte: number): EndpointFrame['type'] {
  switch (byte) {
    case FRAME_CODE_REQUEST: return 'request'
    case FRAME_CODE_RESPONSE: return 'response'
    case FRAME_CODE_STREAM: return 'stream'
    case FRAME_CODE_EXIT: return 'exit'
    default: throw new EndpointProtocolError(`unknown frame type byte ${byte}`, 'FRAME_TYPE')
  }
}

/**
 * Largest body a frame type carries.
 * @param type - decoded frame tag.
 * @returns the body byte limit for that type.
 */
function maxBodyBytes(type: EndpointFrame['type']): number {
  switch (type) {
    case 'request':
    case 'response':
    case 'exit': return MAX_CONTROL_BODY_BYTES
    case 'stream': return MAX_STREAM_BODY_BYTES
    /* v8 ignore next -- decodeFrameType reports only the four members this switch maps. */
    default: return assertNever(type)
  }
}

/**
 * Decode one frame body according to its type.
 * @param type - decoded frame tag.
 * @param body - complete body bytes.
 * @returns the decoded frame.
 * @throws EndpointProtocolError when the body violates its type's format.
 */
function decodeBody(type: EndpointFrame['type'], body: Buffer): EndpointFrame {
  switch (type) {
    case 'request': return { type: 'request', payload: decodeJsonBody(body) }
    case 'response': return { type: 'response', payload: decodeJsonBody(body) }
    case 'stream': return decodeStreamBody(body)
    case 'exit': return { type: 'exit', result: decodeExitResult(body) }
    /* v8 ignore next -- decodeFrameType reports only the four members this switch maps. */
    default: return assertNever(type)
  }
}

/**
 * Parse a JSON control body.
 * @param body - complete body bytes.
 * @returns the parsed JSON value, never `undefined` because invalid JSON throws.
 * @throws EndpointProtocolError when the body is not JSON text.
 */
function decodeJsonBody(body: Buffer): JsonValue {
  try {
    // JSON.parse reports any; its result is always a JSON value.
    return JSON.parse(body.toString('utf8')) as JsonValue
  } catch (error) {
    throw new EndpointProtocolError('control body is not JSON', 'FRAME_JSON', { cause: error })
  }
}

/**
 * Decode a stream body into its handle, output selector, eof flag, and payload.
 * @param body - complete body bytes.
 * @returns the decoded stream frame.
 * @throws EndpointProtocolError when the header is short, the stream id is unknown, or an undefined flag bit is set.
 */
function decodeStreamBody(body: Buffer): StreamFrame {
  if (body.length < STREAM_HEADER_BYTES) {
    throw new EndpointProtocolError(`stream body is ${body.length} bytes, shorter than its ${STREAM_HEADER_BYTES}-byte header`, 'FRAME_STREAM')
  }
  const stream = decodeOutputStream(body.readUInt8(4))
  const flags = body.readUInt8(5)
  if ((flags & ~STREAM_FLAG_EOF) !== 0) {
    throw new EndpointProtocolError(`stream flags ${flags} set a bit the protocol does not define`, 'FRAME_STREAM')
  }
  return {
    type: 'stream',
    handle: brandNumber<EndpointHandle>(body.readUInt32BE(0)),
    stream,
    eof: (flags & STREAM_FLAG_EOF) !== 0,
    payload: Buffer.from(body.subarray(STREAM_HEADER_BYTES)),
  }
}

/**
 * Map a wire output id to its stream.
 * @param value - stream byte of a stream body.
 * @returns the named output stream.
 * @throws EndpointProtocolError when the byte names no output stream.
 */
function decodeOutputStream(value: number): OutputStream {
  switch (value) {
    case OUTPUT_STREAM_STDOUT: return OUTPUT_STREAM_STDOUT
    case OUTPUT_STREAM_STDERR: return OUTPUT_STREAM_STDERR
    default: throw new EndpointProtocolError(`unknown output stream byte ${value}`, 'FRAME_STREAM')
  }
}

/**
 * Decode an exit body, which must be a JSON object with a 4-byte handle and optional outcome fields.
 * @param body - complete body bytes.
 * @returns the decoded exit result.
 * @throws EndpointProtocolError when a present field has the wrong type or the handle leaves the wire range.
 */
function decodeExitResult(body: Buffer): ExitResult {
  const parsed = decodeJsonBody(body)
  if (!isJsonObject(parsed)) throw new EndpointProtocolError('exit body is not a JSON object', 'FRAME_RESULT')
  if (typeof parsed.handle !== 'number' || !Number.isInteger(parsed.handle) || parsed.handle < 0 || parsed.handle > MAX_ENDPOINT_HANDLE) {
    throw new EndpointProtocolError('exit body has no 4-byte handle', 'FRAME_RESULT')
  }
  const code = readIntegerField(parsed.code, 'code')
  const signal = readStringField(parsed.signal, 'signal')
  const timedOut = readBooleanField(parsed.timedOut, 'timedOut')
  const aborted = readBooleanField(parsed.aborted, 'aborted')
  return {
    handle: brandNumber<EndpointHandle>(parsed.handle),
    ...(code === undefined ? {} : { code }),
    ...(signal === undefined ? {} : { signal }),
    ...(timedOut === undefined ? {} : { timedOut }),
    ...(aborted === undefined ? {} : { aborted }),
  }
}

/**
 * Validate an optional integer outcome field.
 * @param value - field value, absent when undefined.
 * @param name - field name used in the diagnostic.
 * @returns the integer, or undefined when the field is absent.
 * @throws EndpointProtocolError when the value is present and not an integer.
 */
function readIntegerField(value: JsonValue | undefined, name: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new EndpointProtocolError(`exit body field ${name} is not an integer`, 'FRAME_RESULT')
  }
  return value
}

/**
 * Validate an optional string outcome field.
 * @param value - field value, absent when undefined.
 * @param name - field name used in the diagnostic.
 * @returns the string, or undefined when the field is absent.
 * @throws EndpointProtocolError when the value is present and not a string.
 */
function readStringField(value: JsonValue | undefined, name: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new EndpointProtocolError(`exit body field ${name} is not a string`, 'FRAME_RESULT')
  return value
}

/**
 * Validate an optional boolean outcome field.
 * @param value - field value, absent when undefined.
 * @param name - field name used in the diagnostic.
 * @returns the boolean, or undefined when the field is absent.
 * @throws EndpointProtocolError when the value is present and not a boolean.
 */
function readBooleanField(value: JsonValue | undefined, name: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new EndpointProtocolError(`exit body field ${name} is not a boolean`, 'FRAME_RESULT')
  return value
}

/**
 * Whether a JSON value is an object with string keys.
 * @param value - parsed JSON value.
 * @returns true for a non-null, non-array object.
 */
function isJsonObject(value: JsonValue): value is { readonly [key: string]: JsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Serialize an exit result for the wire.
 * @param result - settled outcome to serialize.
 * @returns its JSON value.
 * @throws EndpointProtocolError when the handle leaves the 4-byte wire range or a field has the wrong type.
 */
function encodeExitResult(result: ExitResult): JsonValue {
  if (!Number.isInteger(result.handle) || result.handle < 0 || result.handle > MAX_ENDPOINT_HANDLE) {
    throw new EndpointProtocolError(`exit handle ${result.handle} leaves the 4-byte wire range`, 'FRAME_ENCODE')
  }
  return {
    handle: result.handle,
    ...(result.code === undefined ? {} : { code: result.code }),
    ...(result.signal === undefined ? {} : { signal: result.signal }),
    ...(result.timedOut === undefined ? {} : { timedOut: result.timedOut }),
    ...(result.aborted === undefined ? {} : { aborted: result.aborted }),
  }
}

/**
 * Encode a JSON control body with its type byte.
 * @param code - wire code of the frame type.
 * @param payload - JSON value carried by the frame.
 * @returns the complete frame bytes.
 * @throws EndpointProtocolError when the JSON body exceeds the control limit.
 */
function encodeControl(code: number, payload: JsonValue): Buffer {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  if (body.length > MAX_CONTROL_BODY_BYTES) {
    throw new EndpointProtocolError(`control body is ${body.length} bytes, over the ${MAX_CONTROL_BODY_BYTES}-byte limit`, 'FRAME_LENGTH')
  }
  return frameWithBody(code, body)
}

/**
 * Encode a stream frame with its type byte.
 * @param frame - stream frame to serialize.
 * @returns the complete frame bytes.
 * @throws EndpointProtocolError when the handle leaves the wire range, the stream id is unknown, or the payload exceeds its limit.
 */
function encodeStream(frame: StreamFrame): Buffer {
  if (!Number.isInteger(frame.handle) || frame.handle < 0 || frame.handle > MAX_ENDPOINT_HANDLE) {
    throw new EndpointProtocolError(`stream handle ${frame.handle} leaves the 4-byte wire range`, 'FRAME_ENCODE')
  }
  if (frame.payload.length > MAX_STREAM_PAYLOAD_BYTES) {
    throw new EndpointProtocolError(`stream payload is ${frame.payload.length} bytes, over the ${MAX_STREAM_PAYLOAD_BYTES}-byte limit`, 'FRAME_LENGTH')
  }
  const header = Buffer.alloc(STREAM_HEADER_BYTES)
  header.writeUInt32BE(frame.handle, 0)
  header[4] = frame.stream
  header[5] = frame.eof ? STREAM_FLAG_EOF : 0
  return frameWithBody(FRAME_CODE_STREAM, Buffer.concat([header, frame.payload]))
}

/**
 * Prefix a body with its type byte and big-endian length.
 * @param code - wire code of the frame type.
 * @param body - complete body bytes.
 * @returns the complete frame bytes.
 */
function frameWithBody(code: number, body: Buffer): Buffer {
  const header = Buffer.alloc(FRAME_HEADER_BYTES)
  header[0] = code
  header.writeUInt32BE(body.length, 1)
  return Buffer.concat([header, body])
}
