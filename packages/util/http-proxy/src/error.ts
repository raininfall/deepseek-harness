/**
 * Typed failures of the proxy policy layer, so a caller routes on the code rather than parsing a
 * message and a launcher supervisor can recognize a required-proxy failure.
 * @module @deepseek-ai/dsh-http-proxy/error
 */

import { HarnessError } from '@deepseek-ai/dsh-error'

/** Failure classes the proxy layer reports. */
export type ProxyErrorCode =
  | 'PROXY_PAC_LOAD_FAILED'
  | 'PROXY_PAC_EVAL_FAILED'
  | 'PROXY_PAC_UNSUPPORTED'
  | 'PROXY_PAC_TIMED_OUT'

/** A proxy policy failure, always carrying a stable machine-routable code. */
export class ProxyError extends HarnessError {
  /** Stable failure class callers route on rather than parsing the message. */
  declare readonly code: ProxyErrorCode
}
