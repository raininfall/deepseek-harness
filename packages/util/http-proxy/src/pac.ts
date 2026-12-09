/**
 * PAC loading and evaluation: read an auto-configuration file, compile its `FindProxyForURL`, and
 * turn the returned directive list into a routing decision.
 *
 * The PAC runtime is imported lazily so a process with no PAC configured never loads it.
 * @module @deepseek-ai/dsh-http-proxy/pac
 */

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { isSupportedProxyUrl } from './policy.ts'

/** How long a remote PAC may take to arrive before startup gives up and connects directly. */
const PAC_FETCH_TIMEOUT_MS = 5_000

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
    throw new Error(`PAC request failed with status ${String(response.status)}`)
  }
  return await response.text()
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
  const qjs = await QuickJS.create()
  try {
    const findProxyForURL = createPacResolver(qjs, text, { filename: pacUrl.pathname })
    return {
      decide: async url => parsePacResult(await findProxyForURL(url, url.hostname)),
      close: () => { qjs.dispose() },
    }
  } catch (error) {
    qjs.dispose()
    throw error
  }
}
