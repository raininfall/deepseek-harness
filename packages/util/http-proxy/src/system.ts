/**
 * macOS system proxy discovery: read `scutil --proxy` and turn it into either a PAC URL or static
 * proxy fields. The parser is transport-free; only the default runner touches a process.
 * @module @deepseek-ai/dsh-http-proxy/system
 */

import { execFile } from 'node:child_process'
import { isSupportedProxyUrl } from './policy.ts'

/** Runs one command and returns its standard output. Tests inject a runner instead of reading the host. */
export type CommandRunner = (file: string, args: readonly string[]) => Promise<string>

/** A proxy configuration the operating system reports for the current primary network service. */
export type SystemProxySettings =
  | {
    /** A PAC file whose `FindProxyForURL` decides each request. */
    readonly kind: 'pac'
    /** The auto-configuration URL, already validated as http(s) or file. */
    readonly pacUrl: URL
  }
  | {
    /** A fixed proxy shared by every request the scheme selects. */
    readonly kind: 'static'
    /** Proxy for `http:` origins, when the system enables one. */
    readonly httpProxy?: string
    /** Proxy for `https:` origins, derived from the HTTP proxy when only that one is enabled. */
    readonly httpsProxy: string
    /** The system bypass list, still in the form macOS reported. */
    readonly exceptions: string
  }

/** What reading the system settings produced: settings, a deliberate absence, or a reported failure. */
export type SystemProxyResult =
  | { readonly kind: 'none' }
  | { readonly kind: 'settings'; readonly settings: SystemProxySettings }
  | { readonly kind: 'problem'; readonly message: string }

/** PAC URL schemes this package can load. */
const PAC_SCHEMES = new Set(['http:', 'https:', 'file:'])

/** One parsed `scutil --proxy` dictionary. */
interface ScutilDictionary {
  readonly values: ReadonlyMap<string, string>
  readonly exceptions: readonly string[]
}

/**
 * Read the flat key/value pairs and numbered exception entries from `scutil --proxy` output.
 *
 * @param output - the command's standard output.
 * @returns every scalar value plus the entries of every `ExceptionsList` array.
 */
function parseDictionary(output: string): ScutilDictionary {
  const values = new Map<string, string>()
  const exceptions: string[] = []
  let readingExceptions = false
  for (const line of output.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    if (readingExceptions) {
      if (trimmed === '}') {
        readingExceptions = false
        continue
      }
      const item = /^\d+\s*:\s*(.+)$/.exec(trimmed)
      if (item !== null) exceptions.push((item[1] as string).trim())
      continue
    }
    if (/^ExceptionsList\s*:\s*<array>\s*\{$/.test(trimmed)) {
      readingExceptions = true
      continue
    }
    const entry = /^([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(trimmed)
    if (entry !== null) values.set(entry[1] as string, (entry[2] as string).trim())
  }
  return { values, exceptions }
}

/**
 * Build one scheme's static proxy URL from its enable flag, host, and port.
 *
 * @param values - the parsed dictionary.
 * @param prefix - `HTTP` or `HTTPS`, the key family to read.
 * @param label - the scheme name used in a diagnostic.
 * @returns the proxy URL, a reported problem, or neither when the scheme is disabled.
 */
function parseStaticProxy(
  values: ReadonlyMap<string, string>,
  prefix: 'HTTP' | 'HTTPS',
  label: string,
): { readonly proxy?: string; readonly problem?: string } {
  if (values.get(`${prefix}Enable`) !== '1') return {}
  const host = values.get(`${prefix}Proxy`)?.trim() ?? ''
  const portValue = values.get(`${prefix}Port`)?.trim() ?? ''
  const port = Number(portValue)
  if (host === '' || !/^\d+$/.test(portValue) || port < 1 || port > 65_535) {
    return { problem: `the system ${label} proxy is enabled without a usable host and port; connecting directly` }
  }
  const bracketed = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  const proxy = `http://${bracketed}:${String(port)}`
  if (!isSupportedProxyUrl(proxy)) {
    return { problem: `the system ${label} proxy is enabled without a usable host and port; connecting directly` }
  }
  return { proxy }
}

/**
 * Turn one `scutil --proxy` output into a system proxy configuration.
 *
 * PAC takes precedence over fixed proxies, matching macOS: when auto-configuration is enabled the
 * system ignores the fixed entries. A mechanism that is enabled but unusable is reported rather
 * than silently skipped, so a broken system setting is visible at startup.
 *
 * @param output - the command's standard output.
 * @returns the settings, no configuration, or the reason the configuration is unusable.
 */
export function parseScutilProxy(output: string): SystemProxyResult {
  const { values, exceptions } = parseDictionary(output)
  if (values.get('ProxyAutoConfigEnable') === '1') {
    const pacUrl = URL.parse(values.get('ProxyAutoConfigURLString')?.trim() ?? '')
    if (pacUrl === null || !PAC_SCHEMES.has(pacUrl.protocol)) {
      return {
        kind: 'problem',
        message: 'the system proxy auto-configuration URL is not usable; connecting directly',
      }
    }
    return { kind: 'settings', settings: { kind: 'pac', pacUrl } }
  }
  const http = parseStaticProxy(values, 'HTTP', 'HTTP')
  if (http.problem !== undefined) return { kind: 'problem', message: http.problem }
  const https = parseStaticProxy(values, 'HTTPS', 'HTTPS')
  if (https.problem !== undefined) return { kind: 'problem', message: https.problem }
  const httpsProxy = https.proxy ?? http.proxy
  // An HTTPS proxy is derived from the HTTP one when macOS enables only the latter, so an absent
  // `httpsProxy` here means neither scheme is enabled.
  if (httpsProxy === undefined) return { kind: 'none' }
  return {
    kind: 'settings',
    settings: {
      kind: 'static',
      ...http.proxy === undefined ? {} : { httpProxy: http.proxy },
      httpsProxy,
      exceptions: exceptions.join(','),
    },
  }
}

/**
 * Run one command, collecting its standard output.
 *
 * @param file - the executable to run.
 * @param args - its arguments.
 * @returns the trimmed-independent standard output.
 */
/* v8 ignore start -- the default process adapter; every test injects a runner instead. */
function runCommand(file: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { encoding: 'utf8' }, (error, stdout) => {
      if (error !== null) {
        reject(error instanceof Error ? error : new Error('scutil failed'))
        return
      }
      resolve(stdout)
    })
  })
}
/* v8 ignore stop */

/**
 * Read the operating system's proxy configuration.
 *
 * Only macOS exposes it to this package; elsewhere the launch environment remains the mechanism.
 *
 * @param platform - the platform to read, defaulting to the current process.
 * @param run - the command runner, defaulting to `scutil`.
 * @returns the settings, no configuration, or the reason they could not be read.
 */
export async function readSystemProxySettings(
  platform: NodeJS.Platform = process.platform,
  run: CommandRunner = runCommand,
): Promise<SystemProxyResult> {
  if (platform !== 'darwin') return { kind: 'none' }
  try {
    return parseScutilProxy(await run('scutil', ['--proxy']))
  } catch {
    return { kind: 'problem', message: 'could not read the macOS proxy settings; connecting directly' }
  }
}
