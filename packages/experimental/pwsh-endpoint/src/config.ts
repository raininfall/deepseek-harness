/**
 * Configuration validation for the endpoint executor.
 *
 * The plugin's schema admits any number and string; these checks express the ranges the executor
 * actually needs — timer-representable budgets and a TCP port — so a stored value that cannot run
 * fails at the next command instead of inside a spawn. The `Config` type itself stays with the
 * plugin entry, because the loader and the configuration catalog read it there.
 * @module @deepseek-ai/dsh-pwsh-endpoint/config
 */
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import type { Config } from './index.ts'

/**
 * Assert that a numeric execution budget is positive and finite.
 * @param name - field name used by the failure message.
 * @param value - value to validate.
 * @throws Error when the value cannot bound a timer or an output cap.
 */
export function assertPositiveFinite(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`pwsh-endpoint: ${name} must be a positive finite number`)
  }
}

/**
 * Reject a resolved configuration this executor could not run with.
 *
 * The schema expresses neither "positive and finite" nor the timer bound the grace and handshake
 * fields have to fit, so a stored value that cannot be used fails at the next command.
 * @param config - the live configuration, schema-valid by construction.
 * @throws Error naming the field that cannot be used.
 */
/* jscpd:ignore-start -- this check mirrors dsh-pwsh-local's configuration ranges by design (see the package README). */
export function assertServiceableConfig(config: Config): void {
  assertPositiveFinite('timeoutMs', config.timeoutMs.get())
  assertPositiveFinite('maxTimeoutMs', config.maxTimeoutMs.get())
  assertPositiveFinite('maxOutputBytes', config.maxOutputBytes.get())
  assertPositiveFinite('maxSpillBytes', config.maxSpillBytes.get())
  assertPositiveFinite('graceMs', config.graceMs.get())
  if (config.graceMs.get() > MAX_TIMER_DELAY_MS) {
    throw new Error(`pwsh-endpoint: graceMs must be no greater than ${MAX_TIMER_DELAY_MS}`)
  }
}
/* jscpd:ignore-end */
