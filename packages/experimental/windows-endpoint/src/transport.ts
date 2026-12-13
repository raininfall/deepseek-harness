/**
 * PSK-authenticated TLS channel for the Windows execution endpoint.
 *
 * The helper listens and the host connects; both sides present the same 256-bit pre-shared key
 * under one fixed identity over `PSK-AES256-GCM-SHA384` at TLS 1.2. The cipher list admits no
 * certificate path, so a peer without the key fails the handshake and no unauthenticated fallback
 * exists. Framing is the only application protocol on the connection.
 * @module @deepseek-ai/dsh-windows-endpoint/transport
 */
import { connect, createServer, type ConnectionOptions, type Server, type TLSSocket } from 'node:tls'
import type { AddressInfo, Socket } from 'node:net'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { EndpointFrameDecoder, encodeFrame, type EndpointFrame } from './protocol.ts'

/** TLS identity an endpoint peer presents; a different identity fails the handshake. */
export const ENDPOINT_PSK_IDENTITY = 'dsh-endpoint'

/**
 * TLS settings that leave no certificate or downgrade path: one pre-shared-key cipher at TLS 1.2.
 *
 * `pskCallback` is added by the listener and the connector, because each side supplies its own key.
 */
export const ENDPOINT_TLS_OPTIONS = {
  ciphers: 'PSK-AES256-GCM-SHA384',
  minVersion: 'TLSv1.2',
  maxVersion: 'TLSv1.2',
} satisfies ConnectionOptions

/** Exactly the 64 hexadecimal characters of a 256-bit endpoint secret. */
const ENDPOINT_SECRET_PATTERN = /^[0-9a-f]{64}$/i

/** Failure classes the endpoint transport reports. */
export type EndpointTransportErrorCode = 'INVALID_SECRET' | 'INVALID_TIMEOUT' | 'HANDSHAKE' | 'TIMEOUT' | 'CLOSED'

/** A transport failure that prevents or ends a channel. */
export class EndpointTransportError extends HarnessError {
  /** Stable failure class callers route on rather than parsing the message. */
  declare readonly code: EndpointTransportErrorCode
}

/**
 * Decode the shared secret a peer carries.
 * @param secret - 256-bit secret as 64 hexadecimal characters.
 * @returns the 32 secret bytes used by the PSK handshake.
 * @throws EndpointTransportError when the text is not a 256-bit hexadecimal secret.
 */
export function decodeEndpointSecret(secret: string): Buffer {
  if (!ENDPOINT_SECRET_PATTERN.test(secret)) {
    throw new EndpointTransportError('endpoint secret must be 64 hexadecimal characters', 'INVALID_SECRET')
  }
  return Buffer.from(secret, 'hex')
}

/**
 * Why a channel stopped carrying frames.
 *
 * `closed` covers a local `close()` and a clean remote end; `failed` carries the socket error or
 * framing violation that ended the connection. Either outcome settles every process the channel
 * owned, and no frame is replayed on a new connection.
 */
export type EndpointClose =
  | { readonly kind: 'closed' }
  | { readonly kind: 'failed'; readonly error: Error }

/** Receives each decoded frame in wire order. */
export type EndpointFrameListener = (frame: EndpointFrame) => void

/**
 * One authenticated endpoint connection.
 *
 * Frames arrive through `onFrame`; a listener exception fails the channel rather than being
 * swallowed, because a consumer that cannot handle a frame leaves the remote process state unknown.
 * `send` serializes writes in call order and waits for socket backpressure, so a large stdout frame
 * or a burst of frames cannot interleave on the wire.
 */
export class EndpointChannel {
  private readonly socket: TLSSocket
  private readonly decoder = new EndpointFrameDecoder()
  private readonly frameListeners = new Set<EndpointFrameListener>()
  private readonly closeSignal: Promise<EndpointClose>
  private resolveClose!: (close: EndpointClose) => void
  private failure: Error | undefined
  private settled = false
  private writeChain: Promise<void> = Promise.resolve()

  /**
   * Wrap an authenticated socket. Transport entry points own construction: create channels through
   * `listenEndpointServer` and `connectEndpointChannel`.
   * @param socket - socket whose TLS handshake has completed.
   */
  constructor(socket: TLSSocket) {
    this.socket = socket
    this.closeSignal = new Promise<EndpointClose>((resolve) => { this.resolveClose = resolve })
    socket.on('data', (chunk: Buffer) => { this.receive(chunk) })
    socket.on('error', (error: Error) => { this.destroy(error) })
    socket.on('close', () => { this.settle() })
  }

  /** Settles once with the reason this channel stopped carrying frames. */
  get closed(): Promise<EndpointClose> {
    return this.closeSignal
  }

  /** Whether the channel has settled; a settled channel cannot send. */
  get isSettled(): boolean {
    return this.settled
  }

  /**
   * Subscribe to decoded frames.
   * @param listener - receives each frame in wire order; an exception settles the channel as failed.
   * @returns the unsubscribe function for this subscription.
   */
  onFrame(listener: EndpointFrameListener): () => void {
    this.frameListeners.add(listener)
    return () => { this.frameListeners.delete(listener) }
  }

  /**
   * Encode and write one frame after every earlier `send` on this channel.
   * @param frame - frame to serialize.
   * @returns a promise that resolves once the bytes are handed to the socket, or after backpressure clears.
   * @throws EndpointTransportError when the channel is already settled.
   * @throws EndpointProtocolError when the frame cannot be encoded.
   */
  send(frame: EndpointFrame): Promise<void> {
    const write = this.writeChain.then(async () => { await this.writeFrame(frame) })
    this.writeChain = write.then(() => undefined, () => undefined)
    return write
  }

  /**
   * End the connection gracefully and wait until it is closed.
   * @returns a promise that settles when the socket closed; idempotent.
   */
  async close(): Promise<void> {
    if (!this.settled) this.socket.end()
    await this.closeSignal
  }

  /**
   * Destroy the connection immediately, recording the failure callers read from `closed`.
   * @param error - failure to report; omitted when the transport is being torn down deliberately.
   */
  destroy(error?: Error): void {
    if (error !== undefined) this.failure ??= error
    this.socket.destroy()
  }

  private receive(chunk: Buffer): void {
    let frames: EndpointFrame[]
    try {
      frames = this.decoder.push(chunk)
    } catch (error) {
      this.destroy(asError(error))
      return
    }
    for (const frame of frames) {
      for (const listener of this.frameListeners) {
        try {
          listener(frame)
        } catch (error) {
          this.destroy(asError(error))
        }
      }
    }
  }

  private async writeFrame(frame: EndpointFrame): Promise<void> {
    if (this.settled) throw new EndpointTransportError('channel is closed', 'CLOSED')
    if (this.socket.write(encodeFrame(frame))) return
    await this.waitForDrain()
  }

  private waitForDrain(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const settle = (error?: Error): void => {
        this.socket.off('drain', onDrain)
        this.socket.off('close', onClose)
        if (error === undefined) resolve()
        else reject(error)
      }
      const onDrain = (): void => { settle() }
      const onClose = (): void => { settle(new EndpointTransportError('channel closed before the frame flushed', 'CLOSED')) }
      this.socket.once('drain', onDrain)
      this.socket.once('close', onClose)
    })
  }

  private settle(): void {
    this.settled = true
    this.frameListeners.clear()
    this.resolveClose(this.failure === undefined ? { kind: 'closed' } : { kind: 'failed', error: this.failure })
  }
}

/** Settings for an endpoint listener that serves one host. */
export interface EndpointServerOptions {
  /** 256-bit shared secret as 64 hexadecimal characters; a different secret fails the TLS handshake. */
  readonly secret: string
  /** Receives each authenticated channel; the listener owns closing it afterwards. */
  readonly onConnection: (channel: EndpointChannel) => void
  /** Interface to bind; defaults to `127.0.0.1`, so one host reaches the helper without exposing a LAN address. */
  readonly host?: string
  /** TCP port to bind; defaults to `0`, which binds an ephemeral port reported by `EndpointServer.port`. */
  readonly port?: number
}

/** A listening endpoint that accepts PSK-authenticated channels. */
export interface EndpointServer {
  /** TCP port the listener bound; the resolved value when `port: 0` was requested. */
  readonly port: number
  /** Node TLS listener for advanced lifecycle control; the endpoint owns closing it. */
  readonly listener: Server
  /**
   * Stop accepting connections and close every open channel.
   * @returns a promise that settles once the listener and all channels are closed; idempotent.
   */
  close(): Promise<void>
}

/**
 * Listen for PSK-authenticated endpoint channels.
 * @param options - secret, connection handler, and optional bind address.
 * @returns the bound endpoint, whose `port` is the resolved listening port.
 * @throws EndpointTransportError when the secret is malformed.
 * @throws Error when the bind fails, such as an occupied port.
 */
export async function listenEndpointServer(options: EndpointServerOptions): Promise<EndpointServer> {
  const secret = decodeEndpointSecret(options.secret)
  const channels = new Set<EndpointChannel>()
  // Every accepted TCP connection, authenticated or still handshaking. The listener's close callback
  // waits for all of them, so a peer that opens a connection and never finishes the PSK handshake
  // must be destroyed rather than left to Node's handshake timeout.
  const connections = new Set<Socket>()
  const listener = createServer({
    ...ENDPOINT_TLS_OPTIONS,
    // A server-side pskCallback returns the key for the presented identity, not a negotiation.
    pskCallback: (_socket: TLSSocket, identity: string) => (identity === ENDPOINT_PSK_IDENTITY ? secret : null),
  }, (socket: TLSSocket) => {
    const channel = new EndpointChannel(socket)
    channels.add(channel)
    void channel.closed.then(() => { channels.delete(channel) })
    options.onConnection(channel)
  })
  listener.on('connection', (socket: Socket) => {
    connections.add(socket)
    socket.once('close', () => { connections.delete(socket) })
  })
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(options.port ?? 0, options.host ?? '127.0.0.1', () => {
      listener.off('error', reject)
      resolve()
    })
  })
  let closing: Promise<void> | undefined
  const close = async (): Promise<void> => {
    if (closing !== undefined) return closing
    closing = (async () => {
      // Closing the listener first stops new connections but settles only after the open ones end,
      // so the channels are closed before that callback is awaited.
      const stopped = listener.listening
        ? new Promise<void>((resolve) => { listener.close(() => { resolve() }) })
        : Promise.resolve()
      await Promise.all([...channels].map(async (channel) => { await channel.close() }))
      // Every authenticated channel is closed by now; what remains never completed a handshake and
      // would hold the listener's callback open until Node gives up on it.
      for (const socket of connections) socket.destroy()
      await stopped
    })()
    return closing
  }
  listener.on('error', (error: Error) => {
    for (const channel of channels) channel.destroy(error)
    void close()
  })
  // A TLS listener always binds TCP, so its address is an AddressInfo rather than a pipe name.
  return { port: (listener.address() as AddressInfo).port, listener, close }
}

/** Settings for the host side of one endpoint connection. */
export interface EndpointClientOptions {
  /** Host or address the helper listens on. */
  readonly host: string
  /** TCP port the helper listens on. */
  readonly port: number
  /** 256-bit shared secret as 64 hexadecimal characters; a different secret fails the TLS handshake. */
  readonly secret: string
  /** Deadline for the TLS handshake, in milliseconds; it does not bound work after the handshake. */
  readonly timeoutMs: number
  /** Cancels the handshake; once the handshake resolves, cancellation belongs to the execution seam. */
  readonly signal?: AbortSignal
}

/**
 * Open a PSK-authenticated channel to a helper.
 * @param options - peer address, secret, and handshake deadline.
 * @returns the authenticated channel.
 * @throws EndpointTransportError when the secret or deadline is invalid, the handshake fails, or the deadline passes.
 */
export async function connectEndpointChannel(options: EndpointClientOptions): Promise<EndpointChannel> {
  const secret = decodeEndpointSecret(options.secret)
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new EndpointTransportError(`handshake deadline ${options.timeoutMs} must be a positive number of milliseconds`, 'INVALID_TIMEOUT')
  }
  const { signal } = options
  if (signal?.aborted === true) signal.throwIfAborted()
  const socket = connect({
    ...ENDPOINT_TLS_OPTIONS,
    host: options.host,
    port: options.port,
    rejectUnauthorized: true,
    // The pre-shared key proves the peer; a certificate-based hostname check does not apply.
    checkServerIdentity: () => undefined,
    pskCallback: () => ({ psk: secret, identity: ENDPOINT_PSK_IDENTITY }),
  })
  const abort = (): void => { socket.destroy(asError(signal?.reason)) }
  signal?.addEventListener('abort', abort, { once: true })
  try {
    await waitForHandshake(socket, options.timeoutMs)
    return new EndpointChannel(socket)
  } catch (error) {
    socket.destroy()
    throw error
  } finally {
    signal?.removeEventListener('abort', abort)
  }
}

/**
 * Await the server's TLS handshake within its deadline.
 * @param socket - connecting socket.
 * @param timeoutMs - handshake deadline in milliseconds.
 * @returns a promise that resolves on `secureConnect`.
 * @throws EndpointTransportError when the handshake fails, closes, or outlives its deadline.
 */
function waitForHandshake(socket: TLSSocket, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: Error): void => {
      socket.off('secureConnect', onSecure)
      socket.off('error', onError)
      socket.off('close', onClose)
      clearTimeout(timer)
      if (error === undefined) resolve()
      else reject(error)
    }
    const onSecure = (): void => { finish() }
    const onError = (error: Error): void => {
      finish(new EndpointTransportError(`endpoint handshake failed: ${error.message}`, 'HANDSHAKE', { cause: error }))
    }
    /* v8 ignore next 2 -- Node reports a mid-handshake disconnect as an error first; this listener bounds a silent close. */
    const onClose = (): void => { finish(new EndpointTransportError('endpoint connection closed during the handshake', 'HANDSHAKE')) }
    const timer = setTimeout(() => {
      finish(new EndpointTransportError(`endpoint handshake exceeded ${timeoutMs} ms`, 'TIMEOUT'))
    }, timeoutMs)
    socket.once('secureConnect', onSecure)
    socket.once('error', onError)
    socket.once('close', onClose)
  })
}

/**
 * Read a thrown value as an error for the channel's close report.
 * @param error - thrown value, signal reason, or socket error.
 * @returns the value itself when it is an error, otherwise a new error describing it.
 */
function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}
