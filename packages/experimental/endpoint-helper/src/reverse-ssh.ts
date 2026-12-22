/**
 * Supervises the helper's reverse SSH tunnel to the Harness host.
 *
 * The helper still serves its TLS-PSK listener on loopback. The tunnel process opens the configured
 * port on the SSH server so the Harness host can reach that listener through the SSH connection.
 * A tunnel process that exits or fails to start is restarted after the configured delay; closing
 * the tunnel stops both the current process and any pending restart.
 * @module @deepseek-ai/dsh-endpoint-helper/reverse-ssh
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { errorMessage } from '@deepseek-ai/dsh-error'

/** OpenSSH executable used when the deployment does not name another program. */
export const DEFAULT_REVERSE_SSH_PROGRAM = 'ssh'

/** Address on the SSH server that receives the forwarded port by default. */
export const DEFAULT_REVERSE_SSH_REMOTE_BIND = '127.0.0.1'

/** Delay before the helper restarts a tunnel process that exited. */
export const DEFAULT_REVERSE_SSH_RETRY_MS = 5_000

/** Settings for one reverse SSH tunnel from the Windows helper to the Harness host. */
export interface ReverseSshTunnelOptions {
  /** OpenSSH executable name or path. */
  readonly program: string
  /** SSH destination host or configured alias. */
  readonly host: string
  /** SSH server port; omitted leaves the OpenSSH configuration's port in effect. */
  readonly port?: number
  /** SSH user; omitted leaves the OpenSSH configuration's user in effect. */
  readonly user?: string
  /** Private key file; omitted leaves the OpenSSH configuration's identities in effect. */
  readonly identityFile?: string
  /** Bind address of the forwarded listener on the SSH server. */
  readonly remoteBind: string
  /** Port opened on the SSH server for the forwarded listener. */
  readonly remotePort: number
  /** Delay before restarting a tunnel process that exited. */
  readonly retryDelayMs: number
}

/** Listener coordinates and logger the tunnel connects to. */
export interface ReverseSshTunnelContext {
  /** Local address the endpoint helper listens on. */
  readonly localHost: string
  /** Local port the endpoint helper listens on. */
  readonly localPort: number
  /** Receives tunnel diagnostics. */
  readonly log: (line: string) => void
}

/** A supervised reverse SSH tunnel that can be stopped. */
export interface RunningReverseSshTunnel {
  /**
   * Stop the tunnel and wait for the current process to exit; idempotent.
   * @returns a promise that settles once any current tunnel process has exited.
   */
  close(): Promise<void>
}

/** Starts one tunnel process for the supplied program and arguments. */
export type ReverseSshSpawn = (program: string, args: readonly string[]) => ChildProcess

/** One active tunnel process and the promise that settles when it ends. */
interface ActiveTunnel {
  readonly child: ChildProcess
  readonly done: Promise<void>
}

/**
 * Build the OpenSSH argument vector for one reverse port forward.
 * @param options - tunnel destination, identity, and forwarding settings.
 * @param localHost - address of the endpoint helper's listener.
 * @param localPort - port of the endpoint helper's listener.
 * @returns arguments after the OpenSSH program.
 */
export function reverseSshArguments(
  options: ReverseSshTunnelOptions,
  localHost: string,
  localPort: number,
): string[] {
  const args = [
    '-N', '-T',
    '-o', 'BatchMode=yes',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'StrictHostKeyChecking=yes',
  ]
  if (options.port !== undefined) args.push('-p', String(options.port))
  if (options.user !== undefined) args.push('-l', options.user)
  if (options.identityFile !== undefined) args.push('-i', options.identityFile)
  const remote = `${formatForwardHost(options.remoteBind)}:${String(options.remotePort)}`
  const local = `${formatForwardHost(localHost)}:${String(localPort)}`
  args.push('-R', `${remote}:${local}`, options.host)
  return args
}

/**
 * Wrap an IPv6 literal for an OpenSSH forwarding specification.
 * @param address - host name or address.
 * @returns the address with brackets when it contains a colon.
 */
function formatForwardHost(address: string): string {
  return address.includes(':') ? `[${address}]` : address
}

/**
 * Start and supervise one reverse SSH tunnel.
 * @param options - destination, forwarding, and restart settings.
 * @param context - local helper listener coordinates and logger.
 * @param spawnProcess - child-process factory; defaults to OpenSSH process spawning.
 * @returns the running tunnel handle.
 */
export function startReverseSshTunnel(
  options: ReverseSshTunnelOptions,
  context: ReverseSshTunnelContext,
  spawnProcess: ReverseSshSpawn = (program, args) =>
    spawn(program, args, { stdio: ['ignore', 'ignore', 'pipe'] }),
): RunningReverseSshTunnel {
  let closed = false
  let closing: Promise<void> | undefined
  let retryTimer: NodeJS.Timeout | undefined
  let active: ActiveTunnel | undefined

  const scheduleRetry = (): void => {
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      launch()
    }, options.retryDelayMs)
  }

  const launch = (): void => {
    const args = reverseSshArguments(options, context.localHost, context.localPort)
    let child: ChildProcess
    try {
      child = spawnProcess(options.program, args)
    } catch (error) {
      context.log(`reverse ssh: failed to start: ${errorMessage(error)}`)
      scheduleRetry()
      return
    }
    const { promise: done, resolve: resolveDone } = Promise.withResolvers<void>()
    active = { child, done }
    let ended = false
    const finish = (detail: string): void => {
      if (ended) return
      ended = true
      active = undefined
      resolveDone()
      if (closed) return
      context.log(`reverse ssh: ${detail}`)
      scheduleRetry()
    }
    child.once('error', (error: Error) => { finish(`failed: ${errorMessage(error)}`) })
    child.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
      finish(signal === null ? `exited with code ${String(code)}` : `exited on signal ${signal}`)
    })
    if (child.stderr !== null) {
      child.stderr.on('data', (chunk: Buffer | string) => {
        for (const line of String(chunk).split(/\r?\n/u)) {
          if (line.length > 0) context.log(`reverse ssh: ${line}`)
        }
      })
    }
    context.log(`reverse ssh: forwarding ${options.remoteBind}:${String(options.remotePort)} to ${context.localHost}:${String(context.localPort)} via ${options.host}`)
  }

  const close = (): Promise<void> => {
    closing ??= (async () => {
      closed = true
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer)
        retryTimer = undefined
      }
      const current = active
      if (current === undefined) return
      current.child.kill()
      await current.done
    })()
    return closing
  }

  launch()
  return { close }
}
