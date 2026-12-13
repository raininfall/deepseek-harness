/**
 * Proxy installation: the transport half of this package. It owns undici's global dispatcher and the
 * process-wide record of which policy is active.
 *
 * `undici` is imported dynamically so the pure {@link ProxyPolicy} half stays loadable where no Node
 * transport exists, matching how `dsh-web-fetch-http` defers its own transport import.
 * @module @deepseek-ai/dsh-http-proxy/install
 */

import type { Dispatcher, Pool, ProxyAgent } from 'undici'
import {
  bypassesProxy,
  DIRECT_POLICY,
  hasProxyEnvironment,
  isLoopbackHost,
  isSupportedProxyUrl,
  mergeBypassList,
  noProxyFromEnvironment,
  POLICY_ENV_NAMES,
  PROXY_ENV_NAMES,
  proxyForUrl,
  resolveProxyPolicy,
  type EnvLookup,
  type ProxyPolicy,
} from './policy.ts'
import type { PacDecision, PacEvaluator } from './pac.ts'
import type { SystemProxySettings } from './system.ts'
import { ProxyError } from './error.ts'

/**
 * How long to wait before the one retry of a system PAC that failed to load. A PAC server that
 * starts with the login session may not be listening yet, while a PAC that failed for any other
 * reason fails again immediately after this wait.
 */
const PAC_RELOAD_DELAY_MS = 1_000


/** One installed PAC, together with the report channel and whether it has already spoken. */
interface PacRuntime {
  readonly noProxy: string
  readonly evaluator: PacEvaluator
  readonly agentFor: (proxy: string) => ProxyAgent
  readonly report: (message: string) => void
  /** Whether a failed or unusable PAC must stop the request instead of connecting directly. */
  readonly required: boolean
  reported: boolean
  /** Evaluations and dispatches started but not yet handed to a proxy agent or the direct pool. */
  pending: number
  /** Resolves the disposal wait once {@link pending} reaches zero. */
  idle: (() => void) | undefined
}

/**
 * Track one piece of work that must finish before the PAC runtime can be released.
 *
 * @param runtime - the installed PAC runtime.
 * @returns the release function, which must be called when the work is registered with a transport.
 */
function beginPacWork(runtime: PacRuntime): () => void {
  runtime.pending++
  return () => {
    runtime.pending--
    if (runtime.pending !== 0) return
    const idle = runtime.idle
    runtime.idle = undefined
    idle?.()
  }
}

/** The installed routing state: a policy resolved from an environment or the system, or a PAC. */
type ActivePolicy =
  | { readonly kind: 'http'; readonly policy: ProxyPolicy }
  | { readonly kind: 'pac'; readonly runtime: PacRuntime }

/** The active policy, or `undefined` until one is installed. Process-wide, like the dispatcher it tracks. */
let active: ActivePolicy | undefined

/**
 * The proxy environment as the user exported it, or `undefined` when no policy is installed.
 *
 * Owned by the OUTERMOST install: one layered over the launcher's would otherwise record the outer
 * policy's published values as if the user had written them, and
 * hand every child a normalization the user never asked for.
 *
 * {@link proxyEnvironmentForChild} keeps a value the user set rather than the one this process resolved from
 * it, so a SOCKS proxy `curl` can use is not replaced by an HTTP proxy named for another scheme.
 */
let inheritedProxyEnv: Readonly<Record<string, string | undefined>> | undefined

/** The dispatcher installed with {@link active}, so a route can hand back the one already routing. */
let installed: Dispatcher | undefined

/**
 * How this process must send one request.
 *
 * A caller that branches on the answer needs the transport that answer assumed, or an install or
 * disposal landing between the two would send the request somewhere the branch did not clear. The
 * proxied arm therefore carries the transport already routing by this policy: the global dispatcher
 * for a fixed policy, or the cached agent for the proxy a PAC named. Either is long-lived, so a
 * caller uses it and never closes it. Disposal closes that transport rather than destroying it, so
 * a request already dispatched when a policy is unmounted still finishes. The dispatcher belongs to
 * this package's undici: send through `undici.fetch` or `undici.request`, as `dsh-web-fetch-http`
 * does, rather than a fetch implementation from another undici copy.
 */
export type ProxyRoute =
  | { readonly proxied: true; readonly proxy: string; readonly dispatcher: Dispatcher }
  | { readonly proxied: false }

/** A route that sends nothing through a proxy, shared because it carries no per-request state. */
const DIRECT_ROUTE: ProxyRoute = { proxied: false }

/** Optional dispatcher transport choices shared by global installation and per-request construction. */
export interface DispatcherOptions {
  /**
   * Whether the dispatcher may negotiate HTTP/2. Unset keeps undici's own default; pass `false`
   * for a caller that cannot tolerate an idle h2 session's informational `UND_ERR_INFO` error.
   */
  readonly allowH2?: boolean
}

/**
 * Translate the optional policy into undici's Agent option, preserving its own default when unset.
 * @param options - dispatcher choices.
 * @returns the allowH2 fragment to spread into every Agent and ProxyAgent.
 */
function h2Options(options: DispatcherOptions): { readonly allowH2?: boolean } {
  return options.allowH2 === undefined ? {} : { allowH2: options.allowH2 }
}

/**
 * Report one PAC problem, at most once per installed policy: a broken PAC otherwise repeats the
 * same warning on every request for the life of the session.
 *
 * @param runtime - the PAC the request was evaluated against.
 * @param message - the operator-facing sentence.
 */
function reportPacProblem(runtime: PacRuntime, message: string): void {
  if (runtime.reported) return
  runtime.reported = true
  runtime.report(message)
}

/**
 * Fail one request whose PAC could not decide a route, for a launcher that requires the proxy.
 *
 * undici reports a dispatch failure through the handler's `onResponseError` with a controller; a
 * refused routing decision must not fall back to a direct connection, so it fabricates the minimal
 * controller the handler needs to surface the failure.
 * @param handler - the dispatch handler awaiting the request.
 * @param error - the routing failure.
 */
function failRequest(handler: Dispatcher.DispatchHandler, error: Error): void {
  const controller: Dispatcher.DispatchController = {
    aborted: false,
    paused: false,
    reason: null,
    abort() {},
    pause() {},
    resume() {},
  }
  handler.onResponseError?.(controller, error)
}

/**
 * Resolve one URL through a PAC, applying the same loopback and bypass rules every policy uses.
 *
 * @param runtime - the installed PAC runtime.
 * @param url - the request URL.
 * @returns the proxy URL to tunnel through, or `undefined` for a direct connection.
 */
async function pacProxyFor(runtime: PacRuntime, url: URL): Promise<string | undefined> {
  if (isLoopbackHost(url.hostname)) return undefined
  if (bypassesProxy(runtime.noProxy, url)) return undefined
  let decision: PacDecision
  try {
    decision = await runtime.evaluator.decide(url)
  } catch (error) {
    if (error instanceof ProxyError) throw error
    throw new ProxyError(
      `the system proxy auto-configuration failed for ${url.hostname}: ${describeError(error)}`,
      'PROXY_PAC_EVAL_FAILED',
      { cause: error },
    )
  }
  if (decision.kind === 'proxy') return decision.proxyUrl
  if (decision.kind === 'unsupported') {
    const message = 'the system proxy auto-configuration returned no usable route'
    if (runtime.required) throw new ProxyError(message, 'PROXY_PAC_UNSUPPORTED')
    reportPacProblem(runtime, `${message}; connecting directly`)
  }
  return undefined
}

/**
 * Decide how to send one request, and hand back the transport that decision assumed.
 *
 * @param url - the request URL.
 * @returns the proxied route with its proxy URL and dispatcher, or the direct route.
 */
export async function proxyRouteFor(url: URL): Promise<ProxyRoute> {
  const current = active
  const dispatcher = installed
  if (current === undefined || dispatcher === undefined) return DIRECT_ROUTE
  if (current.kind === 'pac') {
    const done = beginPacWork(current.runtime)
    try {
      const proxy = await pacProxyFor(current.runtime, url)
      return proxy === undefined
        ? DIRECT_ROUTE
        : { proxied: true, proxy, dispatcher: current.runtime.agentFor(proxy) }
    } catch (error) {
      if (current.runtime.required) throw error
      reportPacProblem(current.runtime, 'the system proxy auto-configuration could not decide a route; connecting directly')
      return DIRECT_ROUTE
    } finally {
      done()
    }
  }
  const proxy = proxyForUrl(current.policy, url)
  return proxy === undefined ? DIRECT_ROUTE : { proxied: true, proxy, dispatcher }
}

/**
 * Publish a policy through the proxy environment variables, which is how the consumers that read an
 * environment rather than a policy object — `node:http`'s `proxyEnv` and every spawned child — see
 * the one resolved answer, including the `ALL_PROXY` fallback and the merged loopback bypass that
 * neither derives on its own. The global dispatcher does not read these; it routes by the policy.
 *
 * @param policy - the policy to publish.
 * @returns a function restoring every name this call changed.
 */
function applyPolicyEnv(policy: ProxyPolicy): () => void {
  const previousInherited = inheritedProxyEnv
  inheritedProxyEnv = previousInherited ?? snapshotProxyEnv()
  const published: Record<string, string | undefined> = {}
  for (const [field, names] of Object.entries(POLICY_ENV_NAMES)) {
    const value = policy[field as keyof typeof POLICY_ENV_NAMES]
    for (const name of names) published[name] = value
  }
  const restore = writeProxyEnv(published)
  return () => {
    restore()
    inheritedProxyEnv = previousInherited
  }
}

/**
 * Read every proxy name this package publishes, as `process.env` holds it now.
 *
 * @returns one entry per name in {@link POLICY_ENV_NAMES}; `undefined` marks an absent name.
 */
function snapshotProxyEnv(): Record<string, string | undefined> {
  const snapshot: Record<string, string | undefined> = {}
  for (const names of Object.values(POLICY_ENV_NAMES)) {
    for (const name of names) snapshot[name] = process.env[name]
  }
  return snapshot
}

/**
 * Set every proxy name to the value `values` holds for it, removing a name whose value is `undefined`.
 *
 * @param values - the value each name in {@link POLICY_ENV_NAMES} should hold.
 * @returns a function restoring every name to what it held before this call.
 */
function writeProxyEnv(values: Readonly<Record<string, string | undefined>>): () => void {
  // Snapshot EVERY name before writing any of them. Windows folds environment names case-insensitively,
  // so reading the uppercase spelling after writing the lowercase one would read back the value just
  // written and restore the policy instead of the user's environment.
  const previous = snapshotProxyEnv()
  for (const name of Object.keys(previous)) {
    const value = values[name]
    if (value === undefined) Reflect.deleteProperty(process.env, name)
    else process.env[name] = value
  }
  return () => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) Reflect.deleteProperty(process.env, name)
      else process.env[name] = value
    }
  }
}

/**
 * Build the global dispatcher for one policy.
 *
 * Routing runs through {@link proxyForUrl} per origin, so `fetch` and every caller that asks where a
 * URL goes read the same answer from the same matcher. undici's `EnvHttpProxyAgent` cannot express
 * this policy: with no `HTTPS_PROXY` present it reuses the HTTP proxy for `https:`, which would
 * tunnel a scheme this package deliberately keeps direct after refusing the SOCKS or malformed URL
 * the user named for it — the route and the diagnostic would then disagree.
 *
 * @param policy - the policy to route by; it must proxy at least one scheme.
 * @param options - optional dispatcher overrides; `allowH2` unset keeps undici's own default.
 * @returns the dispatcher to install, owning every per-origin agent its factory created.
 */
async function createPolicyDispatcher(policy: ProxyPolicy, options: DispatcherOptions = {}): Promise<Dispatcher> {
  const { Agent, Pool, ProxyAgent } = await import('undici')
  // The HTTP/2 choice is the caller's: undici enables it by default, and a caller that cannot
  // tolerate an idle h2 session's informational `UND_ERR_INFO` error passes `allowH2: false`
  // instead of changing the process-wide default for every other outbound request.
  const h2 = h2Options(options)
  return new Agent({
    ...h2,
    factory(origin, passedOptions) {
      // undici declares this parameter as `Object`, discarding the pool options it actually passes.
      const passed = passedOptions as Pool.Options
      const proxy = proxyForUrl(policy, new URL(origin.toString()))
      if (proxy !== undefined) return new ProxyAgent({ ...passed, uri: proxy, ...h2 })
      // What undici's own default factory builds for these options, which `factory` replaces
      // wholesale. It reaches for a bare `Client` only at `connections: 1`, an option this
      // dispatcher never carries: it is constructed with undici's defaults.
      return new Pool(origin, { ...passed, ...h2 })
    },
  })
}

/**
 * Route this process's outbound HTTP through `policy`.
 *
 * Installing replaces undici's global dispatcher, which is what Node's built-in `fetch` resolves, so
 * every caller that issues a plain `fetch()` is covered without knowing this package exists. A policy
 * that proxies nothing installs a direct dispatcher and leaves the environment untouched.
 *
 * A worker thread has its own `globalThis` and so its own dispatcher; installing here does not
 * reach it. No worker installs one today: both this repository ships — the workflow engine and the
 * PTC runtime — evaluate model-authored scripts, which must not receive a proxy URL that may carry
 * credentials. A worker that needs the policy has to be handed one explicitly and install it itself.
 *
 * @param policy - the resolved policy to install.
 * @param options - optional dispatcher overrides; `allowH2` unset keeps undici's own default.
 * @returns a disposer restoring the previous dispatcher, policy, and environment, then closing the agent.
 */
async function installGlobalProxy(policy: ProxyPolicy, options: DispatcherOptions = {}): Promise<() => Promise<void>> {
  const previousPolicy = active
  if (policy.source === 'none') {
    // A direct policy mounted over an installed one must actually stop proxying. Recording the policy
    // alone would leave the previous agent as the global dispatcher, so a plain `fetch()` would keep
    // tunnelling while `proxyForUrl()` reported a direct connection — and `mode: 'off'` would be a
    // silent no-op. With nothing installed there is nothing to displace.
    if (previousPolicy === undefined) {
      active = { kind: 'http', policy }
      return () => {
        active = previousPolicy
        return Promise.resolve()
      }
    }
    const previousInstalled = installed
    // The install underneath published its normalized policy into `process.env`, which is what a
    // spawned child copies. With no policy active there is no normalization to stand behind, so the
    // user's own values return for the window and the outer install's come back when it ends. An
    // install underneath that proxied nothing published nothing, and there is nothing to put back.
    const restoreEnv = inheritedProxyEnv === undefined ? undefined : writeProxyEnv(inheritedProxyEnv)
    const undici = await import('undici')
    const previous = undici.getGlobalDispatcher()
    const direct = new undici.Agent(h2Options(options))
    undici.setGlobalDispatcher(direct)
    active = { kind: 'http', policy }
    installed = undefined
    return async () => {
      undici.setGlobalDispatcher(previous)
      active = previousPolicy
      installed = previousInstalled
      restoreEnv?.()
      await direct.close()
    }
  }
  const restoreEnv = applyPolicyEnv(policy)
  const { getGlobalDispatcher, setGlobalDispatcher } = await import('undici')
  const previousDispatcher = getGlobalDispatcher()
  const previousInstalled = installed
  const agent = await createPolicyDispatcher(policy, options)
  setGlobalDispatcher(agent)
  active = { kind: 'http', policy }
  installed = agent
  return async () => {
    setGlobalDispatcher(previousDispatcher)
    active = previousPolicy
    installed = previousInstalled
    restoreEnv()
    await agent.close()
  }
}

/**
 * Route this process's outbound HTTP through a PAC.
 *
 * The installed dispatcher composes the direct agent with one interceptor: it evaluates the PAC for
 * each request's URL and delegates to a cached `ProxyAgent` or to the direct pool. Keeping the
 * decision inside the dispatcher is what makes every plain `fetch()` covered without patching
 * `globalThis.fetch` and without each caller knowing a PAC exists.
 *
 * A PAC URL is evaluated once per process. The PAC runtime is released on disposal, together with
 * every proxy agent created for it.
 *
 * @param env - the launch environment, read for `NO_PROXY`.
 * @param pacUrl - the validated auto-configuration URL.
 * @param report - receives a diagnostic the runtime cannot deliver per request.
 * @param options - optional dispatcher overrides; `allowH2` unset keeps undici's own default.
 * @returns a disposer restoring the previous dispatcher and releasing the PAC runtime.
 */
async function installPacPolicy(
  env: EnvLookup,
  pacUrl: URL,
  report: (message: string) => void,
  options: DispatcherOptions = {},
): Promise<() => Promise<void>> {
  const { loadPacEvaluator } = await import('./pac.ts')
  const evaluator = await loadPacEvaluator(pacUrl)
  const undici = await import('undici')
  const h2 = h2Options(options)
  const direct = new undici.Agent(h2)
  const proxies = new Map<string, ProxyAgent>()
  const proxyAgent = (proxy: string): ProxyAgent => {
    const existing = proxies.get(proxy)
    if (existing !== undefined) return existing
    const created = new undici.ProxyAgent({ uri: proxy, ...h2 })
    proxies.set(proxy, created)
    return created
  }
  const runtime: PacRuntime = {
    noProxy: mergeBypassList(noProxyFromEnvironment(env)),
    evaluator,
    agentFor: proxyAgent,
    report,
    required: pacRequired(env),
    reported: false,
    pending: 0,
    idle: undefined,
  }
  const dispatcher = direct.compose(dispatch => (opts, handler) => {
    const origin = opts.origin
    if (origin === undefined) return dispatch(opts, handler)
    let url: URL
    try {
      url = new URL(opts.path, origin)
    } catch {
      return dispatch(opts, handler)
    }
    const done = beginPacWork(runtime)
    void pacProxyFor(runtime, url).then(
      (proxy) => {
        try {
          if (proxy === undefined) dispatch(opts, handler)
          else proxyAgent(proxy).dispatch(opts, handler)
        } finally {
          done()
        }
      },
      (error) => {
        try {
          if (runtime.required) {
            failRequest(handler, error instanceof Error ? error : new Error(String(error)))
          } else {
            reportPacProblem(runtime, 'the system proxy auto-configuration could not decide a route; connecting directly')
            dispatch(opts, handler)
          }
        } finally {
          done()
        }
      },
    )
    return true
  })
  const { getGlobalDispatcher, setGlobalDispatcher } = undici
  const previousDispatcher = getGlobalDispatcher()
  const previousPolicy = active
  const previousInstalled = installed
  setGlobalDispatcher(dispatcher)
  active = { kind: 'pac', runtime }
  installed = dispatcher
  return async () => {
    setGlobalDispatcher(previousDispatcher)
    active = previousPolicy
    installed = previousInstalled
    if (runtime.pending > 0) {
      await new Promise<void>((resolve) => { runtime.idle = resolve })
    }
    await Promise.all([...proxies.values()].map(async (agent) => { await agent.close() }))
    evaluator.close()
    await direct.close()
  }
}




/**
 * The proxy environment a spawned child needs.
 *
 * A child inherits the parent environment, which this process rewrote to its own resolved policy.
 * Handing that normalization straight through would replace values the user set for other tools, so
 * each proxy name the user exported is restored to what they wrote: a SOCKS proxy `curl` uses is
 * not swapped for the HTTP one this package fell back to for that scheme.
 *
 * A scheme the user named in neither casing carries the resolved value instead of being removed.
 * Without that the child's routing silently diverges from its parent's: `NODE_USE_ENV_PROXY` does
 * not read `ALL_PROXY`, so a child of a parent that resolved its proxy from that name would connect
 * directly while the parent proxies.
 *
 * The bypass list is always the resolved one. It only ever adds the loopback entries to what
 * the user wrote, so nothing is lost, and the child stops sending its own localhost traffic to a
 * proxy that cannot route it.
 *
 * The flag reaches only Node 22.21+ and 24+; an older runtime keeps that child direct. Such a child
 * also matches bypass entries with Node's own `NO_PROXY` rules, which differ from this package's in
 * their separators and IPv4-range support. Non-Node children (curl, git, pnpm) ignore the flag and
 * read the variables themselves.
 *
 * The flag is withheld when a proxy value the child receives is one this package refused. Node
 * parses `HTTP_PROXY` and `HTTPS_PROXY` under that flag before running the program, and exits on a
 * scheme other than `http:` or `https:` — so a SOCKS value kept for `curl` would stop every Node
 * child from starting. Without the flag such a child connects directly, as this process already
 * reported for that scheme, and `curl` still reads the value it was kept for.
 *
 * A worker thread is deliberately NOT served here — see the workflow engine, which runs
 * model-authored scripts and must not receive a proxy URL that may carry credentials.
 *
 * A PAC decides per host, so no environment value can represent it: a child receives nothing and
 * connects directly. A static system proxy publishes exactly as an environment proxy does.
 *
 * @returns names to apply to the child environment, where `undefined` means remove, or an empty
 *   object when no proxy is active.
 */
export function proxyEnvironmentForChild(): Readonly<Record<string, string | undefined>> {
  const current = active
  const inherited = inheritedProxyEnv
  if (current === undefined || current.kind === 'pac' || current.policy.source === 'none' || inherited === undefined) return {}
  const policy = current.policy
  const overlay: Record<string, string | undefined> = { NODE_USE_ENV_PROXY: '1' }
  for (const [field, names] of Object.entries(POLICY_ENV_NAMES)) {
    const resolved = policy[field as keyof typeof POLICY_ENV_NAMES]
    // Naming a scheme in either casing claims that scheme: the child then gets exactly what the
    // user wrote, in the casing they wrote it, rather than a value derived for this process.
    const named = field !== 'noProxy' && names.some(name => inherited[name] !== undefined)
    for (const name of names) overlay[name] = named ? inherited[name] : resolved
  }
  const parsedByNode = [...POLICY_ENV_NAMES.httpProxy, ...POLICY_ENV_NAMES.httpsProxy]
  if (parsedByNode.some(name => overlay[name] !== undefined && !isSupportedProxyUrl(overlay[name]))) {
    delete overlay.NODE_USE_ENV_PROXY
  }
  return overlay
}

/**
 * Build the policy for a static proxy the operating system reported.
 *
 * @param env - the launch environment, read for its bypass list.
 * @param settings - the static proxy fields macOS reported.
 * @returns the policy to install, with both bypass lists merged.
 */
function systemStaticPolicy(
  env: EnvLookup,
  settings: Extract<SystemProxySettings, { kind: 'static' }>,
): ProxyPolicy {
  return {
    ...settings.httpProxy === undefined ? {} : { httpProxy: settings.httpProxy },
    httpsProxy: settings.httpsProxy,
    noProxy: mergeBypassList(noProxyFromEnvironment(env), settings.exceptions),
    source: 'system',
  }
}

/**
 * Whether the user turned operating-system proxy discovery off.
 *
 * @param env - the launch environment snapshot.
 * @returns true when `DSH_SYSTEM_PROXY` is `off`.
 */
function systemProxyDisabled(env: EnvLookup): boolean {
  return (env.get('DSH_SYSTEM_PROXY')?.value.trim().toLowerCase() ?? '') === 'off'
}

/** One line naming why a PAC load failed, so a crash log explains the failure. */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Opt-in strictness for launchers that are useless without the proxy.
 *
 * `DSH_PROXY_PAC_REQUIRED=1` turns a PAC that cannot be loaded into a startup failure instead of a
 * lifetime of direct connections. Default off, so the behavior above stays unchanged.
 * @param env - the launcher's environment snapshot.
 * @returns whether this process must refuse to run without a working system PAC.
 */
function pacRequired(env: EnvLookup): boolean {
  return (env.get('DSH_PROXY_PAC_REQUIRED')?.value.trim() ?? '') === '1'
}

/**
 * Resolve this process's proxy policy and install it.
 *
 * Resolution order is the user's environment first, then the operating system (macOS only), then
 * direct. The system layer is consulted only when the environment names no proxy at all — including
 * a value resolution refuses, because naming a scheme is itself the user's choice.
 *
 * Resolution, reporting, and installation are one operation because no caller needs them apart: the
 * launcher does all three in sequence before the first plugin mounts, and a policy resolved but not
 * installed routes nothing.
 *
 * A value the environment supplies but this package cannot use is reported and skipped rather than
 * thrown: the variable may have been exported for another tool, and a proxy the harness cannot use
 * must not stop the agent from starting. A system configuration that cannot be read or loaded is
 * reported the same way, unless the launcher set `DSH_PROXY_PAC_REQUIRED=1`: a system PAC that still
 * fails after its retry then rejects, so a launcher that cannot work without the proxy fails at
 * startup instead of connecting directly for its lifetime.
 *
 * @param env - the launch environment, whose own layering already prefers real variables over `.env` files.
 * @param report - receives one message per rejected value or unusable system configuration.
 * @param options - optional dispatcher overrides; `allowH2` unset keeps undici's own default.
 * @returns a disposer restoring the previous dispatcher, policy, and environment.
 * @throws {Error} when `DSH_PROXY_PAC_REQUIRED=1` and the system PAC cannot be loaded after its retry.
 */
export async function installProxyFromEnvironment(
  env: EnvLookup,
  report: (message: string) => void,
  options: DispatcherOptions = {},
): Promise<() => Promise<void>> {
  const { policy, diagnostics } = resolveProxyPolicy(env)
  for (const diagnostic of diagnostics) report(diagnostic.message)
  if (!hasProxyEnvironment(env) && !systemProxyDisabled(env)) {
    const { readSystemProxySettings } = await import('./system.ts')
    const result = await readSystemProxySettings()
    if (result.kind === 'problem') report(result.message)
    if (result.kind === 'settings') {
      if (result.settings.kind === 'pac') {
        const pacUrl = result.settings.pacUrl
        try {
          return await installPacPolicy(env, pacUrl, report, options)
        } catch (error) {
          // A process that gives up here connects directly for its lifetime, so one retry absorbs a
          // PAC server that was still starting when this process resolved its policy.
          report(`could not load the system proxy auto-configuration file; retrying once (${describeError(error)})`)
          await new Promise<void>((resolve) => { setTimeout(resolve, PAC_RELOAD_DELAY_MS) })
          try {
            return await installPacPolicy(env, pacUrl, report, options)
          } catch (retryError) {
            const failure = `could not load the system proxy auto-configuration file (${describeError(retryError)})`
            // A launcher that requires the PAC is unusable without it: fail loudly so its supervisor
            // restarts the process, instead of answering every request direct for the process's life.
            if (pacRequired(env)) {
              throw new ProxyError(`${failure}; refusing to continue without the proxy`, 'PROXY_PAC_LOAD_FAILED')
            }
            report(`${failure}; connecting directly`)
            return await installGlobalProxy(DIRECT_POLICY, options)
          }
        }
      }
      return await installGlobalProxy(systemStaticPolicy(env, result.settings), options)
    }
  }
  return await installGlobalProxy(policy, options)
}

/**
 * Build a dispatcher for callers that need their own transport choices without replacing the
 * process-wide dispatcher. It routes by the environment's resolved policy and carries the same
 * matcher the global install does, so a per-call dispatcher never disagrees with the launcher.
 *
 * The caller owns the dispatcher and closes it once its last request finishes; one dispatcher
 * shared across a caller's requests keeps its connection pools.
 *
 * @param env - the launch environment the policy resolves from.
 * @param options - optional dispatcher overrides; `allowH2: false` pins the transport to HTTP/1.1.
 * @returns a dispatcher the caller closes.
 */
export async function createRouteDispatcher(
  env: EnvLookup,
  options: DispatcherOptions = {},
): Promise<Dispatcher> {
  const { policy } = resolveProxyPolicy(env)
  const dispatcher = policy.source === 'none'
    ? await (async () => {
      const { Agent } = await import('undici')
      return new Agent(h2Options(options))
    })()
    : await createPolicyDispatcher(policy, options)
  return dispatcher
}

/**
 * The environment overlay that removes every proxy name from a spawned child.
 *
 * A harness that replays a recorded session must reach its own fixture server, not the proxy a
 * developer or a CI runner exported; `undefined` is how a spawn removes a name it inherits.
 *
 * @returns one entry per proxy name, each `undefined`.
 */
export function clearedProxyEnv(): Record<string, undefined> {
  return Object.fromEntries(PROXY_ENV_NAMES.map(name => [name, undefined]))
}
