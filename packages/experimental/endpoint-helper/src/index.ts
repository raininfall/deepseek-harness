/**
 * Deployable helper for the Windows execution endpoint.
 *
 * One process owns the deployment: it loads the shared secret, listens for the harness host, and
 * attaches the process primitives, the filesystem request family, and the subprocess facts to every
 * accepted channel. The
 * helper is a long-lived process rather than a plugin, so it registers nothing into a composition;
 * the host mounts [`dsh-endpoint`](../endpoint/README.md) and the providers that use the same wire.
 *
 * Each accepted channel gets its own helper and its own filesystem extension, so the local
 * provider's locks and open text streams end with that channel. The listener binds loopback by
 * default: the pre-shared key is the only authentication, so reach the helper through a tunnel
 * instead of exposing it on the network.
 * @module @deepseek-ai/dsh-endpoint-helper
 */
import type { TLSSocket } from 'node:tls'
import { errorMessage, HarnessError } from '@deepseek-ai/dsh-error'
import { createFileSystemExtension } from '@deepseek-ai/dsh-fs-endpoint/helper'
import { createSubprocessExtension } from '@deepseek-ai/dsh-subprocess-endpoint/helper'
import { environmentWithRipgrep, resolveRipgrepDirectory } from './ripgrep.ts'
import {
  startReverseSshTunnel,
  type ReverseSshTunnelOptions,
  type RunningReverseSshTunnel,
} from './reverse-ssh.ts'
import {
  AppContainerProfileManager,
  attachEndpointHelper,
  createAppContainerProfileExtension,
  EndpointTransportError,
  listenEndpointServer,
  type EndpointChannel,
  type EndpointHelper,
  type EndpointHelperInternals,
  type EndpointServer,
} from '@deepseek-ai/dsh-windows-endpoint'

/** Interface the helper binds when the caller names none. */
const DEFAULT_BIND = '127.0.0.1'

/** Local address a tunnel uses when the listener binds every interface. */
const LOOPBACK = '127.0.0.1'

/** Failure classes the running helper reports. */
export type EndpointHelperErrorCode = 'ENDPOINT_HELPER_LISTEN_FAILED'

/** A helper startup failure that no transport error class describes. */
export class EndpointHelperError extends HarnessError {
  /** Stable failure class callers route on rather than parsing the message. */
  declare readonly code: EndpointHelperErrorCode
}

/** Settings for one running endpoint helper. */
export interface EndpointHelperOptions {
  /** 256-bit shared secret as 64 hexadecimal characters; the host must present the same value. */
  readonly secret: string
  /** TCP port to listen on; `0` binds an ephemeral port reported by the result. */
  readonly port: number
  /** Interface to bind; defaults to `127.0.0.1`, so one forwarded port reaches the helper. */
  readonly bind?: string
  /** Directory relative filesystem requests resolve against; defaults to the helper's own. */
  readonly cwd?: string
  /** Reverse SSH tunnel settings; undefined starts no tunnel. */
  readonly reverseSsh?: ReverseSshTunnelOptions
  /** Receives one line per accepted connection, closed connection, and listener state change. */
  readonly log?: (line: string) => void
  /** Test seams for the child-process factory and the Win32 Job host. */
  readonly internals?: EndpointHelperInternals
}

/** A helper that is listening and can be stopped. */
export interface RunningEndpointHelper {
  /** TCP port the listener bound; the resolved value when `port: 0` was requested. */
  readonly port: number
  /**
   * Stop serving: dispose every attached helper, close every channel, and close the listener.
   * @returns a promise that settles once everything is closed; idempotent.
   */
  close(): Promise<void>
}

/**
 * Start the deployable helper.
 *
 * The listener accepts PSK-authenticated channels; each one receives the process primitives, the
 * filesystem request family, and the subprocess facts, and its helper is disposed when the channel
 * closes.
 * @param options - secret, port, optional bind address, filesystem working directory, optional
 *   reverse SSH tunnel settings, logger, and test seams.
 * @returns the running helper, whose `port` is the resolved listening port.
 * @throws EndpointTransportError with code `INVALID_SECRET` when the secret is not 64 hexadecimal characters.
 * @throws EndpointHelperError with code `ENDPOINT_HELPER_LISTEN_FAILED` when the bind fails.
 */
export async function startEndpointHelper(options: EndpointHelperOptions): Promise<RunningEndpointHelper> {
  const bind = options.bind ?? DEFAULT_BIND
  const log = options.log ?? ((): void => {})
  // The packaged ripgrep belongs to this machine, so its directory joins PATH before any channel
  // resolves a bare `rg`; a deployment without it keeps `ripgrepPath` as the only source.
  const ripgrepDirectory = resolveRipgrepDirectory()
  const subprocessEnv = ripgrepDirectory === undefined
    ? undefined
    : environmentWithRipgrep(process.env, ripgrepDirectory)
  log(ripgrepDirectory === undefined
    ? 'ripgrep: packaged binary not installed; name ripgrepPath for remote searches'
    : `ripgrep: ${ripgrepDirectory}`)
  // AppContainer profiles are a Windows-only resource. One manager owns every channel's profiles
  // so a helper restart can sweep what a previous process left behind.
  const profiles = process.platform === 'win32' ? new AppContainerProfileManager() : undefined
  if (profiles !== undefined) {
    try {
      const removed = profiles.sweepOrphans()
      if (removed.length > 0) log(`appcontainer: removed ${String(removed.length)} orphan profile(s)`)
    } catch (error) {
      log(`appcontainer: orphan profile sweep failed: ${errorMessage(error)}`)
    }
  }
  const helpers = new Set<EndpointHelper>()
  const channels = new Set<EndpointChannel>()
  // The TLS server reports the peer address before it invokes the connection callback, so this
  // queue pairs each accepted channel with the socket it arrived on.
  const remoteAddresses: string[] = []

  const accept = (channel: EndpointChannel): void => {
    /* v8 ignore next -- the TLS server pushes one address for every connection callback */
    const remoteAddress = remoteAddresses.shift() ?? 'unknown address'
    log(`connection accepted from ${remoteAddress}`)
    channels.add(channel)
    const helper = attachEndpointHelper({
      channel,
      // The same patched PATH the subprocess extension consults is the base every spawn inherits,
      // so a bare `rg` resolves in a remote shell and not only in a resolve-executable answer.
      ...(subprocessEnv === undefined ? {} : { env: subprocessEnv }),
      extensions: [
        createFileSystemExtension(options.cwd === undefined ? {} : { cwd: options.cwd }),
        createSubprocessExtension(subprocessEnv === undefined ? {} : { env: subprocessEnv }),
        ...profiles === undefined ? [] : [createAppContainerProfileExtension({ manager: profiles })],
      ],
    }, options.internals)
    helpers.add(helper)
    void channel.closed.then((close) => {
      helpers.delete(helper)
      helper.dispose()
      channels.delete(channel)
      log(`connection closed (${close.kind})`)
    })
  }

  let server: EndpointServer
  try {
    server = await listenEndpointServer({ secret: options.secret, port: options.port, host: bind, onConnection: accept })
  } catch (error) {
    // A malformed secret is the transport's own typed failure; only the bind needs this package's
    // error class, because the transport reports it as a bare Node listen error.
    if (error instanceof EndpointTransportError) throw error
    throw new EndpointHelperError(
      `endpoint helper could not bind ${bind}:${String(options.port)}: ${errorMessage(error)}`,
      'ENDPOINT_HELPER_LISTEN_FAILED',
      { cause: error },
    )
  }
  server.listener.prependListener('secureConnection', (socket: TLSSocket) => {
    /* v8 ignore next -- an accepted TCP socket always reports its peer address */
    remoteAddresses.push(socket.remoteAddress ?? 'unknown address')
  })

  const tunnel: RunningReverseSshTunnel | undefined = options.reverseSsh === undefined
    ? undefined
    : startReverseSshTunnel(options.reverseSsh, {
      localHost: bind === '0.0.0.0' ? LOOPBACK : bind,
      localPort: server.port,
      log,
    })

  let closing: Promise<void> | undefined
  const close = async (): Promise<void> => {
    if (closing !== undefined) return closing
    closing = (async () => {
      if (tunnel !== undefined) await tunnel.close()
      for (const helper of [...helpers]) helper.dispose()
      helpers.clear()
      if (profiles !== undefined) {
        try {
          profiles.dispose()
        } catch (error) {
          log(`appcontainer: profile cleanup failed: ${errorMessage(error)}`)
        }
      }
      await Promise.all([...channels].map(async (channel) => { await channel.close() }))
      channels.clear()
      // The listener's own close stops accepting and closes any channel this set no longer holds.
      await server.close()
    })()
    return closing
  }

  return { port: server.port, close }
}

export type { ReverseSshTunnelOptions, ReverseSshTunnelContext } from './reverse-ssh.ts'
