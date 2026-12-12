/**
 * Shared connection owner for one Windows execution endpoint.
 *
 * Every provider that works in the same remote execution world — the PowerShell executor, the
 * filesystem provider — connects through this service instead of opening its own channel. One
 * authenticated channel serves all of them: it opens on first use, is shared by concurrent callers,
 * and is replaced for later work after it ends. A settled channel is never reused and nothing it
 * carried is replayed, so each remote process or mutation starts on a live connection.
 *
 * The service owns connection geometry only: the peer address, the pre-shared key, and the
 * handshake deadline. Execution budgets, output caps, and provider-side path boundaries belong to
 * the providers that resolve them.
 * @module @deepseek-ai/dsh-endpoint
 */
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  connectEndpointChannel,
  EndpointExecutionError,
  EndpointSession,
  type EndpointSessionApi,
} from '@deepseek-ai/dsh-windows-endpoint'
import { assertServiceableConfig, MAX_TCP_PORT } from './config.ts'

/** Deployment-owned endpoint peer identity; no model argument selects these values. */
export interface Config {
  /** Host or address the Windows helper listens on. */
  host: string
  /** TCP port the Windows helper listens on. */
  port: number
  /** 256-bit pre-shared key as 64 hexadecimal characters; a different secret fails the TLS handshake. */
  secret: string
  /** Deadline for the TLS handshake, in milliseconds; it bounds no work after the handshake. */
  connectTimeoutMs: number
}

declare module '@deepseek-ai/cordis' {
  interface Context { endpoint: EndpointConnection }
}

/**
 * Connection service registered as `ctx.endpoint`.
 *
 * Providers declare `inject = ['endpoint']`, so the service is ready before they load and is
 * disposed after them; its disposal closes the shared channel, and the remote kill-on-close Job
 * Objects terminate every process tree that channel carried.
 */
export class EndpointConnection extends Service {
  static Config = z.object({
    host: z.string().default('127.0.0.1'),
    port: z.number().min(1).max(MAX_TCP_PORT).step(1).required(),
    secret: z.string().pattern(/^[0-9a-f]{64}$/i).role('secret').required(),
    connectTimeoutMs: z.number().default(10_000),
  })

  private readonly config: Required<Config>
  private current: EndpointSession | undefined
  private connecting: Promise<EndpointSession> | undefined
  private disposed = false
  private disposal: Promise<void> | undefined

  /**
   * @param ctx - the context this service registers as `ctx.endpoint` in.
   * @param config - validated plugin configuration.
   * @throws Error when the configuration cannot be used.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx, 'endpoint')
    this.config = config
    assertServiceableConfig(this.config)
    ctx.effect(() => async () => { await this.dispose() })
  }

  /**
   * The channel providers share: the open one, the one being opened, or a fresh authenticated one.
   * @returns the session to send primitives over.
   * @throws EndpointExecutionError when the service was disposed, or EndpointTransportError when the
   *   secret, deadline, or handshake cannot be used.
   */
  connect(): Promise<EndpointSessionApi> {
    if (this.disposed) {
      return Promise.reject(new EndpointExecutionError('the endpoint connection service was disposed', 'ENDPOINT_CLOSED'))
    }
    const current = this.current
    if (current !== undefined) {
      if (current.isOpen) return Promise.resolve(current)
      // The channel that carried earlier work is gone; later work opens a new one rather than
      // replaying anything it carried.
      this.current = undefined
    }
    if (this.connecting !== undefined) return this.connecting
    // Only one attempt opens at a time, so the attempt that finishes here is this one.
    const connecting = this.open().finally(() => { this.connecting = undefined })
    this.connecting = connecting
    // Each caller races its own work against its own deadline, so a rejected attempt must not
    // surface as an unhandled rejection when its last waiter already gave up.
    void connecting.catch(() => {})
    return connecting
  }

  /**
   * Close the shared channel and wait until it is closed.
   * @returns a promise that settles once the socket closed; idempotent.
   */
  dispose(): Promise<void> {
    this.disposal ??= this.disposeOnce()
    return this.disposal
  }

  private async disposeOnce(): Promise<void> {
    this.disposed = true
    const session = this.current
    this.current = undefined
    // Closing the connection is the endpoint's termination guarantee: every process it carried
    // joins a kill-on-close Job, so no kill request has to arrive first.
    if (session !== undefined) await session.close()
    session?.dispose()
    // An attempt still opening sees the disposal flag and closes its own channel.
    await this.connecting?.catch(() => {})
  }

  /**
   * Authenticate one channel and adopt it for later callers.
   * @returns the session over the new channel.
   * @throws EndpointExecutionError when the service was disposed while the channel opened.
   * @throws EndpointTransportError when the secret or deadline is invalid, or the handshake fails.
   */
  private async open(): Promise<EndpointSession> {
    const channel = await connectEndpointChannel({
      host: this.config.host,
      port: this.config.port,
      secret: this.config.secret,
      timeoutMs: this.config.connectTimeoutMs,
    })
    const session = new EndpointSession({ channel })
    if (this.disposed) {
      await session.close()
      throw new EndpointExecutionError('the endpoint connection service was disposed while its connection opened', 'ENDPOINT_CLOSED')
    }
    this.current = session
    return session
  }
}

export default EndpointConnection
