/**
 * Test fixture: an authenticated endpoint listener whose helper answers are scripted per test.
 *
 * The provider under test connects over the real PSK TLS channel, so these suites exercise the
 * transport, framing, and request correlation a real helper uses while each test keeps control of
 * the responses, the stream chunks, and the moment the connection ends.
 * @module @deepseek-ai/dsh-pwsh-endpoint/tests/fixtures/scripted-endpoint
 */
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  listenEndpointServer,
  type EndpointChannel,
  type EndpointFrame,
  type EndpointHandle,
  type EndpointServer,
  type OutputStream,
} from '@deepseek-ai/dsh-windows-endpoint'

/** Secret every scripted test connection uses. */
export const TEST_SECRET = 'ab'.repeat(32)

/**
 * Brand a wire handle for one test frame.
 * @param value - raw handle number the scripted helper uses.
 * @returns the branded handle a stream or exit frame carries.
 */
export function wireHandle(value: number): EndpointHandle {
  return value as EndpointHandle
}

/** One decoded request frame body. */
export interface ScriptedRequest {
  /** Request id the response must echo. */
  readonly id: number
  /** Primitive name. */
  readonly op: string
  /** Process handle for `read-stream` and `kill`. */
  readonly handle?: number
  /** Output stream selector for `read-stream`. */
  readonly stream?: number
  /** Pull limit for `read-stream`. */
  readonly maxBytes?: number
  /** Finished command line for `spawn`. */
  readonly commandLine?: string
  /** Working directory for `spawn`. */
  readonly cwd?: string
  /** Environment entries for `spawn`. */
  readonly env?: Readonly<Record<string, string>>
  /** Base64 standard input for `spawn`, or null. */
  readonly stdin?: string | null
}

/**
 * Narrow one decoded request body.
 * @param payload - JSON body of a request frame.
 * @returns the request fields the fixture exposes.
 * @throws Error when the payload is not a request the fixture can describe.
 */
function scriptedRequestOf(payload: JsonValue): ScriptedRequest {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error('scripted endpoint expected a JSON object request body')
  }
  const id = payload.id
  const op = payload.op
  if (typeof id !== 'number' || typeof op !== 'string') {
    throw new Error('scripted endpoint expected a request id and op')
  }
  const handle = typeof payload.handle === 'number' ? payload.handle : undefined
  const stream = typeof payload.stream === 'number' ? payload.stream : undefined
  const maxBytes = typeof payload.maxBytes === 'number' ? payload.maxBytes : undefined
  const commandLine = typeof payload.commandLine === 'string' ? payload.commandLine : undefined
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : undefined
  let stdin: string | null | undefined
  if (typeof payload.stdin === 'string') stdin = payload.stdin
  else if (payload.stdin === null) stdin = null
  const env: Record<string, string> | undefined = typeof payload.env === 'object' && payload.env !== null && !Array.isArray(payload.env)
    ? Object.fromEntries(Object.entries(payload.env).flatMap(([key, value]) => typeof value === 'string' ? [[key, value] as const] : []))
    : undefined
  return {
    id,
    op,
    ...handle === undefined ? {} : { handle },
    ...stream === undefined ? {} : { stream },
    ...maxBytes === undefined ? {} : { maxBytes },
    ...commandLine === undefined ? {} : { commandLine },
    ...cwd === undefined ? {} : { cwd },
    ...env === undefined ? {} : { env },
    ...stdin === undefined ? {} : { stdin },
  }
}

/**
 * One scripted helper endpoint.
 *
 * Set {@link handler} before the test runs a command; the default answers nothing, which is exactly
 * the stalled helper a deadline test needs.
 */
export class ScriptedEndpoint {
  /** Receives every request the provider sends, in wire order. */
  readonly requests: ScriptedRequest[] = []
  /** Every frame the provider sent, for assertions on ordering and absence. */
  readonly frames: EndpointFrame[] = []
  /** How many channels the provider authenticated, including reconnects. */
  connections = 0
  /** Answers each request; replaced per test. */
  handler: (request: ScriptedRequest, endpoint: ScriptedEndpoint) => void = () => {}
  /** Resolves once the provider's channel is authenticated. */
  connected!: Promise<void>
  /** Resolves once the provider's channel stopped carrying frames. */
  readonly channelClosed: Promise<void>
  private resolveConnected!: () => void
  private resolveChannelClosed!: () => void
  private server: EndpointServer | undefined
  private channel: EndpointChannel | undefined

  private constructor() {
    this.connected = new Promise<void>((resolve) => { this.resolveConnected = resolve })
    this.channelClosed = new Promise<void>((resolve) => { this.resolveChannelClosed = resolve })
  }

  /**
   * Listen on an ephemeral local port.
   * @returns the ready endpoint, whose port the provider configuration needs.
   */
  static async start(): Promise<ScriptedEndpoint> {
    const endpoint = new ScriptedEndpoint()
    endpoint.server = await listenEndpointServer({
      secret: TEST_SECRET,
      onConnection: (channel) => { endpoint.attach(channel) },
    })
    return endpoint
  }

  /** TCP port the provider must connect to. */
  get port(): number {
    if (this.server === undefined) throw new Error('scripted endpoint is not listening')
    return this.server.port
  }

  /**
   * Answer one request.
   * @param id - request id to echo.
   * @param body - rest of the response body.
   */
  respond(id: number, body: Record<string, JsonValue>): void {
    this.send({ type: 'response', payload: { id, ...body } })
  }

  /**
   * Send one frame.
   * @param frame - frame to write.
   */
  send(frame: EndpointFrame): void {
    if (this.channel === undefined) throw new Error('scripted endpoint has no connected channel')
    void this.channel.send(frame)
  }

  /** End the provider's connection with a transport failure. */
  destroy(error: Error): void {
    this.channel?.destroy(error)
  }

  /** Stop listening and close every open channel. */
  async close(): Promise<void> {
    await this.server?.close()
  }

  /**
   * Subscribe the fixture to one authenticated channel.
   * @param channel - accepted provider channel.
   */
  private attach(channel: EndpointChannel): void {
    this.channel = channel
    this.connections += 1
    void channel.closed.then(() => { this.resolveChannelClosed() })
    channel.onFrame((frame) => {
      this.frames.push(frame)
      if (frame.type !== 'request') return
      const request = scriptedRequestOf(frame.payload)
      this.requests.push(request)
      this.handler(request, this)
    })
    this.resolveConnected()
  }
}

/**
 * Listen for one scripted connection.
 * @returns the ready endpoint.
 */
export async function startScriptedEndpoint(): Promise<ScriptedEndpoint> {
  return ScriptedEndpoint.start()
}

/**
 * Answer every `read-stream` of one process with the next scripted chunk, ending the stream on the
 * last chunk and reporting the process exit after the output is delivered.
 * @param endpoint - endpoint answering the provider.
 * @param options - chunks per stream and the exit code.
 */
export function scriptStreams(
  endpoint: ScriptedEndpoint,
  options: {
    readonly handle?: number
    readonly stdout?: readonly string[]
    readonly stderr?: readonly string[]
    readonly exit?: { readonly code?: number; readonly signal?: string }
  },
): void {
  const handle = options.handle ?? 1
  const remaining: Record<number, string[]> = {
    1: [...(options.stdout ?? [])],
    2: [...(options.stderr ?? [])],
  }
  let exited = false
  endpoint.handler = (request, self) => {
    if (request.op === 'spawn') {
      self.respond(request.id, { ok: true, handle })
      return
    }
    if (request.op === 'read-stream') {
      const stream = request.stream ?? 1
      const queue = remaining[stream] ?? []
      const payload = queue.shift()
      const eof = payload === undefined
      self.send({ type: 'stream', handle: wireHandle(handle), stream: stream as OutputStream, eof, payload: Buffer.from(payload ?? '', 'utf8') })
      if (!exited && eof && remaining[1]?.length === 0 && remaining[2]?.length === 0) {
        exited = true
        self.send({ type: 'exit', result: { handle: wireHandle(handle), ...options.exit ?? { code: 0 } } })
      }
      return
    }
    if (request.op === 'kill') self.respond(request.id, { ok: true })
  }
}
