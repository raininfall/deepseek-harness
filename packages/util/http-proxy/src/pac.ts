/**
 * PAC loading and evaluation: read an auto-configuration file, compile its `FindProxyForURL`, and
 * turn the returned directive list into a routing decision.
 *
 * The PAC runtime is imported lazily so a process with no PAC configured never loads it.
 * @module @deepseek-ai/dsh-http-proxy/pac
 */

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { errorMessage } from '@deepseek-ai/dsh-error'
import { ProxyError } from './error.ts'
import { isSupportedProxyUrl } from './policy.ts'

/** How long a remote PAC may take to arrive before startup gives up and connects directly. */
const PAC_FETCH_TIMEOUT_MS = 5_000

/** How long one `FindProxyForURL` evaluation may run before it is interrupted. */
const PAC_EVAL_TIMEOUT_MS = 5_000

/** Largest memory the PAC VM may grow to; a memory-bomb script is capped instead of exhausting the host. */
const PAC_MEMORY_LIMIT_BYTES = 16 * 1024 * 1024

/** One request's route as the PAC decided it. */
export type PacDecision =
  | { readonly kind: 'direct' }
  | { readonly kind: 'proxy'; readonly proxyUrl: string }
  | { readonly kind: 'unsupported'; readonly directives: readonly string[] }

/** A compiled PAC file. The caller owns it and must close it when the policy is disposed. */
export interface PacEvaluator {
  /**
   * Evaluate the PAC for one URL and read its directive list.
   * @param url - the request URL.
   * @returns the first usable route, or every refused directive.
   */
  decide(url: URL): Promise<PacDecision>
  /** Release the QuickJS runtime. */
  close(): void
}

/**
 * Read a PAC's returned directive list. Directives are tried in order, as browsers do: the first
 * usable one wins. A directive this package cannot route is skipped and named in the result when
 * nothing usable follows.
 *
 * @param result - the string `FindProxyForURL` returned.
 * @returns the first usable route, or every refused directive when none is usable.
 */
export function parsePacResult(result: string): PacDecision {
  const unsupported: string[] = []
  for (const raw of result.split(';')) {
    const directive = raw.trim()
    if (directive === '') continue
    const [type] = directive.split(/\s+/u)
    switch (type?.toUpperCase()) {
      case 'DIRECT':
        return { kind: 'direct' }
      case 'PROXY':
      case 'HTTP':
      case 'HTTPS': {
        const address = directive.slice(type.length).trim()
        const scheme = type.toUpperCase() === 'HTTPS' ? 'https' : 'http'
        const proxyUrl = `${scheme}://${address}`
        // A malformed member is not a supported fallback; keep trying the remaining directives.
        if (address !== '' && isSupportedProxyUrl(proxyUrl)) return { kind: 'proxy', proxyUrl }
        continue
      }
      default:
        unsupported.push(directive)
    }
  }
  return { kind: 'unsupported', directives: unsupported }
}

/**
 * Read a PAC file over http(s) or from disk.
 *
 * @param pacUrl - the validated auto-configuration URL.
 * @returns the PAC source text.
 */
async function loadPacText(pacUrl: URL): Promise<string> {
  if (pacUrl.protocol === 'file:') return await readFile(fileURLToPath(pacUrl), 'utf8')
  const response = await fetch(pacUrl, { signal: AbortSignal.timeout(PAC_FETCH_TIMEOUT_MS) })
  if (!response.ok) {
    throw new ProxyError(`PAC request failed with status ${String(response.status)}`, 'PROXY_PAC_LOAD_FAILED')
  }
  return await response.text()
}

/**
 * Resolve one evaluation before its deadline, so an evaluation that awaits a never-settling PAC
 * helper fails with a typed timeout instead of hanging the request.
 * @param promise - the evaluation promise.
 * @param url - the request URL, named in the timeout failure.
 * @returns the evaluation result, or rejects with `ProxyError` `PROXY_PAC_TIMED_OUT` at the deadline.
 */
function withinDeadline(promise: Promise<string>, url: URL): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new ProxyError(
        `the system proxy auto-configuration did not decide a route for ${url.hostname} in time`,
        'PROXY_PAC_TIMED_OUT',
      ))
    }, PAC_EVAL_TIMEOUT_MS)
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error: unknown) => { clearTimeout(timer); reject(error) },
    )
  })
}

/**
 * Load and compile a PAC file.
 *
 * @param pacUrl - the validated auto-configuration URL.
 * @returns the compiled evaluator, which the caller must close.
 */
export async function loadPacEvaluator(pacUrl: URL): Promise<PacEvaluator> {
  const text = await loadPacText(pacUrl)
  const [{ createPacResolver }, { QuickJS }] = await Promise.all([
    import('pac-resolver'),
    import('quickjs-wasi'),
  ])
  // The interrupt deadline of the evaluation currently running in the VM. QuickJS polls the handler
  // between bytecode instructions, so a PAC that loops synchronously is stopped instead of freezing
  // the process; an evaluation that awaits a helper is bounded separately by {@link withinDeadline}.
  let deadline = 0
  const qjs = await QuickJS.create({
    memoryLimit: PAC_MEMORY_LIMIT_BYTES,
    interruptHandler: () => deadline !== 0 && Date.now() > deadline,
  })
  try {
    const findProxyForURL = createPacResolver(qjs, text, { filename: pacUrl.pathname })
    return {
      decide: async (url) => {
        const mine = Date.now() + PAC_EVAL_TIMEOUT_MS
        deadline = mine
        try {
          return parsePacResult(await withinDeadline(findProxyForURL(url, url.hostname), url))
        } catch (error) {
          if (error instanceof ProxyError) throw error
          throw new ProxyError(
            `the system proxy auto-configuration failed for ${url.hostname}: ${errorMessage(error)}`,
            'PROXY_PAC_EVAL_FAILED',
            { cause: error },
          )
        } finally {
          // A concurrent evaluation may have armed a later deadline; do not clear it.
          if (deadline === mine) deadline = 0
        }
      },
      close: () => { qjs.dispose() },
    }
  } catch (error) {
    qjs.dispose()
    throw error
  }
}
