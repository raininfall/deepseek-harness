/**
 * Execution-primitive payloads carried in endpoint request and response frames.
 *
 * A request names its primitive with `op` and carries a host-assigned `id` that its response
 * echoes. `spawn` allocates a wire handle, `read-stream` answers with one stream frame instead of
 * a response frame, and `kill` answers with a response. A settled process always arrives as an
 * exit frame, never as a response error.
 * @module @deepseek-ai/dsh-windows-endpoint/primitives
 */
import { brandNumber } from '@deepseek-ai/dsh-brand'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  MAX_ENDPOINT_HANDLE,
  MAX_STREAM_PAYLOAD_BYTES,
  OUTPUT_STREAM_STDERR,
  OUTPUT_STREAM_STDOUT,
  type EndpointHandle,
  type OutputStream,
  EndpointProtocolError,
} from './protocol.ts'

/** Wire `op` of the process-creation primitive. */
export const PRIMITIVE_SPAWN = 'spawn'

/** Wire `op` of the single-chunk output pull. */
export const PRIMITIVE_READ_STREAM = 'read-stream'

/** Wire `op` of the process-tree termination. */
export const PRIMITIVE_KILL = 'kill'

/** Base64 text: complete four-character groups plus one padded or unpadded tail group. */
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{2,3})?$/

/** Create one process from a finished command line. */
export type SpawnRequest = {
  readonly op: typeof PRIMITIVE_SPAWN
  /** Host-assigned request id, echoed by the response; one or greater. */
  readonly id: number
  /** Finished command line; the helper splits off the executable token and passes the rest verbatim. */
  readonly commandLine: string
  /** Working directory for the process; omitted inherits the helper's directory. */
  readonly cwd?: string
  /**
   * Environment entries overlaid on the helper's own environment: a string entry replaces the
   * inherited value of the same name, a `null` entry removes that name so the child inherits
   * nothing under it, and absent names are inherited unchanged.
   */
  readonly env?: Readonly<Record<string, string | null>>
  /** Standard input written once and closed, as base64; omitted or `null` leaves the descriptor absent. */
  readonly stdin?: string | null
}

/** Pull the next buffered chunk of one output stream. */
export type ReadStreamRequest = {
  readonly op: typeof PRIMITIVE_READ_STREAM
  /** Host-assigned request id; a successful pull answers with a stream frame that does not echo it. */
  readonly id: number
  /** Process whose output is read. */
  readonly handle: EndpointHandle
  /** Output stream to pull. */
  readonly stream: OutputStream
  /** Largest payload this pull may return; at most one stream frame's payload. */
  readonly maxBytes: number
}

/** Terminate one process and everything it spawned. */
export type KillRequest = {
  readonly op: typeof PRIMITIVE_KILL
  /** Host-assigned request id, echoed by the acknowledgement. */
  readonly id: number
  /** Process to terminate. */
  readonly handle: EndpointHandle
}

/** Every primitive a host may send to a helper. */
export type PrimitiveRequest = SpawnRequest | ReadStreamRequest | KillRequest

/** Successful `spawn` reply carrying the wire handle of the new process. */
export type SpawnResponse = {
  readonly id: number
  readonly ok: true
  readonly handle: EndpointHandle
}

/** Successful `kill` reply; the process settles later as an exit frame. */
export type KillResponse = {
  readonly id: number
  readonly ok: true
}

/** Failure reply for a request the helper refused; the process it named, if any, is untouched. */
export type PrimitiveErrorResponse = {
  readonly id: number
  readonly ok: false
  readonly code: EndpointPrimitiveErrorCode
  readonly message: string
}

/** Every reply a helper sends in a response frame for one request. */
export type PrimitiveResponse = SpawnResponse | KillResponse | PrimitiveErrorResponse

/**
 * Any successful reply, before the host knows which primitive it answers.
 *
 * `handle` is present exactly when the reply answers `spawn`; the host that sent the request knows
 * which shape to expect.
 */
export type PrimitiveSuccessResponse = {
  readonly id: number
  readonly ok: true
  readonly handle?: EndpointHandle
}

/** Failure classes a helper reports in an error response. */
export type EndpointPrimitiveErrorCode =
  | 'INVALID_REQUEST'
  | 'SPAWN_FAILED'
  | 'HANDLE_UNKNOWN'
  | 'HANDLE_EXHAUSTED'
  | 'INTERNAL'

/** Every failure class a helper may name in an error response. */
const PRIMITIVE_ERROR_CODES: ReadonlySet<string> = new Set<EndpointPrimitiveErrorCode>([
  'INVALID_REQUEST',
  'SPAWN_FAILED',
  'HANDLE_UNKNOWN',
  'HANDLE_EXHAUSTED',
  'INTERNAL',
])

/** A request the helper cannot execute as sent, or a primitive failure it reports to its host. */
export class EndpointPrimitiveError extends HarnessError {
  /** Stable failure class callers route on rather than parsing the message. */
  declare readonly code: EndpointPrimitiveErrorCode
}

/**
 * Decode one request payload, rejecting anything the primitives do not define.
 * @param payload - JSON body of a request frame.
 * @returns the validated request.
 * @throws EndpointPrimitiveError with code `INVALID_REQUEST` when a field is missing, unknown, or mistyped.
 */
export function parsePrimitiveRequest(payload: JsonValue): PrimitiveRequest {
  const fields = asObject(payload, 'request body')
  const id = readRequestId(fields)
  const op = fields.op
  switch (op) {
    case PRIMITIVE_SPAWN: return { op, id, ...readSpawnFields(fields) }
    case PRIMITIVE_READ_STREAM: return { op, id, ...readReadStreamFields(fields) }
    case PRIMITIVE_KILL: return { op, id, ...readKillFields(fields) }
    default: throw invalid(`request op ${describe(op)} is not a primitive`)
  }
}

/**
 * Decode one response payload, rejecting anything the primitives do not define.
 * @param payload - JSON body of a response frame.
 * @returns the validated response.
 * @throws EndpointProtocolError with code `FRAME_RESPONSE` when a field is missing, unknown, or mistyped.
 */
export function parsePrimitiveResponse(payload: JsonValue): PrimitiveSuccessResponse | PrimitiveErrorResponse {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw responseInvalid('response body must be a JSON object')
  }
  const id = payload.id
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) {
    throw responseInvalid('response id must be an integer of at least 1')
  }
  const ok = payload.ok
  if (typeof ok !== 'boolean') throw responseInvalid('response ok must be a boolean')
  if (ok) {
    rejectUnknownResponseKeys(payload, ['id', 'ok', 'handle'])
    const handle = payload.handle
    return handle === undefined ? { id, ok: true } : { id, ok: true, handle: readResponseHandle(handle) }
  }
  rejectUnknownResponseKeys(payload, ['id', 'ok', 'code', 'message'])
  const code = payload.code
  if (typeof code !== 'string' || !PRIMITIVE_ERROR_CODES.has(code)) {
    throw responseInvalid('response code is not a primitive failure class')
  }
  const message = payload.message
  if (typeof message !== 'string') throw responseInvalid('response message must be a string')
  return { id, ok: false, code: code as EndpointPrimitiveErrorCode, message }
}

/**
 * Read the request id from a payload that may otherwise be malformed, so an error response still
 * correlates when the frame carried a valid id.
 * @param payload - JSON body of a request frame.
 * @returns the id when it is a valid request id, otherwise undefined.
 */
export function requestIdOf(payload: JsonValue): number | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined
  const id = payload.id
  return isValidRequestId(id) ? id : undefined
}

/**
 * Read the request `op` a payload names, for dispatching an extension primitive before strict parsing.
 * @param payload - JSON body of a request frame.
 * @returns the op when the payload carries one, otherwise undefined.
 */
export function requestOpOf(payload: JsonValue): string | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined
  const op = payload.op
  return typeof op === 'string' ? op : undefined
}

/**
 * Build the response a helper sends when a primitive fails.
 * @param id - request id the failure answers, or 0 when the frame carried none.
 * @param error - failure to report.
 * @returns the error response payload.
 */
export function primitiveErrorResponse(id: number, error: unknown): PrimitiveErrorResponse {
  const code = error instanceof EndpointPrimitiveError ? error.code : 'INTERNAL'
  const message = error instanceof Error ? error.message : String(error)
  return { id, ok: false, code, message }
}

/**
 * Whether a value is a valid host-assigned request id.
 * @param value - candidate id.
 * @returns true for integers from 1 through the largest safe integer.
 */
function isValidRequestId(value: JsonValue | undefined): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

/**
 * Read the request id, which every request carries.
 * @param fields - request body as an object.
 * @returns the validated id.
 * @throws EndpointPrimitiveError when the id is absent or invalid.
 */
function readRequestId(fields: { readonly [key: string]: JsonValue }): number {
  const id = fields.id
  if (!isValidRequestId(id)) throw invalid('request id must be an integer of at least 1')
  return id
}

/**
 * Read the `spawn` fields.
 * @param fields - request body as an object.
 * @returns the command line, working directory, environment, and standard input.
 * @throws EndpointPrimitiveError when a field is invalid or an unknown field is present.
 */
function readSpawnFields(fields: { readonly [key: string]: JsonValue }): Omit<SpawnRequest, 'op' | 'id'> {
  rejectUnknownKeys(fields, ['op', 'id', 'commandLine', 'cwd', 'env', 'stdin'])
  const commandLine = fields.commandLine
  if (typeof commandLine !== 'string' || commandLine.trim().length === 0) {
    throw invalid('spawn commandLine must be a non-empty string')
  }
  const cwd = fields.cwd
  if (cwd !== undefined && (typeof cwd !== 'string' || cwd.length === 0)) {
    throw invalid('spawn cwd must be a non-empty string when present')
  }
  const env = readEnvironment(fields.env)
  const stdin = readStdin(fields.stdin)
  return {
    commandLine,
    ...cwd === undefined ? {} : { cwd },
    ...env === undefined ? {} : { env },
    ...stdin === undefined ? {} : { stdin },
  }
}

/**
 * Read the `read-stream` fields.
 * @param fields - request body as an object.
 * @returns the handle, stream selector, and pull limit.
 * @throws EndpointPrimitiveError when a field is invalid or an unknown field is present.
 */
function readReadStreamFields(fields: { readonly [key: string]: JsonValue }): Omit<ReadStreamRequest, 'op' | 'id'> {
  rejectUnknownKeys(fields, ['op', 'id', 'handle', 'stream', 'maxBytes'])
  const handle = readHandle(fields.handle)
  const stream = fields.stream
  if (stream !== OUTPUT_STREAM_STDOUT && stream !== OUTPUT_STREAM_STDERR) {
    throw invalid(`read-stream stream must be ${OUTPUT_STREAM_STDOUT} or ${OUTPUT_STREAM_STDERR}`)
  }
  const maxBytes = fields.maxBytes
  if (typeof maxBytes !== 'number' || !Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_STREAM_PAYLOAD_BYTES) {
    throw invalid(`read-stream maxBytes must be an integer from 1 through ${MAX_STREAM_PAYLOAD_BYTES}`)
  }
  return { handle, stream, maxBytes }
}

/**
 * Read the `kill` fields.
 * @param fields - request body as an object.
 * @returns the handle to terminate.
 * @throws EndpointPrimitiveError when a field is invalid or an unknown field is present.
 */
function readKillFields(fields: { readonly [key: string]: JsonValue }): Omit<KillRequest, 'op' | 'id'> {
  rejectUnknownKeys(fields, ['op', 'id', 'handle'])
  return { handle: readHandle(fields.handle) }
}

/**
 * Read a wire handle.
 * @param value - candidate field value.
 * @returns the branded wire handle.
 * @throws EndpointPrimitiveError when the value leaves the 4-byte handle range.
 */
function readHandle(value: JsonValue | undefined): EndpointHandle {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_ENDPOINT_HANDLE) {
    throw invalid('handle must be an integer within the 4-byte wire range')
  }
  return brandHandle(value)
}

/**
 * Read a wire handle from a response body.
 * @param value - candidate field value.
 * @returns the branded wire handle.
 * @throws EndpointProtocolError when the value leaves the 4-byte handle range.
 */
function readResponseHandle(value: JsonValue): EndpointHandle {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_ENDPOINT_HANDLE) {
    throw responseInvalid('response handle must be an integer within the 4-byte wire range')
  }
  return brandHandle(value)
}

/**
 * Reject any response field the named reply shape does not define.
 * @param fields - response body as an object.
 * @param allowed - field names this reply shape accepts.
 * @throws EndpointProtocolError when an unknown field is present.
 */
function rejectUnknownResponseKeys(
  fields: { readonly [key: string]: JsonValue },
  allowed: readonly string[],
): void {
  for (const key of Object.keys(fields)) {
    if (!allowed.includes(key)) throw responseInvalid(`response field ${key} is not part of this reply`)
  }
}

/**
 * Read the optional child environment.
 * @param value - candidate field value.
 * @returns the validated environment, or undefined when the field is absent.
 * @throws EndpointPrimitiveError when the value is not an object of non-empty string values or removal markers.
 */
function readEnvironment(value: JsonValue | undefined): Readonly<Record<string, string | null>> | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalid('spawn env must be an object of string values')
  }
  const environment: Record<string, string | null> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (key.length === 0) throw invalid('spawn env names must not be empty')
    if (entry !== null && typeof entry !== 'string') throw invalid(`spawn env ${key} must be a string or null`)
    environment[key] = entry
  }
  return environment
}

/**
 * Read the optional standard input.
 * @param value - candidate field value.
 * @returns the base64 text or null, or undefined when the field is absent.
 * @throws EndpointPrimitiveError when the value is neither null nor base64 text.
 */
function readStdin(value: JsonValue | undefined): string | null | undefined {
  if (value === undefined || value === null) return value
  if (typeof value !== 'string' || !BASE64_PATTERN.test(value)) {
    throw invalid('spawn stdin must be base64 text or null')
  }
  return value
}

/**
 * Reject any field the named primitive does not define.
 * @param fields - request body as an object.
 * @param allowed - field names the primitive accepts.
 * @throws EndpointPrimitiveError when an unknown field is present.
 */
function rejectUnknownKeys(
  fields: { readonly [key: string]: JsonValue },
  allowed: readonly string[],
): void {
  for (const key of Object.keys(fields)) {
    if (!allowed.includes(key)) throw invalid(`request field ${key} is not part of this primitive`)
  }
}

/**
 * Narrow a decoded payload to its object form.
 * @param value - decoded JSON value.
 * @param label - subject named by the failure message.
 * @returns the value as a JSON object.
 * @throws EndpointPrimitiveError when the value is not a JSON object.
 */
function asObject(value: JsonValue, label: string): { readonly [key: string]: JsonValue } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalid(`${label} must be a JSON object`)
  }
  return value
}

/**
 * Build an invalid-request failure.
 * @param message - what the payload violated.
 * @returns the error to throw.
 */
function invalid(message: string): EndpointPrimitiveError {
  return new EndpointPrimitiveError(message, 'INVALID_REQUEST')
}

/**
 * Build an invalid-response failure.
 * @param message - what the payload violated.
 * @returns the error to throw.
 */
function responseInvalid(message: string): EndpointProtocolError {
  return new EndpointProtocolError(message, 'FRAME_RESPONSE')
}

/**
 * Render a field value for a diagnostic.
 * @param value - offending value.
 * @returns its JSON text, or its type when it has none.
 */
function describe(value: JsonValue | undefined): string {
  return value === undefined ? 'undefined' : JSON.stringify(value)
}

/**
 * Brand an integer as a wire handle.
 * @param value - validated handle number.
 * @returns the branded handle.
 */
function brandHandle(value: number): EndpointHandle {
  return brandNumber<EndpointHandle>(value)
}
