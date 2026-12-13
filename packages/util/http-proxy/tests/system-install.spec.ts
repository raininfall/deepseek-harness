import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { fetch as undiciFetch, getGlobalDispatcher } from 'undici'
import {
  installProxyFromEnvironment,
  proxyEnvironmentForChild,
  proxyRouteFor,
} from '../src/index.ts'
import { loadPacEvaluator } from '../src/pac.ts'
import { readSystemProxySettings } from '../src/system.ts'
import type { EnvLookup } from '../src/policy.ts'
import type { PacDecision, PacEvaluator } from '../src/pac.ts'

vi.mock('../src/system.ts', () => ({ readSystemProxySettings: vi.fn() }))
vi.mock('../src/pac.ts', () => ({ loadPacEvaluator: vi.fn() }))

const system = vi.mocked(readSystemProxySettings)
const loadPac = vi.mocked(loadPacEvaluator)

/** Absolute-form targets the fake proxy received; a populated entry proves a request was tunnelled. */
let proxied: string[] = []
let proxy: Server
let origin: Server
let proxyUrl: string
let originUrl: string

/**
 * The target for a PAC-proxied hop. It never resolves, so only a proxy answer can reach it — which
 * is also what proves the PAC decision, rather than the remote host's availability, chose the route.
 */
const proxyTarget = 'http://proxied.test/probe'

const pacUrl = new URL('http://127.0.0.1:1088/proxy.pac')

function listen(server: Server): Promise<AddressInfo> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => { resolve(server.address() as AddressInfo) })
  })
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => { server.close(() => { resolve() }) })
}

beforeAll(async () => {
  proxy = createServer((request, response) => {
    proxied.push(`${request.method} ${request.url}`)
    response.writeHead(200, { 'content-type': 'text/plain' })
    response.end('VIA-PROXY')
  })
  proxy.on('connect', (request, socket) => {
    proxied.push(`CONNECT ${request.url ?? ''}`)
    socket.end()
  })
  origin = createServer((_request, response) => { response.end('DIRECT') })
  const [proxyAddress, originAddress] = await Promise.all([listen(proxy), listen(origin)])
  proxyUrl = `http://127.0.0.1:${String(proxyAddress.port)}`
  originUrl = `http://127.0.0.1:${String(originAddress.port)}/probe`
})

afterAll(async () => {
  await Promise.all([close(proxy), close(origin)])
})

beforeEach(() => {
  proxied = []
  system.mockReset()
  loadPac.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

/** A launch environment with no proxy names, so resolution reaches the system layer. */
function env(values: Record<string, string> = {}): EnvLookup {
  return { get: name => (name in values ? { value: values[name] as string } : undefined) }
}

/** Install from one launch environment and collect every reported diagnostic. */
async function install(values: Record<string, string> = {}): Promise<{
  dispose: () => Promise<void>
  reported: string[]
}> {
  const reported: string[] = []
  const dispose = await installProxyFromEnvironment(env(values), (message) => { reported.push(message) })
  return { dispose, reported }
}

/** A PAC evaluator whose decision depends only on the host the test names. */
function pacEvaluator(
  decision: (url: URL) => PacDecision = url => url.hostname === 'proxied.test'
    ? { kind: 'proxy', proxyUrl }
    : { kind: 'direct' },
): PacEvaluator & { decide: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> } {
  return {
    decide: vi.fn(async (url: URL) => decision(url)),
    close: vi.fn(),
  } as PacEvaluator & { decide: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }
}

describe('a PAC configured by the operating system', () => {
  it('routes through the proxy the PAC names and keeps loopback direct', async () => {
    const evaluator = pacEvaluator()
    system.mockResolvedValue({ kind: 'settings', settings: { kind: 'pac', pacUrl } })
    loadPac.mockResolvedValue(evaluator)
    const { dispose } = await install()
    try {
      expect(loadPac).toHaveBeenCalledWith(pacUrl)
      await expect((await fetch(proxyTarget)).text()).resolves.toBe('VIA-PROXY')
      // A second request reuses the proxy agent the first one created.
      await expect((await fetch(proxyTarget)).text()).resolves.toBe('VIA-PROXY')
      await expect((await fetch(originUrl)).text()).resolves.toBe('DIRECT')
      expect(proxied).toEqual([`GET ${proxyTarget}`, `GET ${proxyTarget}`])
      const route = await proxyRouteFor(new URL(proxyTarget))
      expect(route).toMatchObject({ proxied: true, proxy: proxyUrl })
      if (!route.proxied) throw new Error('unreachable: asserted proxied above')
      // The route carries the agent for the endpoint the PAC chose, so a caller that skipped pinning
      // cannot have a second PAC evaluation discover a different route.
      expect(route.dispatcher).not.toBe(getGlobalDispatcher())
      // A route's transport is an undici dispatcher; `web-fetch-http` sends through undici's fetch.
      await expect((await undiciFetch(proxyTarget, { dispatcher: route.dispatcher })).text()).resolves.toBe('VIA-PROXY')
      expect(await proxyRouteFor(new URL('http://direct.test/'))).toEqual({ proxied: false })
      expect(await proxyRouteFor(new URL(originUrl))).toEqual({ proxied: false })
      // Loopback never reaches the PAC; a PAC server of its own cannot be routed through a proxy.
      expect(evaluator.decide.mock.calls.every(([url]) => (url as URL).hostname !== '127.0.0.1')).toBe(true)
    } finally {
      await dispose()
    }
  })

  it('waits for every in-flight evaluation before releasing the PAC runtime', async () => {
    let releaseFirst!: (decision: PacDecision) => void
    let releaseSecond!: (decision: PacDecision) => void
    const first = new Promise<PacDecision>((resolve) => { releaseFirst = resolve })
    const second = new Promise<PacDecision>((resolve) => { releaseSecond = resolve })
    const evaluator = pacEvaluator()
    evaluator.decide.mockReturnValueOnce(first).mockReturnValueOnce(second)
    system.mockResolvedValue({ kind: 'settings', settings: { kind: 'pac', pacUrl } })
    loadPac.mockResolvedValue(evaluator)
    const { dispose } = await install()
    const firstRoute = proxyRouteFor(new URL(proxyTarget))
    const secondRoute = proxyRouteFor(new URL('http://second.test/'))
    let disposed = false
    const disposal = dispose().then(() => { disposed = true })
    await Promise.resolve()
    expect(disposed).toBe(false)
    expect(evaluator.close).not.toHaveBeenCalled()
    releaseFirst({ kind: 'direct' })
    await expect(firstRoute).resolves.toEqual({ proxied: false })
    await Promise.resolve()
    // One evaluation is still outstanding, so the runtime must not be released yet.
    expect(disposed).toBe(false)
    releaseSecond({ kind: 'direct' })
    await expect(secondRoute).resolves.toEqual({ proxied: false })
    await disposal
    expect(evaluator.close).toHaveBeenCalledOnce()
  })

  it('honors the bypass list before asking the PAC', async () => {
    const evaluator = pacEvaluator()
    system.mockResolvedValue({ kind: 'settings', settings: { kind: 'pac', pacUrl } })
    loadPac.mockResolvedValue(evaluator)
    const { dispose } = await install({ NO_PROXY: 'bypass.test' })
    try {
      expect(await proxyRouteFor(new URL('http://bypass.test/'))).toEqual({ proxied: false })
      expect(evaluator.decide).not.toHaveBeenCalled()
    } finally {
      await dispose()
    }
  })

  it('gives spawned processes no proxy environment, because the PAC decision varies by host', async () => {
    system.mockResolvedValue({ kind: 'settings', settings: { kind: 'pac', pacUrl } })
    loadPac.mockResolvedValue(pacEvaluator())
    const { dispose } = await install()
    try {
      expect(proxyEnvironmentForChild()).toEqual({})
    } finally {
      await dispose()
    }
  })

  it('restores the previous dispatcher and releases the evaluator on disposal', async () => {
    const before = getGlobalDispatcher()
    const evaluator = pacEvaluator()
    system.mockResolvedValue({ kind: 'settings', settings: { kind: 'pac', pacUrl } })
    loadPac.mockResolvedValue(evaluator)
    const { dispose } = await install()
    expect(getGlobalDispatcher()).not.toBe(before)
    await dispose()
    expect(getGlobalDispatcher()).toBe(before)
    expect(evaluator.close).toHaveBeenCalledOnce()
    expect(await proxyRouteFor(new URL(proxyTarget))).toEqual({ proxied: false })
  })

  it('reports an unusable directive once and connects directly', async () => {
    const evaluator = pacEvaluator(() => ({ kind: 'unsupported', directives: ['SOCKS5 127.0.0.1:1080'] }))
    system.mockResolvedValue({ kind: 'settings', settings: { kind: 'pac', pacUrl } })
    loadPac.mockResolvedValue(evaluator)
    const { dispose, reported } = await install()
    try {
      expect(await proxyRouteFor(new URL(proxyTarget))).toEqual({ proxied: false })
      await expect(fetch(proxyTarget, { signal: AbortSignal.timeout(1500) })).rejects.toThrow()
      expect(reported).toHaveLength(1)
      expect(reported[0]).toMatch(/no usable/u)
      // The same broken decision is not reported again for every later request.
      expect(await proxyRouteFor(new URL(proxyTarget))).toEqual({ proxied: false })
      expect(reported).toHaveLength(1)
    } finally {
      await dispose()
    }
  })

  it('reports an evaluation failure once and connects directly', async () => {
    const evaluator = pacEvaluator()
    evaluator.decide.mockRejectedValue(new Error('PAC evaluation failed'))
    system.mockResolvedValue({ kind: 'settings', settings: { kind: 'pac', pacUrl } })
    loadPac.mockResolvedValue(evaluator)
    const { dispose, reported } = await install()
    try {
      expect(await proxyRouteFor(new URL(proxyTarget))).toEqual({ proxied: false })
      expect(reported).toEqual([expect.stringMatching(/auto-configuration/u)])
      // The dispatcher reports through the same once-only channel when it is the first to ask.
      await expect(fetch(proxyTarget, { signal: AbortSignal.timeout(1500) })).rejects.toThrow()
      expect(await proxyRouteFor(new URL(proxyTarget))).toEqual({ proxied: false })
      expect(reported).toHaveLength(1)
    } finally {
      await dispose()
    }
  })

  it('delegates a dispatch without a usable origin instead of asking the PAC', async () => {
    const evaluator = pacEvaluator()
    system.mockResolvedValue({ kind: 'settings', settings: { kind: 'pac', pacUrl } })
    loadPac.mockResolvedValue(evaluator)
    const { dispose } = await install()
    try {
      const dispatcher = getGlobalDispatcher()
      const handler = {
        onRequestStart() {},
        onResponseStart() {},
        onResponseData() {},
        onResponseEnd() {},
        onError() {},
      }
      // undici's own request path rejects both shapes; the interceptor must not evaluate a PAC for
      // a URL it cannot build, and must hand the dispatch to the direct agent unchanged.
      expect(() => dispatcher.dispatch({ path: '/', method: 'GET' }, handler)).toThrow()
      expect(() => dispatcher.dispatch({
        origin: 'not a url', path: '/', method: 'GET',
      }, handler)).toThrow()
      expect(evaluator.decide).not.toHaveBeenCalled()
    } finally {
      await dispose()
    }
  })

  it('retries a system PAC that fails to load once before installing it', async () => {
    const evaluator = pacEvaluator()
    system.mockResolvedValue({ kind: 'settings', settings: { kind: 'pac', pacUrl } })
    loadPac.mockRejectedValueOnce(new Error('PAC request failed with status 500')).mockResolvedValue(evaluator)
    const { dispose, reported } = await install()
    try {
      expect(loadPac).toHaveBeenCalledTimes(2)
      expect(reported).toEqual([expect.stringMatching(/retrying/u)])
      await expect((await fetch(proxyTarget)).text()).resolves.toBe('VIA-PROXY')
    } finally {
      await dispose()
    }
  })

  it('reports a PAC that cannot be loaded and connects directly', async () => {
    system.mockResolvedValue({ kind: 'settings', settings: { kind: 'pac', pacUrl } })
    loadPac.mockRejectedValue(new Error('request failed'))
    const { dispose, reported } = await install()
    try {
      expect(reported).toEqual([
        expect.stringMatching(/retrying once/u),
        expect.stringMatching(/connecting directly/u),
      ])
      expect(await proxyRouteFor(new URL(proxyTarget))).toEqual({ proxied: false })
    } finally {
      await dispose()
    }
  })

  it('names the load failure in both diagnostics', async () => {
    system.mockResolvedValue({ kind: 'settings', settings: { kind: 'pac', pacUrl } })
    loadPac.mockRejectedValue(new Error('PAC request failed with status 500'))
    const { dispose, reported } = await install()
    try {
      expect(reported).toEqual([
        expect.stringMatching(/retrying once \(PAC request failed with status 500\)/u),
        expect.stringMatching(/auto-configuration file \(PAC request failed with status 500\); connecting directly/u),
      ])
    } finally {
      await dispose()
    }
  })

  it('names a non-Error rejection in both diagnostics', async () => {
    system.mockResolvedValue({ kind: 'settings', settings: { kind: 'pac', pacUrl } })
    loadPac.mockRejectedValue('PAC server on strike')
    const { dispose, reported } = await install()
    try {
      expect(reported).toEqual([
        expect.stringMatching(/retrying once \(PAC server on strike\)/u),
        expect.stringMatching(/\(PAC server on strike\); connecting directly/u),
      ])
    } finally {
      await dispose()
    }
  })

  it('refuses to start when the launcher requires the PAC and it cannot load', async () => {
    system.mockResolvedValue({ kind: 'settings', settings: { kind: 'pac', pacUrl } })
    loadPac.mockRejectedValue(new Error('ECONNREFUSED 127.0.0.1:1088'))
    const reported: string[] = []
    await expect(installProxyFromEnvironment(
      env({ DSH_PROXY_PAC_REQUIRED: '1' }),
      (message) => { reported.push(message) },
    )).rejects.toMatchObject({
      code: 'PROXY_PAC_LOAD_FAILED',
      message: expect.stringContaining('refusing to continue without the proxy'),
    })
    // The failure still names the cause, so a supervisor log explains why it keeps restarting.
    expect(reported).toEqual([expect.stringMatching(/ECONNREFUSED 127\.0\.0\.1:1088/u)])
  })

  it('rejects the route when the launcher requires the PAC and evaluation fails', async () => {
    const evaluator = pacEvaluator()
    evaluator.decide.mockRejectedValue(new Error('PAC evaluation failed'))
    system.mockResolvedValue({ kind: 'settings', settings: { kind: 'pac', pacUrl } })
    loadPac.mockResolvedValue(evaluator)
    const { dispose } = await install({ DSH_PROXY_PAC_REQUIRED: '1' })
    try {
      await expect(proxyRouteFor(new URL(proxyTarget))).rejects.toMatchObject({
        code: 'PROXY_PAC_EVAL_FAILED',
      })
    } finally {
      await dispose()
    }
  })

  it('rejects the route when the launcher requires the PAC and no directive is usable', async () => {
    const evaluator = pacEvaluator(() => ({ kind: 'unsupported', directives: ['SOCKS5 127.0.0.1:1080'] }))
    system.mockResolvedValue({ kind: 'settings', settings: { kind: 'pac', pacUrl } })
    loadPac.mockResolvedValue(evaluator)
    const { dispose } = await install({ DSH_PROXY_PAC_REQUIRED: '1' })
    try {
      await expect(proxyRouteFor(new URL(proxyTarget))).rejects.toMatchObject({
        code: 'PROXY_PAC_UNSUPPORTED',
      })
    } finally {
      await dispose()
    }
  })
})

describe('static proxies configured by the operating system', () => {
  it('routes through them, merges their exceptions, and publishes them to children', async () => {
    system.mockResolvedValue({
      kind: 'settings',
      settings: { kind: 'static', httpProxy: proxyUrl, httpsProxy: proxyUrl, exceptions: 'bypass.test' },
    })
    const { dispose } = await install({ NO_PROXY: 'environment.test' })
    try {
      await expect((await fetch(proxyTarget)).text()).resolves.toBe('VIA-PROXY')
      await expect((await fetch(originUrl)).text()).resolves.toBe('DIRECT')
      expect(proxied).toEqual([`GET ${proxyTarget}`])
      expect(await proxyRouteFor(new URL(proxyTarget))).toMatchObject({ proxied: true, proxy: proxyUrl })
      expect(await proxyRouteFor(new URL('http://bypass.test/'))).toEqual({ proxied: false })
      expect(await proxyRouteFor(new URL('http://environment.test/'))).toEqual({ proxied: false })
      expect(proxyEnvironmentForChild()).toMatchObject({ HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl })
      expect(proxyEnvironmentForChild().NO_PROXY).toContain('bypass.test')
      expect(proxyEnvironmentForChild().NO_PROXY).toContain('environment.test')
    } finally {
      await dispose()
    }
  })

  it('proxies only HTTPS when the system enables only the secure proxy', async () => {
    system.mockResolvedValue({
      kind: 'settings',
      settings: { kind: 'static', httpsProxy: proxyUrl, exceptions: '' },
    })
    const { dispose } = await install()
    try {
      expect(await proxyRouteFor(new URL('https://proxied.test/'))).toMatchObject({ proxied: true, proxy: proxyUrl })
      expect(await proxyRouteFor(new URL('http://proxied.test/'))).toEqual({ proxied: false })
      expect(proxyEnvironmentForChild().HTTP_PROXY).toBeUndefined()
      expect(proxyEnvironmentForChild().HTTPS_PROXY).toBe(proxyUrl)
    } finally {
      await dispose()
    }
  })

  it('connects directly when the system reports no proxy at all', async () => {
    system.mockResolvedValue({ kind: 'none' })
    const { dispose, reported } = await install()
    try {
      expect(reported).toEqual([])
      expect(await proxyRouteFor(new URL(proxyTarget))).toEqual({ proxied: false })
    } finally {
      await dispose()
    }
  })

  it('reports a broken system configuration and connects directly', async () => {
    system.mockResolvedValue({ kind: 'problem', message: 'the system proxy is unusable' })
    const { dispose, reported } = await install()
    try {
      expect(reported).toEqual(['the system proxy is unusable'])
      expect(await proxyRouteFor(new URL(proxyTarget))).toEqual({ proxied: false })
    } finally {
      await dispose()
    }
  })
})

describe('resolution precedence', () => {
  it('never reads the system settings when the user exported a proxy', async () => {
    system.mockResolvedValue({ kind: 'settings', settings: { kind: 'pac', pacUrl } })
    const { dispose } = await install({ HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl })
    try {
      expect(system).not.toHaveBeenCalled()
      await expect((await fetch(proxyTarget)).text()).resolves.toBe('VIA-PROXY')
    } finally {
      await dispose()
    }
  })

  it('never reads the system settings when DSH_SYSTEM_PROXY is off', async () => {
    system.mockResolvedValue({ kind: 'settings', settings: { kind: 'pac', pacUrl } })
    const { dispose } = await install({ DSH_SYSTEM_PROXY: 'off' })
    try {
      expect(system).not.toHaveBeenCalled()
      expect(await proxyRouteFor(new URL(proxyTarget))).toEqual({ proxied: false })
    } finally {
      await dispose()
    }
  })
})
