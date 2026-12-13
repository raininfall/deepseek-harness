import { once } from 'node:events'
import { createServer as createNetServer, connect as netConnect, type Server as NetServer, type Socket } from 'node:net'
import type { AddressInfo } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import { brandNumber } from '@deepseek-ai/dsh-brand'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ENDPOINT_PSK_IDENTITY,
  ENDPOINT_TLS_OPTIONS,
  EndpointChannel,
  EndpointTransportError,
  connectEndpointChannel,
  decodeEndpointSecret,
  listenEndpointServer,
  type EndpointServer,
} from '../src/transport.ts'
import { OUTPUT_STREAM_STDOUT, type EndpointFrame, type EndpointHandle } from '../src/protocol.ts'

const SECRET = 'ab'.repeat(32)
const OTHER_SECRET = 'cd'.repeat(32)
const LOCAL_HOST = '127.0.0.1'
const oneMebibyte = 1024 * 1024

const openServers: EndpointServer[] = []
const openChannels: EndpointChannel[] = []
const openNetServers: NetServer[] = []
const openSockets: Socket[] = []

afterEach(async () => {
  for (const socket of openSockets.splice(0)) socket.destroy()
  const channels = openChannels.splice(0)
  for (const channel of channels) channel.destroy()
  await Promise.all(channels.map(async (channel) => { await channel.close() }))
  await Promise.all(openServers.splice(0).map(async (server) => { await server.close() }))
  await Promise.all(openNetServers.splice(0).map(async (server) => { await closeNetServer(server) }))
})

/** A promise with its settle function exposed for event-driven tests. */
function deferred<T>(): { readonly promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((settle) => { resolve = settle })
  return { promise, resolve }
}

/** Wait for a fixed number of milliseconds, for a failure budget or a pause window. */
async function delay(ms: number): Promise<void> {
  await new Promise<void>((resolve) => { setTimeout(resolve, ms) })
}

/** Close a plain net server after ending every socket it accepted. */
async function closeNetServer(server: NetServer): Promise<void> {
  await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
}

/** A net server that accepts connections and never sends a byte. */
async function startStallServer(): Promise<number> {
  const server = createNetServer((socket: Socket) => { openSockets.push(socket) })
  openNetServers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, LOCAL_HOST, resolve) })
  return (server.address() as AddressInfo).port
}

/** A server, the channel it accepted, and a client channel connected to it. */
async function endpointPair(): Promise<{ server: EndpointServer; client: EndpointChannel; accepted: EndpointChannel }> {
  const accepted = deferred<EndpointChannel>()
  const server = await listenEndpointServer({
    secret: SECRET,
    onConnection: (channel) => { accepted.resolve(channel) },
  })
  openServers.push(server)
  const client = await connectEndpointChannel({ host: LOCAL_HOST, port: server.port, secret: SECRET, timeoutMs: 2000 })
  openChannels.push(client)
  const acceptedChannel = await accepted.promise
  openChannels.push(acceptedChannel)
  return { server, client, accepted: acceptedChannel }
}

/** Connect a raw TLS socket that presents an arbitrary PSK identity. */
async function rawPskSocket(port: number, identity: string, secret: string): Promise<ReturnType<typeof tlsConnect>> {
  const socket = tlsConnect({
    ...ENDPOINT_TLS_OPTIONS,
    host: LOCAL_HOST,
    port,
    rejectUnauthorized: true,
    checkServerIdentity: () => undefined,
    pskCallback: () => ({ psk: decodeEndpointSecret(secret), identity }),
  })
  await once(socket, 'secureConnect')
  return socket
}

describe('endpoint transport', () => {
  it('carries frames in both directions over one authenticated channel', async () => {
    const { client, accepted } = await endpointPair()
    const request = deferred<EndpointFrame>()
    accepted.onFrame((frame) => { request.resolve(frame) })
    const response = deferred<EndpointFrame>()
    client.onFrame((frame) => { response.resolve(frame) })

    await client.send({ type: 'request', payload: { op: 'spawn' } })
    expect(await request.promise).toEqual({ type: 'request', payload: { op: 'spawn' } })

    await accepted.send({ type: 'response', payload: { handle: 4 } })
    expect(await response.promise).toEqual({ type: 'response', payload: { handle: 4 } })
  })

  it('delivers a stream payload unchanged', async () => {
    const { client, accepted } = await endpointPair()
    const received = deferred<EndpointFrame>()
    client.onFrame((frame) => { received.resolve(frame) })
    const payload = Buffer.from('line one\r\n')
    await accepted.send({ type: 'stream', handle: brandNumber<EndpointHandle>(1), stream: OUTPUT_STREAM_STDOUT, eof: true, payload })
    const frame = await received.promise
    expect(frame.type).toBe('stream')
    expect(frame.type === 'stream' && frame.payload.equals(payload)).toBe(true)
  })

  it('stops delivering frames after the listener unsubscribes', async () => {
    const { client, accepted } = await endpointPair()
    const frames: EndpointFrame[] = []
    const unsubscribe = accepted.onFrame((frame) => { frames.push(frame) })
    unsubscribe()
    await client.send({ type: 'request', payload: 1 })
    await delay(50)
    expect(frames).toEqual([])
  })

  it('rejects a mismatched secret without an unauthenticated fallback', async () => {
    const server = await listenEndpointServer({ secret: SECRET, onConnection: () => {} })
    openServers.push(server)
    await expect(connectEndpointChannel({ host: LOCAL_HOST, port: server.port, secret: OTHER_SECRET, timeoutMs: 2000 }))
      .rejects.toMatchObject({ code: 'HANDSHAKE' })
  })

  it('rejects a peer that presents another identity', async () => {
    const server = await listenEndpointServer({ secret: SECRET, onConnection: () => {} })
    openServers.push(server)
    const socket = tlsConnect({
      ...ENDPOINT_TLS_OPTIONS,
      host: LOCAL_HOST,
      port: server.port,
      rejectUnauthorized: true,
      checkServerIdentity: () => undefined,
      pskCallback: () => ({ psk: decodeEndpointSecret(SECRET), identity: 'another-client' }),
    })
    await expect(once(socket, 'secureConnect')).rejects.toThrow()
    socket.destroy()
  })

  it('rejects a client that presents no pre-shared key at all', async () => {
    const server = await listenEndpointServer({ secret: SECRET, onConnection: () => {} })
    openServers.push(server)
    const socket = tlsConnect({ host: LOCAL_HOST, port: server.port, rejectUnauthorized: false })
    await expect(once(socket, 'secureConnect')).rejects.toThrow()
    socket.destroy()
  })

  it('rejects a malformed secret before any connection', async () => {
    expect(() => decodeEndpointSecret('not-a-secret')).toThrow(EndpointTransportError)
    await expect(listenEndpointServer({ secret: 'not-a-secret', onConnection: () => {} })).rejects.toMatchObject({ code: 'INVALID_SECRET' })
    await expect(connectEndpointChannel({ host: LOCAL_HOST, port: 1, secret: 'not-a-secret', timeoutMs: 1000 }))
      .rejects.toMatchObject({ code: 'INVALID_SECRET' })
  })

  it('rejects a handshake deadline that is not a positive number', async () => {
    for (const timeoutMs of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(connectEndpointChannel({ host: LOCAL_HOST, port: 1, secret: SECRET, timeoutMs }))
        .rejects.toMatchObject({ code: 'INVALID_TIMEOUT' })
    }
  })

  it('rejects an already-cancelled handshake', async () => {
    const controller = new AbortController()
    controller.abort(new Error('cancelled by caller'))
    await expect(connectEndpointChannel({
      host: LOCAL_HOST, port: 1, secret: SECRET, timeoutMs: 1000, signal: controller.signal,
    })).rejects.toThrow('cancelled by caller')
  })

  it('rejects a handshake that outlives its deadline', async () => {
    const port = await startStallServer()
    await expect(connectEndpointChannel({ host: LOCAL_HOST, port, secret: SECRET, timeoutMs: 100 }))
      .rejects.toMatchObject({ code: 'TIMEOUT' })
  })

  it('rejects a handshake the caller cancels while it is in flight', async () => {
    const port = await startStallServer()
    const controller = new AbortController()
    const pending = connectEndpointChannel({ host: LOCAL_HOST, port, secret: SECRET, timeoutMs: 5000, signal: controller.signal })
    setTimeout(() => { controller.abort(new Error('cancelled in flight')) }, 30)
    await expect(pending).rejects.toThrow()
  })

  it('rejects a handshake whose peer closes the connection', async () => {
    const server = createNetServer((socket: Socket) => { openSockets.push(socket); socket.end() })
    openNetServers.push(server)
    await new Promise<void>((resolve) => { server.listen(0, LOCAL_HOST, resolve) })
    const port = (server.address() as AddressInfo).port
    await expect(connectEndpointChannel({ host: LOCAL_HOST, port, secret: SECRET, timeoutMs: 2000 }))
      .rejects.toMatchObject({ code: 'HANDSHAKE' })
  })

  it('wraps a refused connection as a handshake failure', async () => {
    const server = await listenEndpointServer({ secret: SECRET, onConnection: () => {} })
    const port = server.port
    await server.close()
    await expect(connectEndpointChannel({ host: LOCAL_HOST, port, secret: SECRET, timeoutMs: 1000 }))
      .rejects.toMatchObject({ code: 'HANDSHAKE' })
  })

  it('reports a clean close on both sides', async () => {
    const { client, accepted } = await endpointPair()
    await client.close()
    expect(await accepted.closed).toEqual({ kind: 'closed' })
    expect(client.isSettled).toBe(true)
  })

  it('closes accepted channels with the listener', async () => {
    const { server, client } = await endpointPair()
    await server.close()
    await server.close()
    expect(await client.closed).toEqual({ kind: 'closed' })
  })

  it('closes the listener over a connection that never finishes the handshake', async () => {
    const server = await listenEndpointServer({ secret: SECRET, onConnection: () => {} })
    openServers.push(server)
    const socket = netConnect({ host: LOCAL_HOST, port: server.port })
    openSockets.push(socket)
    await once(socket, 'connect')
    // The peer opened TCP and stalled; the listener's close callback waits for every accepted
    // connection, so this only settles once the unauthenticated socket was destroyed.
    await server.close()
  })

  it('settles a channel failed by a framing violation', async () => {
    const accepted = deferred<EndpointChannel>()
    const server = await listenEndpointServer({
      secret: SECRET,
      onConnection: (channel) => { accepted.resolve(channel) },
    })
    openServers.push(server)
    const raw = await rawPskSocket(server.port, ENDPOINT_PSK_IDENTITY, SECRET)
    const channel = await accepted.promise
    openChannels.push(channel)
    const closed = channel.closed
    raw.write(Buffer.from([9, 0, 0, 0, 0]))
    const outcome = await closed
    expect(outcome.kind).toBe('failed')
    expect(outcome.kind === 'failed' && outcome.error.name).toBe('EndpointProtocolError')
    raw.destroy()
  })

  it('reports a failed channel when a listener throws', async () => {
    const { client, accepted } = await endpointPair()
    const received: EndpointFrame[] = []
    accepted.onFrame(() => { throw new Error('listener failed') })
    accepted.onFrame((frame) => { received.push(frame) })
    await client.send({ type: 'request', payload: 'one' })
    const outcome = await accepted.closed
    expect(outcome.kind).toBe('failed')
    expect(outcome.kind === 'failed' && outcome.error.message).toBe('listener failed')
    expect(received).toEqual([{ type: 'request', payload: 'one' }])
  })

  it('reports a non-error listener throw with its text', async () => {
    const { client, accepted } = await endpointPair()
    accepted.onFrame(() => { throw 'plain failure' })
    await client.send({ type: 'request', payload: 'one' })
    const outcome = await accepted.closed
    expect(outcome.kind === 'failed' && outcome.error.message).toBe('plain failure')
  })

  it('rejects a send on a settled channel', async () => {
    const { client } = await endpointPair()
    await client.close()
    await expect(client.send({ type: 'request', payload: null })).rejects.toMatchObject({ code: 'CLOSED' })
  })

  it('settles a destroyed channel with the destroy reason', async () => {
    const { accepted } = await endpointPair()
    accepted.destroy(new Error('torn down'))
    const outcome = await accepted.closed
    expect(outcome.kind === 'failed' && outcome.error.message).toBe('torn down')
  })

  it('settles a channel destroyed without a reason as closed', async () => {
    const { accepted } = await endpointPair()
    accepted.destroy()
    expect(await accepted.closed).toEqual({ kind: 'closed' })
  })

  it('fails accepted channels when the listener reports an error', async () => {
    const { server, accepted } = await endpointPair()
    server.listener.emit('error', new Error('accept failed'))
    const outcome = await accepted.closed
    expect(outcome.kind === 'failed' && outcome.error.message).toBe('accept failed')
  })

  it('closes a listener whose socket was already closed elsewhere', async () => {
    const server = await listenEndpointServer({ secret: SECRET, onConnection: () => {} })
    openServers.push(server)
    await new Promise<void>((resolve) => { server.listener.close(() => { resolve() }) })
    await server.close()
  })

  it('waits for socket backpressure before the next frame is written', async () => {
    const accepted = deferred<EndpointChannel>()
    const server = await listenEndpointServer({
      secret: SECRET,
      onConnection: (channel) => { accepted.resolve(channel) },
    })
    openServers.push(server)
    const reader = await rawPskSocket(server.port, ENDPOINT_PSK_IDENTITY, SECRET)
    const channel = await accepted.promise
    openChannels.push(channel)
    reader.pause()
    const frame: EndpointFrame = {
      type: 'stream',
      handle: brandNumber<EndpointHandle>(1),
      stream: OUTPUT_STREAM_STDOUT,
      eof: false,
      payload: Buffer.alloc(oneMebibyte, 1),
    }
    let flushed = false
    const sends = Array.from({ length: 24 }, async () => { await channel.send(frame) })
    void Promise.all(sends).then(() => { flushed = true })
    await delay(100)
    expect(flushed).toBe(false)
    reader.resume()
    await Promise.all(sends)
    expect(flushed).toBe(true)
    reader.destroy()
  })

  it('rejects a blocked write when the channel closes first', async () => {
    const accepted = deferred<EndpointChannel>()
    const server = await listenEndpointServer({
      secret: SECRET,
      onConnection: (channel) => { accepted.resolve(channel) },
    })
    openServers.push(server)
    const reader = await rawPskSocket(server.port, ENDPOINT_PSK_IDENTITY, SECRET)
    const channel = await accepted.promise
    openChannels.push(channel)
    reader.pause()
    const frame: EndpointFrame = {
      type: 'stream',
      handle: brandNumber<EndpointHandle>(1),
      stream: OUTPUT_STREAM_STDOUT,
      eof: false,
      payload: Buffer.alloc(oneMebibyte, 2),
    }
    let flushed = false
    const sends = Array.from({ length: 24 }, async () => { await channel.send(frame) })
    void Promise.all(sends).then(() => { flushed = true }, () => { flushed = true })
    await delay(100)
    expect(flushed).toBe(false)
    channel.destroy(new Error('teardown while blocked'))
    await expect(Promise.all(sends)).rejects.toMatchObject({ code: 'CLOSED' })
    reader.destroy()
  })

  it('reports a socket error as a failed channel', async () => {
    const server = await listenEndpointServer({ secret: SECRET, onConnection: () => {} })
    openServers.push(server)
    const socket = tlsConnect({
      ...ENDPOINT_TLS_OPTIONS,
      host: LOCAL_HOST,
      port: server.port,
      rejectUnauthorized: true,
      checkServerIdentity: () => undefined,
      pskCallback: () => ({ psk: decodeEndpointSecret(SECRET), identity: ENDPOINT_PSK_IDENTITY }),
    })
    await once(socket, 'secureConnect')
    const channel = new EndpointChannel(socket)
    openChannels.push(channel)
    socket.destroy(new Error('transport blew up'))
    const outcome = await channel.closed
    expect(outcome.kind === 'failed' && outcome.error.message).toBe('transport blew up')
  })
})
