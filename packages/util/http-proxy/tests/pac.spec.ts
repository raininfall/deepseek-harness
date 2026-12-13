import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadPacEvaluator, parsePacResult } from '../src/pac.ts'

const PAC_SOURCE = `function FindProxyForURL(url, host) {
  if (host === 'proxied.test') return 'PROXY 127.0.0.1:1087';
  if (host === 'direct.test') return 'DIRECT';
  if (dnsDomainIs(host, '.sub.test')) return 'HTTPS proxy.example:8443';
  return 'SOCKS5 127.0.0.1:1080; PROXY 127.0.0.1:3129';
}
`

let directory: string
let pacFile: string
let server: Server
let pacUrl: URL
let failingUrl: URL

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'dsh-pac-'))
  pacFile = join(directory, 'proxy.pac')
  await writeFile(pacFile, PAC_SOURCE)
  server = createServer((request, response) => {
    if (request.url === '/proxy.pac') {
      response.writeHead(200, { 'content-type': 'application/x-ns-proxy-autoconfig' })
      response.end(PAC_SOURCE)
      return
    }
    response.writeHead(500)
    response.end('no')
  })
  const address = await new Promise<AddressInfo>((resolve) => {
    server.listen(0, '127.0.0.1', () => { resolve(server.address() as AddressInfo) })
  })
  pacUrl = new URL(`http://127.0.0.1:${String(address.port)}/proxy.pac`)
  failingUrl = new URL(`http://127.0.0.1:${String(address.port)}/missing.pac`)
})

afterAll(async () => {
  await rm(directory, { recursive: true, force: true })
  await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
})

describe('parsePacResult', () => {
  it.each([
    ['DIRECT', { kind: 'direct' }],
    ['proxy 127.0.0.1:1087', { kind: 'proxy', proxyUrl: 'http://127.0.0.1:1087' }],
    ['HTTP proxy.example:8080', { kind: 'proxy', proxyUrl: 'http://proxy.example:8080' }],
    ['HTTPS proxy.example:8443', { kind: 'proxy', proxyUrl: 'https://proxy.example:8443' }],
    ['PROXY [::1]:8080', { kind: 'proxy', proxyUrl: 'http://[::1]:8080' }],
    ['PROXY proxy.example', { kind: 'proxy', proxyUrl: 'http://proxy.example' }],
  ])('reads %j', (value, expected) => {
    expect(parsePacResult(value)).toEqual(expected)
  })

  it('takes the first usable directive', () => {
    expect(parsePacResult('SOCKS5 127.0.0.1:1080; PROXY 127.0.0.1:3129; DIRECT'))
      .toEqual({ kind: 'proxy', proxyUrl: 'http://127.0.0.1:3129' })
    expect(parsePacResult('SOCKS5 127.0.0.1:1080; DIRECT')).toEqual({ kind: 'direct' })
  })

  it('reports a result with no usable directive', () => {
    expect(parsePacResult('SOCKS5 127.0.0.1:1080; SOCKS4 127.0.0.1:1081')).toEqual({
      kind: 'unsupported',
      directives: ['SOCKS5 127.0.0.1:1080', 'SOCKS4 127.0.0.1:1081'],
    })
  })

  it.each(['', '   ', '; ;', 'PROXY'])('reports %j as unsupported', (value) => {
    expect(parsePacResult(value)).toEqual({ kind: 'unsupported', directives: [] })
  })

  it('skips a malformed proxy directive and keeps looking', () => {
    expect(parsePacResult('PROXY ; PROXY 127.0.0.1:1087')).toEqual({
      kind: 'proxy',
      proxyUrl: 'http://127.0.0.1:1087',
    })
  })
})

describe('loadPacEvaluator', () => {
  it('evaluates a PAC loaded from a file URL', async () => {
    const evaluator = await loadPacEvaluator(pathToFileURL(pacFile))
    try {
      await expect(evaluator.decide(new URL('https://proxied.test/'))).resolves.toEqual({
        kind: 'proxy',
        proxyUrl: 'http://127.0.0.1:1087',
      })
      await expect(evaluator.decide(new URL('https://direct.test/'))).resolves.toEqual({ kind: 'direct' })
      await expect(evaluator.decide(new URL('https://a.sub.test/'))).resolves.toEqual({
        kind: 'proxy',
        proxyUrl: 'https://proxy.example:8443',
      })
    } finally {
      evaluator.close()
    }
  })

  it('evaluates a PAC loaded over HTTP', async () => {
    const evaluator = await loadPacEvaluator(pacUrl)
    try {
      await expect(evaluator.decide(new URL('https://proxied.test/'))).resolves.toEqual({
        kind: 'proxy',
        proxyUrl: 'http://127.0.0.1:1087',
      })
    } finally {
      evaluator.close()
    }
  })

  it('keeps concurrent evaluations independent', async () => {
    const evaluator = await loadPacEvaluator(pacUrl)
    try {
      await expect(Promise.all([
        evaluator.decide(new URL('https://proxied.test/')),
        evaluator.decide(new URL('https://direct.test/')),
        evaluator.decide(new URL('https://other.test/')),
      ])).resolves.toEqual([
        { kind: 'proxy', proxyUrl: 'http://127.0.0.1:1087' },
        { kind: 'direct' },
        { kind: 'proxy', proxyUrl: 'http://127.0.0.1:3129' },
      ])
    } finally {
      evaluator.close()
    }
  })

  it('rejects a PAC URL whose text cannot be fetched', async () => {
    await expect(loadPacEvaluator(failingUrl)).rejects.toThrow(/500/u)
  })

  it('rejects a file PAC that does not exist', async () => {
    await expect(loadPacEvaluator(pathToFileURL(join(directory, 'missing.pac')))).rejects.toThrow()
  })

  it('rejects a PAC that does not compile', async () => {
    const broken = join(directory, 'broken.pac')
    await writeFile(broken, 'function FindProxyForURL(url, host) { return ;')
    await expect(loadPacEvaluator(pathToFileURL(broken))).rejects.toThrow()
  })

  it('interrupts a PAC that loops forever instead of freezing the process', { timeout: 15_000 }, async () => {
    const looping = join(directory, 'looping.pac')
    await writeFile(looping, 'function FindProxyForURL(url, host) { while (true) {} }')
    const evaluator = await loadPacEvaluator(pathToFileURL(looping))
    try {
      await expect(evaluator.decide(new URL('https://proxied.test/'))).rejects.toMatchObject({
        code: 'PROXY_PAC_EVAL_FAILED',
      })
    } finally {
      evaluator.close()
    }
  })
})
