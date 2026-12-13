/**
 * Host-side request bookkeeping and frame routing for one endpoint connection.
 *
 * A request carries a host-assigned `id`; its response echoes it, so responses correlate by id
 * while stream frames correlate by `(handle, stream)` and exit frames by `handle`. The session owns
 * the single outstanding pull of each output stream, because the wire gives a stream frame no
 * request id: a second concurrent pull of the same stream would be indistinguishable from the first.
 * A frame that cannot be routed, or a response the primitives do not define, fails the whole channel
 * instead of guessing at host state that no longer matches the helper's.
 * @module @deepseek-ai/dsh-windows-endpoint/session
 */
import { HarnessError } from '@deepseek-ai/dsh-error'
import { assertNever, type JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  parsePrimitiveResponse,
  PRIMITIVE_KILL,
  PRIMITIVE_READ_STREAM,
  PRIMITIVE_SPAWN,
  type PrimitiveErrorResponse,
  type PrimitiveSuccessResponse,
} from './primitives.ts'
import {
  EndpointProtocolError,
  type EndpointFrame,
  type EndpointHandle,
  type ExitResult,
  type OutputStream,
  type StreamFrame,
} from './protocol.ts'
import type { EndpointClose } from './transport.ts'

/** Failure classes the endpoint host reports instead of parsing messages. */
export type EndpointExecutionErrorCode =
  | 'ENDPOINT_SPAWN_FAILED'
  | 'ENDPOINT_KILL_FAILED'
  | 'ENDPOINT_WORKDIR'
  | 'ENDPOINT_PROTOCOL'
  | 'ENDPOINT_CLOSED'
  | 'ENDPOINT_CANCELLED'

/** A failure the endpoint host owns, such as a refused spawn or an unroutable frame. */
export class EndpointExecutionError extends HarnessError {
  /** Stable failure class callers route on rather than parsing the message. */
  declare readonly code: EndpointExecutionErrorCode
}

/** The process-creation fields one spawn request carries. */
export interface SpawnFields {
  /** Finished command line whose quoting the helper preserves. */
  readonly commandLine: string
  /** Working directory in the remote machine's filesystem. */
  readonly cwd: string
  /** Environment entries overlaid on the helper's own environment; `null` removes the inherited name. */
  readonly env: Readonly<Record<string, string | null>>
  /** Standard input as base64 text, or null to leave the descriptor absent. */
  readonly stdin: string | null
}

/** The helper's answer to one spawn request. */
export type SpawnAnswer =
  | { readonly kind: 'spawned'; readonly handle: EndpointHandle }
  | { readonly kind: 'refused'; readonly error: EndpointExecutionError }
  | { readonly kind: 'failed'; readonly error: Error }

/** The answer to one output pull. */
export type StreamAnswer =
  | { readonly kind: 'chunk'; readonly payload: Buffer; readonly eof: boolean }
  | { readonly kind: 'failed'; readonly error: Error }

/** The helper's answer to one kill request. */
export type KillAnswer =
  | { readonly kind: 'acknowledged' }
  | { readonly kind: 'refused'; readonly error: EndpointExecutionError }
  | { readonly kind: 'failed'; readonly error: Error }

/** One request body an extension primitive carries; its `op` names the primitive and its id is assigned here. */
export type EndpointCallRequest = { readonly [field: string]: JsonValue }

/** The helper's answer to one extension request, as the extension serialized it. */
export type EndpointCallAnswer =
  | { readonly ok: true; readonly value: JsonValue | undefined }
  | { readonly ok: false; readonly code: string | undefined; readonly message: string }

/** One parsed response payload, before the sender knows which primitive it answers. */
type ParsedResponse = PrimitiveSuccessResponse | PrimitiveErrorResponse

/** The channel surface a session consumes; an `EndpointChannel` satisfies it. */
export interface EndpointSessionChannel {
  /**
   * Subscribe to decoded frames.
   * @param listener - receives each frame in wire order.
   * @returns the unsubscribe function for this subscription.
   */
  onFrame(listener: (frame: EndpointFrame) => void): () => void
  /**
   * Encode and write one frame.
   * @param frame - frame to serialize.
   * @returns a promise that resolves once the bytes are handed to the socket.
   */
  send(frame: EndpointFrame): Promise<void>
  /** Settles once with the reason the channel stopped carrying frames. */
  readonly closed: Promise<EndpointClose>
  /**
   * End the connection gracefully and wait until it is closed.
   * @returns a promise that settles when the socket closed.
   */
  close(): Promise<void>
  /**
   * Destroy the connection immediately, recording the failure callers read from `closed`.
   * @param error - failure to report.
   */
  destroy(error: Error): void
}

/** Settings for one session over an authenticated channel. */
export interface EndpointSessionOptions {
  /** Connected channel whose frames this session consumes. */
  readonly channel: EndpointSessionChannel
}

/**
 * The connection surface providers consume.
 *
 * Channels are single use. A channel that settled never reopens; a later operation opens a new one,
 * and a process it carried settles as killed with no replay.
 */
export interface EndpointSessionApi {
  /** Settles once with the reason the channel stopped carrying frames. */
  readonly closed: Promise<EndpointClose>
  /** Whether the channel can still carry requests. */
  readonly isOpen: boolean
  /**
   * Subscribe to the settled outcome of one process.
   * @param handle - wire handle of the process.
   * @param accept - receives the exit result when the helper reports it.
   * @returns the unsubscribe function for this subscription.
   */
  register(handle: EndpointHandle, accept: (result: ExitResult) => void): () => void
  /**
   * Start one process.
   * @param fields - command line, working directory, environment, and standard input.
   * @returns the helper's answer; never rejects, so an abandoned spawn still settles.
   */
  spawn(fields: SpawnFields): Promise<SpawnAnswer>
  /**
   * Pull the next chunk of one output stream.
   * @param handle - wire handle of the process.
   * @param stream - output stream to pull.
   * @param maxBytes - largest payload this pull may return.
   * @returns the chunk, or the failure that ended the pull; never rejects.
   */
  read(handle: EndpointHandle, stream: OutputStream, maxBytes: number): Promise<StreamAnswer>
  /**
   * Terminate one process and everything it spawned.
   * @param handle - wire handle of the process.
   * @returns the helper's answer; never rejects.
   */
  kill(handle: EndpointHandle): Promise<KillAnswer>
  /**
   * Send one extension request and read the answer its extension serialized.
   * @param request - request body whose `op` names the extension primitive.
   * @param signal - stops waiting; a response that arrives afterwards is discarded.
   * @returns the extension's serialized answer.
   */
  call(request: EndpointCallRequest, signal?: AbortSignal): Promise<EndpointCallAnswer>
  /** Stop routing frames; the channel itself is closed by the owner. */
  dispose(): void
}

/**
 * One host-side session: it sends primitive requests, routes the helper's frames back to their
 * request or process, and answers every outstanding operation when the channel ends.
 *
 * Channels are single use. A channel that settled never reopens; a later execution opens a new one,
 * and a process it carried settles as killed with no replay.
 */
export class EndpointSession implements EndpointSessionApi {
  private readonly channel: EndpointSessionChannel
  /** Requests whose answer still has to be read, including ones their caller stopped waiting for. */
  private readonly pending = new Map<number, (payload: JsonValue | undefined) => void>()
  private readonly pulls = new Map<string, { requestId: number; accept: (answer: StreamAnswer) => void }>()
  private readonly exits = new Map<number, (result: ExitResult) => void>()
  /** Exit frames that arrived before their process registered a listener; delivered on `register`. */
  private readonly pendingExits = new Map<number, ExitResult>()
  private readonly unsubscribe: () => void
  private readonly closeSignal: Promise<EndpointClose>
  private nextId = 1
  private settled = false

  /**
   * @param options - the authenticated channel this session speaks over.
   */
  constructor(options: EndpointSessionOptions) {
    this.channel = options.channel
    this.closeSignal = this.channel.closed
    this.unsubscribe = this.channel.onFrame((frame) => { this.receive(frame) })
    void this.closeSignal.then((close) => { this.settle(close) })
  }

  /** Settles once with the reason the channel stopped carrying frames. */
  get closed(): Promise<EndpointClose> {
    return this.closeSignal
  }

  /** Whether the channel can still carry requests. */
  get isOpen(): boolean {
    return !this.settled
  }

  /**
   * Subscribe to the settled outcome of one process.
   * @param handle - wire handle of the process.
   * @param accept - receives the exit result when the helper reports it.
   * @returns the unsubscribe function for this subscription.
   */
  register(handle: EndpointHandle, accept: (result: ExitResult) => void): () => void {
    const buffered = this.pendingExits.get(handle)
    if (buffered !== undefined) {
      this.pendingExits.delete(handle)
      accept(buffered)
      return () => {}
    }
    this.exits.set(handle, accept)
    return () => {
      if (this.exits.get(handle) === accept) this.exits.delete(handle)
    }
  }

  /**
   * Start one process.
   * @param fields - command line, working directory, environment, and standard input.
   * @returns the helper's answer; never rejects, so an abandoned spawn still settles.
   */
  spawn(fields: SpawnFields): Promise<SpawnAnswer> {
    return new Promise<SpawnAnswer>((resolve) => {
      this.request({ op: PRIMITIVE_SPAWN, ...fields }, (payload) => {
        const outcome = this.settledResponse(payload)
        if (outcome.kind === 'failed') {
          resolve(outcome)
          return
        }
        const response = outcome.response
        if (!response.ok) {
          resolve({ kind: 'refused', error: refusal('ENDPOINT_SPAWN_FAILED', 'the Windows helper could not start the process', response) })
          return
        }
        if (response.handle === undefined) {
          const error = new EndpointExecutionError('the Windows helper answered spawn without a process handle', 'ENDPOINT_PROTOCOL')
          this.fail(error)
          resolve({ kind: 'failed', error })
          return
        }
        resolve({ kind: 'spawned', handle: response.handle })
      })
    })
  }

  /**
   * Pull the next chunk of one output stream.
   * @param handle - wire handle of the process.
   * @param stream - output stream to pull.
   * @param maxBytes - largest payload this pull may return.
   * @returns the chunk, or the failure that ended the pull; never rejects.
   */
  read(handle: EndpointHandle, stream: OutputStream, maxBytes: number): Promise<StreamAnswer> {
    return new Promise<StreamAnswer>((resolve) => {
      if (this.settled) {
        resolve({ kind: 'failed', error: closedExecutionError() })
        return
      }
      const key = pullKey(handle, stream)
      if (this.pulls.has(key)) {
        const error = new EndpointExecutionError(
          `output stream ${stream} of process ${handle} already has an outstanding pull`,
          'ENDPOINT_PROTOCOL',
        )
        this.fail(error)
        resolve({ kind: 'failed', error })
        return
      }
      const pull = { requestId: 0, accept: resolve }
      this.pulls.set(key, pull)
      pull.requestId = this.request({ op: PRIMITIVE_READ_STREAM, handle, stream, maxBytes }, (payload) => {
        // A closed channel answers the pending pull through settle(); a response here is a failure.
        if (payload === undefined) return
        const parsed = this.parseResponse(payload)
        // The channel failed; this pull settles with the closed channel's failure.
        if (parsed.kind === 'invalid') {
          this.pulls.delete(key)
          resolve({ kind: 'failed', error: closedExecutionError() })
          return
        }
        this.pulls.delete(key)
        const error = parsed.response.ok
          ? new EndpointExecutionError(
            'the Windows helper answered a read-stream request with a response instead of a stream frame',
            'ENDPOINT_PROTOCOL',
          )
          : refusal('ENDPOINT_PROTOCOL', 'the Windows helper could not read the process output', parsed.response)
        this.fail(error)
        resolve({ kind: 'failed', error })
      })
    })
  }

  /**
   * Terminate one process and everything it spawned.
   * @param handle - wire handle of the process.
   * @returns the helper's answer; never rejects.
   */
  kill(handle: EndpointHandle): Promise<KillAnswer> {
    return new Promise<KillAnswer>((resolve) => {
      this.request({ op: PRIMITIVE_KILL, handle }, (payload) => {
        const outcome = this.settledResponse(payload)
        if (outcome.kind === 'failed') {
          resolve(outcome)
          return
        }
        if (!outcome.response.ok) {
          resolve({ kind: 'refused', error: refusal('ENDPOINT_KILL_FAILED', 'the Windows helper could not terminate the process', outcome.response) })
          return
        }
        resolve({ kind: 'acknowledged' })
      })
    })
  }

  /**
   * Send one extension request and read the answer its extension serialized.
   * @param request - request body whose `op` names the extension primitive.
   * @param signal - stops waiting; a response that arrives afterwards is discarded.
   * @returns the extension's serialized answer.
   * @throws EndpointExecutionError when the channel is closed or the caller cancels.
   */
  call(request: EndpointCallRequest, signal?: AbortSignal): Promise<EndpointCallAnswer> {
    return new Promise<EndpointCallAnswer>((resolve, reject) => {
      if (this.settled) {
        reject(closedExecutionError())
        return
      }
      if (signal?.aborted === true) {
        reject(cancelledExecutionError())
        return
      }
      let done = false
      const assignment: { requestId: number | undefined } = { requestId: undefined }
      const onAbort = (): void => {
        /* v8 ignore next -- the response removes this once listener, and a signal cannot abort twice. */
        if (done) return
        done = true
        /* v8 ignore next -- the request id is assigned before any abort event can run. */
        if (assignment.requestId !== undefined) {
          // The helper may still answer, and an unknown response would fail the whole channel. The
          // request stays outstanding with a discarding answer until it arrives or the channel ends.
          this.pending.set(assignment.requestId, discardResponse)
        }
        reject(cancelledExecutionError())
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      assignment.requestId = this.request(request, (payload) => {
        /* v8 ignore next -- an abandoned request answers through `discardResponse`, never this callback. */
        if (done) return
        done = true
        signal?.removeEventListener('abort', onAbort)
        /* v8 ignore next 4 -- a settled channel rejects callers before a request is registered. */
        if (payload === undefined) {
          reject(closedExecutionError())
          return
        }
        try {
          resolve(parseCallAnswer(payload))
        } catch (error) {
          this.fail(asError(error))
          reject(closedExecutionError())
        }
      })
    })
  }

  /**
   * End the connection gracefully; every outstanding operation settles as failed.
   * @returns a promise that resolves once the socket closed; idempotent.
   */
  async close(): Promise<void> {
    await this.channel.close()
  }

  /** Stop routing frames; the channel itself is closed by the owner. */
  dispose(): void {
    this.unsubscribe()
  }

  private receive(frame: EndpointFrame): void {
    if (this.settled) return
    switch (frame.type) {
      case 'response': this.receiveResponse(frame.payload); return
      case 'stream': this.receiveStream(frame); return
      case 'exit': this.receiveExit(frame.result); return
      case 'request':
        this.fail(new EndpointExecutionError('the Windows helper sent a request to its host', 'ENDPOINT_PROTOCOL'))
        return
      /* v8 ignore next -- the frame decoder reports only the four members this switch maps. */
      default: assertNever(frame)
    }
  }

  /**
   * Route one response to the request it answers.
   * @param payload - JSON body of the response frame.
   */
  private receiveResponse(payload: JsonValue): void {
    const id = responseIdOf(payload)
    if (id === undefined) {
      this.fail(new EndpointExecutionError('the Windows helper sent a response without a request id', 'ENDPOINT_PROTOCOL'))
      return
    }
    const accept = this.pending.get(id)
    if (accept === undefined) {
      this.fail(new EndpointExecutionError(
        `the Windows helper answered request ${id}, which is not outstanding`,
        'ENDPOINT_PROTOCOL',
      ))
      return
    }
    this.pending.delete(id)
    accept(payload)
  }

  /**
   * Route one stream frame to the outstanding pull of that stream.
   * @param frame - decoded stream frame.
   */
  private receiveStream(frame: StreamFrame): void {
    const key = pullKey(frame.handle, frame.stream)
    const pull = this.pulls.get(key)
    if (pull === undefined) {
      this.fail(new EndpointExecutionError(
        `the Windows helper sent output for stream ${frame.stream} of process ${frame.handle} with no pull outstanding`,
        'ENDPOINT_PROTOCOL',
      ))
      return
    }
    this.pulls.delete(key)
    // A read-stream request is answered by stream frames, never a response frame, so its pending
    // entry would otherwise outlive this pull until the channel closed.
    this.pending.delete(pull.requestId)
    pull.accept({ kind: 'chunk', payload: frame.payload, eof: frame.eof })
  }

  /**
   * Route one settled-process report to the process that owns it.
   * @param result - decoded exit result.
   */
  private receiveExit(result: ExitResult): void {
    const accept = this.exits.get(result.handle)
    if (accept === undefined) {
      // A fast-exiting process can deliver its exit in the same read as its spawn response, before
      // the consumer registers a listener; hold it until `register` drains it.
      this.pendingExits.set(result.handle, result)
      return
    }
    this.exits.delete(result.handle)
    accept(result)
  }

  /**
   * Send one request and hand its response body to the caller.
   * @param payload - request fields, without the session-assigned id.
   * @param accept - receives the raw response body, or undefined when the channel ended first.
   * @returns the request id assigned to this request.
   */
  private request(payload: EndpointCallRequest, accept: (payload: JsonValue | undefined) => void): number {
    if (this.settled) {
      accept(undefined)
      return 0
    }
    const id = this.nextId
    this.nextId += 1
    this.pending.set(id, accept)
    void this.channel.send({ type: 'request', payload: { ...payload, id } }).catch((error: unknown) => {
      this.fail(asError(error))
    })
    return id
  }

  /**
   * Parse one primitive response, failing the channel when the body is not a primitive response.
   * @param payload - raw response body.
   * @returns the parsed response, or the failure that already failed the channel.
   */
  /**
   * Read the response to one primitive request.
   *
   * A request whose response never arrived, or whose body the protocol rejected, leaves the channel
   * failed; either way the operation settles with the closed channel's failure.
   * @param payload - response body, or undefined when the channel ended first.
   * @returns the parsed response, or the failure the operation settles with.
   */
  private settledResponse(payload: JsonValue | undefined): { readonly kind: 'parsed'; readonly response: ParsedResponse } | { readonly kind: 'failed'; readonly error: Error } {
    if (payload === undefined) return { kind: 'failed', error: closedExecutionError() }
    const parsed = this.parseResponse(payload)
    // The channel failed; this operation settles with the closed channel's failure.
    if (parsed.kind === 'invalid') return { kind: 'failed', error: closedExecutionError() }
    return parsed
  }

  private parseResponse(payload: JsonValue): { readonly kind: 'parsed'; readonly response: ParsedResponse } | { readonly kind: 'invalid'; readonly error: Error } {
    try {
      return { kind: 'parsed', response: parsePrimitiveResponse(payload) }
    } catch (error) {
      const failure = asError(error)
      this.fail(failure)
      return { kind: 'invalid', error: failure }
    }
  }

  /**
   * Fail the channel; every outstanding operation settles and no frame is trusted afterwards.
   * @param error - failure the channel close reports.
   */
  private fail(error: Error): void {
    this.channel.destroy(error)
  }

  /**
   * Answer every outstanding operation once the channel ended.
   * @param close - reason the channel stopped carrying frames.
   */
  private settle(close: EndpointClose): void {
    this.settled = true
    const error = closedExecutionError(close)
    for (const accept of this.pending.values()) accept(undefined)
    this.pending.clear()
    for (const pull of this.pulls.values()) pull.accept({ kind: 'failed', error })
    this.pulls.clear()
    this.pendingExits.clear()
    this.exits.clear()
  }
}

/**
 * Compose the failing answer for an operation whose channel already ended.
 * @param close - reason the channel stopped carrying frames, when known.
 * @returns the endpoint failure to hand to a pending operation.
 */
function closedExecutionError(close?: EndpointClose): EndpointExecutionError {
  if (close === undefined) {
    return new EndpointExecutionError('the Windows endpoint connection is closed', 'ENDPOINT_CLOSED')
  }
  if (close.kind === 'failed') return new EndpointExecutionError(close.error.message, 'ENDPOINT_CLOSED')
  return new EndpointExecutionError('the Windows endpoint connection closed', 'ENDPOINT_CLOSED')
}

/**
 * Answer a request whose caller stopped waiting: its response is still read, then discarded.
 */
function discardResponse(): void {}

/**
 * Build the failure a caller reads after it stopped waiting for an extension answer.
 * @returns the cancellation failure.
 */
function cancelledExecutionError(): EndpointExecutionError {
  return new EndpointExecutionError('the endpoint request was cancelled before its answer arrived', 'ENDPOINT_CANCELLED')
}

/**
 * Build the endpoint failure for a request the helper refused.
 * @param code - endpoint failure class the refusal maps onto.
 * @param prefix - what the host was doing.
 * @param response - the helper's error response.
 * @returns the endpoint failure to report.
 */
function refusal(
  code: EndpointExecutionErrorCode,
  prefix: string,
  response: PrimitiveErrorResponse,
): EndpointExecutionError {
  return new EndpointExecutionError(`${prefix}: ${response.message}`, code)
}

/**
 * Validate one extension response body.
 * @param payload - raw response body.
 * @returns the extension's serialized answer.
 * @throws EndpointProtocolError when the body is not a success or failure envelope.
 */
function parseCallAnswer(payload: JsonValue): EndpointCallAnswer {
  /* v8 ignore next 3 -- response routing already rejects a body that is not a JSON object. */
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw responseInvalid('extension response body must be a JSON object')
  }
  const ok = payload.ok
  if (typeof ok !== 'boolean') throw responseInvalid('extension response ok must be a boolean')
  if (ok) {
    rejectUnknownKeys(payload, ['id', 'ok', 'value'])
    return { ok: true, value: payload.value }
  }
  rejectUnknownKeys(payload, ['id', 'ok', 'code', 'message'])
  const message = payload.message
  if (typeof message !== 'string') throw responseInvalid('extension response message must be a string')
  const code = payload.code
  if (code !== undefined && typeof code !== 'string') throw responseInvalid('extension response code must be a string')
  return { ok: false, code, message }
}

/**
 * Read the request id a response echoes.
 * @param payload - raw response body.
 * @returns the id, or undefined when the body carries no valid one.
 */
function responseIdOf(payload: JsonValue): number | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined
  const id = payload.id
  return typeof id === 'number' && Number.isSafeInteger(id) && id >= 1 ? id : undefined
}

/**
 * Reject a response field the envelope does not define.
 * @param fields - response body as an object.
 * @param allowed - fields the envelope accepts.
 * @throws EndpointProtocolError when an unknown field is present.
 */
function rejectUnknownKeys(fields: { readonly [key: string]: JsonValue }, allowed: readonly string[]): void {
  for (const key of Object.keys(fields)) {
    if (!allowed.includes(key)) throw responseInvalid(`extension response field ${key} is not part of its envelope`)
  }
}

/**
 * Build the failure for a malformed extension response.
 * @param message - what the body violated.
 * @returns the protocol failure to throw.
 */
function responseInvalid(message: string): EndpointProtocolError {
  return new EndpointProtocolError(message, 'FRAME_RESPONSE')
}

/**
 * Key one output stream's outstanding pull.
 * @param handle - wire handle of the process.
 * @param stream - output stream being pulled.
 * @returns the correlation key.
 */
function pullKey(handle: EndpointHandle, stream: OutputStream): string {
  return `${handle}:${stream}`
}

/**
 * Read a thrown value as an error for the channel's close report.
 * @param error - thrown value.
 * @returns the value itself when it is an error, otherwise a new error describing it.
 */
function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}
