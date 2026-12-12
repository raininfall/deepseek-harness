/**
 * Shared connection behavior over the real PSK channel: one authenticated channel serves every
 * caller, an ended channel is replaced for later work, and disposal closes the channel and refuses
 * new ones. Configuration ranges the schema cannot express are checked when the plugin loads.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  listenEndpointServer,
  type EndpointChannel,
  type EndpointServer,
} from '@deepseek-ai/dsh-windows-endpoint'
import { EndpointConnection } from '../src/index.ts'
import { assertServiceableConfig, MAX_TCP_PORT } from '../src/config.ts'

/** Secret every test connection uses. */
const TEST_SECRET = 'cd'.repeat(32)

/** One listening endpoint and the channels it accepted. */
interface Harness {
  readonly ctx: Context
  readonly endpoint: EndpointConnection
  readonly server: EndpointServer
  readonly channels: EndpointChannel[]
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  const owned = cleanups.splice(0)
  for (const cleanup of owned.reverse()) await cleanup()
})

/**
 * Start one listener and one loaded service.
 * @param config - service configuration overrides.
 * @returns the harness.
 */
async function harness(config: Partial<ConstructorParameters<typeof EndpointConnection>[1]> = {}): Promise<Harness> {
  const channels: EndpointChannel[] = []
  const server = await listenEndpointServer({
    secret: TEST_SECRET,
    onConnection: (channel) => { channels.push(channel) },
  })
  const ctx = new Context()
  cleanups.push(async () => { await ctx.fiber.dispose() })
  cleanups.push(async () => { await server.close() })
  await ctx.plugin(EndpointConnection, {
    host: '127.0.0.1',
    port: server.port,
    secret: TEST_SECRET,
    ...config,
  })
  return { ctx, endpoint: ctx.endpoint, server, channels }
}

describe('endpoint connection', () => {
  it('shares one authenticated channel between concurrent callers', async () => {
    const { endpoint, channels } = await harness()
    const [first, second] = await Promise.all([endpoint.connect(), endpoint.connect()])
    expect(first).toBe(second)
    expect(channels).toHaveLength(1)
    const third = await endpoint.connect()
    expect(third).toBe(first)
    expect(channels).toHaveLength(1)
  })

  it('replaces a channel that ended with a new one for later work', async () => {
    const { endpoint, channels } = await harness()
    const first = await endpoint.connect()
    channels[0]?.destroy(new Error('test channel loss'))
    await first.closed
    expect(first.isOpen).toBe(false)
    const second = await endpoint.connect()
    expect(second).not.toBe(first)
    expect(second.isOpen).toBe(true)
    expect(channels).toHaveLength(2)
  })

  it('closes the shared channel when the context disposes', async () => {
    const { ctx, endpoint, channels } = await harness()
    const session = await endpoint.connect()
    await ctx.fiber.dispose()
    await expect(session.closed).resolves.toEqual({ kind: 'closed' })
    expect(channels[0]?.isSettled).toBe(true)
    await expect(endpoint.connect()).rejects.toMatchObject({ code: 'ENDPOINT_CLOSED' })
  })

  it('refuses a connection that completes after disposal', async () => {
    const { ctx, endpoint } = await harness()
    const pending = endpoint.connect()
    await ctx.fiber.dispose()
    await expect(pending).rejects.toMatchObject({ code: 'ENDPOINT_CLOSED' })
    await expect(endpoint.connect()).rejects.toMatchObject({ code: 'ENDPOINT_CLOSED' })
  })

  it('reloads configuration that cannot run', async () => {
    const channels: EndpointChannel[] = []
    const server = await listenEndpointServer({
      secret: TEST_SECRET,
      onConnection: (channel) => { channels.push(channel) },
    })
    cleanups.push(async () => { await server.close() })
    const cases = [
      { port: 0, secret: TEST_SECRET },
      { port: 70_000, secret: TEST_SECRET },
      { port: 1.5, secret: TEST_SECRET },
      { port: server.port, secret: TEST_SECRET, host: '' },
      { port: server.port, secret: TEST_SECRET, connectTimeoutMs: 0 },
      { port: server.port, secret: TEST_SECRET, connectTimeoutMs: 2_147_483_648 },
      { port: server.port, secret: 'not hexadecimal' },
    ]
    for (const config of cases) {
      const ctx = new Context()
      cleanups.push(async () => { await ctx.fiber.dispose() })
      await expect(ctx.plugin(EndpointConnection, config)).rejects.toThrow()
    }
    expect(channels).toHaveLength(0)
  })

  it('surfaces a handshake failure without adopting a channel', async () => {
    const channels: EndpointChannel[] = []
    const server = await listenEndpointServer({
      secret: TEST_SECRET,
      onConnection: (channel) => { channels.push(channel) },
    })
    cleanups.push(async () => { await server.close() })
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await ctx.plugin(EndpointConnection, {
      host: '127.0.0.1',
      port: server.port,
      secret: 'ef'.repeat(32),
    })
    await expect(ctx.endpoint.connect()).rejects.toMatchObject({ code: 'HANDSHAKE' })
    expect(channels).toHaveLength(0)
  })
})

describe('endpoint configuration ranges', () => {
  const valid = { host: '127.0.0.1', port: 1, connectTimeoutMs: 1_000 }

  it('accepts a serviceable configuration', () => {
    expect(() => { assertServiceableConfig(valid) }).not.toThrow()
  })

  it('rejects an empty host', () => {
    expect(() => { assertServiceableConfig({ ...valid, host: '' }) }).toThrow('host must not be empty')
  })

  it.each([
    ['a zero port', 0],
    ['a port above the TCP range', MAX_TCP_PORT + 1],
    ['a fractional port', 1.5],
    ['a non-numeric port', Number.NaN],
  ])('rejects %s', (_label, port) => {
    expect(() => { assertServiceableConfig({ ...valid, port }) }).toThrow('port must be an integer')
  })

  it.each([
    ['zero', 0],
    ['a negative value', -1],
    ['a non-finite value', Number.POSITIVE_INFINITY],
  ])('rejects %s as the handshake deadline', (_label, connectTimeoutMs) => {
    expect(() => { assertServiceableConfig({ ...valid, connectTimeoutMs }) }).toThrow('must be a positive finite number')
  })

  it('rejects a deadline beyond one Node timer', () => {
    expect(() => { assertServiceableConfig({ ...valid, connectTimeoutMs: 2_147_483_648 }) })
      .toThrow('must be no greater than')
  })
})
