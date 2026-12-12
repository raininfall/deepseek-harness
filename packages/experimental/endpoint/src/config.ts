/**
 * Configuration ranges the endpoint connection schema cannot express, checked when the plugin loads.
 * @module @deepseek-ai/dsh-endpoint/config
 */
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'

/** Largest port a TCP listener can bind. */
export const MAX_TCP_PORT = 65_535

/**
 * Reject a connection configuration the host could not use.
 *
 * The schema expresses the secret's spelling, the port's TCP range, and the handshake deadline's
 * default, but not every numeric bound a timer requires, so a stored value that cannot run fails
 * when the service loads instead of during its first connection.
 * @param config - schema-valid configuration fields.
 * @throws Error naming the field that cannot be used.
 */
export function assertServiceableConfig(config: {
  readonly host: string
  readonly port: number
  readonly connectTimeoutMs: number
}): void {
  if (config.host.length === 0) throw new Error('endpoint: host must not be empty')
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > MAX_TCP_PORT) {
    throw new Error(`endpoint: port must be an integer from 1 through ${MAX_TCP_PORT}`)
  }
  if (!Number.isFinite(config.connectTimeoutMs) || config.connectTimeoutMs <= 0) {
    throw new Error('endpoint: connectTimeoutMs must be a positive finite number')
  }
  if (config.connectTimeoutMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`endpoint: connectTimeoutMs must be no greater than ${MAX_TIMER_DELAY_MS}`)
  }
}
