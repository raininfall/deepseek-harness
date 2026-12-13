/**
 * Session-level behavior over a controllable channel: request correlation, one outstanding pull per
 * stream, the operation answers a settled session gives, and send failures. These paths belong to
 * the session, not the provider, and a fake channel reaches them without a network round trip.
 */
import { describe, expect, it } from 'vitest'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { EndpointClose, EndpointFrame, EndpointHandle } from '@deepseek-ai/dsh-windows-endpoint'
import { EndpointSession, type EndpointSessionChannel } from '../src/session.ts'

/** A wire handle the fake helper uses. */
const HANDLE = 7 as EndpointHandle

/** One controllable endpoint channel. */
class FakeChannel implements EndpointSessionChannel {
  /** Every frame the session sent, in call order. */
  readonly sent: EndpointFrame[] = []
  readonly closed: Promise<EndpointClose>
  /** When set, the next `send` rejects with this value. */
  sendFailure: unknown
  private resolveClosed!: (close: EndpointClose) => void
  private readonly listeners = new Set<(frame: EndpointFrame) => void>()

  constructor() {
    this.closed = new Promise((resolve) => { this.resolveClosed = resolve })
  }

  onFrame(listener: (frame: EndpointFrame) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  send(frame: EndpointFrame): Promise<void> {
    this.sent.push(frame)
    // A non-Error rejection is the case under test: the session must turn any write failure into a
    // failed channel instead of trusting the rejection value.
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the hostile value is the subject.
    return this.sendFailure === undefined ? Promise.resolve() : Promise.reject(this.sendFailure)
  }

  close(): Promise<void> {
    this.resolveClosed({ kind: 'closed' })
    return this.closed.then(() => undefined)
  }

  destroy(error: Error): void {
    this.resolveClosed({ kind: 'failed', error })
  }

  /** Deliver one frame to the session. */
  emit(frame: EndpointFrame): void {
    for (const listener of [...this.listeners]) listener(frame)
  }

  /** Settle the channel without recording a destroy failure. */
  end(): void {
    this.resolveClosed({ kind: 'closed' })
  }
}

/**
 * Read the request id from one recorded request payload.
 * @param payload - request body the session sent.
 * @returns the session-assigned id.
 * @throws Error when the payload is not an object with a numeric id.
 */
function idOf(payload: JsonValue): number {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload) || typeof payload.id !== 'number') {
    throw new Error('recorded request has no id')
  }
  return payload.id
}

/** The first recorded request body. */
function firstRequest(channel: FakeChannel): JsonValue {
  const frame = channel.sent[0]
  if (frame?.type !== 'request') throw new Error('session sent no request frame')
  return frame.payload
}

describe('endpoint session', () => {
  it('correlates a spawn response with its request', async () => {
    const channel = new FakeChannel()
    const session = new EndpointSession({ channel })
    const answer = session.spawn({ commandLine: 'pwsh', cwd: 'C:\\work', env: {}, stdin: null })
    const payload = firstRequest(channel)
    expect(payload).toMatchObject({ op: 'spawn', commandLine: 'pwsh', cwd: 'C:\\work' })
    channel.emit({ type: 'response', payload: { id: idOf(payload), ok: true, handle: HANDLE } })
    await expect(answer).resolves.toEqual({ kind: 'spawned', handle: HANDLE })
    expect(session.isOpen).toBe(true)
  })

  it('routes one stream frame to the pull awaiting it', async () => {
    const channel = new FakeChannel()
    const session = new EndpointSession({ channel })
    const pull = session.read(HANDLE, 1, 16)
    channel.emit({ type: 'stream', handle: HANDLE, stream: 1, eof: false, payload: Buffer.from('chunk') })
    await expect(pull).resolves.toEqual({ kind: 'chunk', payload: Buffer.from('chunk'), eof: false })
  })

  it('releases the read-stream request once its stream frame arrives', async () => {
    const channel = new FakeChannel()
    const session = new EndpointSession({ channel })
    const pull = session.read(HANDLE, 1, 16)
    const id = idOf(firstRequest(channel))
    channel.emit({ type: 'stream', handle: HANDLE, stream: 1, eof: false, payload: Buffer.from('chunk') })
    await expect(pull).resolves.toEqual({ kind: 'chunk', payload: Buffer.from('chunk'), eof: false })
    // The read-stream request is complete, so a response naming its id is no longer outstanding.
    channel.emit({ type: 'response', payload: { id, ok: true } })
    await session.closed
    const close = await channel.closed
    expect(close).toMatchObject({ kind: 'failed' })
    if (close.kind === 'failed') expect(close.error.message).toContain('not outstanding')
  })

  it('refuses a second outstanding pull of the same stream', async () => {
    const channel = new FakeChannel()
    const session = new EndpointSession({ channel })
    const first = session.read(HANDLE, 1, 16)
    const second = await session.read(HANDLE, 1, 16)
    expect(second.kind).toBe('failed')
    expect(session.isOpen).toBe(false)
    await expect(first).resolves.toMatchObject({ kind: 'failed' })
  })

  it('fails the channel when a response answers a read-stream request', async () => {
    const channel = new FakeChannel()
    const session = new EndpointSession({ channel })
    const pull = session.read(HANDLE, 1, 16)
    channel.emit({ type: 'response', payload: { id: idOf(firstRequest(channel)), ok: true } })
    await expect(pull).resolves.toMatchObject({ kind: 'failed' })
    expect(session.isOpen).toBe(false)
  })

  it('fails the channel when a response names no outstanding request', async () => {
    const channel = new FakeChannel()
    const session = new EndpointSession({ channel })
    channel.emit({ type: 'response', payload: { id: 99, ok: true } })
    await session.closed
    expect(session.isOpen).toBe(false)
  })

  it('fails the channel when a stream frame has no pull outstanding', async () => {
    const channel = new FakeChannel()
    const session = new EndpointSession({ channel })
    channel.emit({ type: 'stream', handle: HANDLE, stream: 1, eof: true, payload: Buffer.alloc(0) })
    await session.closed
    expect(session.isOpen).toBe(false)
  })

  it('fails the channel when the helper sends a request', async () => {
    const channel = new FakeChannel()
    const session = new EndpointSession({ channel })
    channel.emit({ type: 'request', payload: { id: 1, op: 'spawn', commandLine: 'x' } })
    await session.closed
    expect(session.isOpen).toBe(false)
  })

  it('ignores frames and requests after the channel settled', async () => {
    const channel = new FakeChannel()
    const session = new EndpointSession({ channel })
    channel.end()
    await session.closed
    expect(session.isOpen).toBe(false)
    channel.emit({ type: 'exit', result: { handle: HANDLE, code: 0 } })
    channel.emit({ type: 'request', payload: { id: 1, op: 'spawn', commandLine: 'x' } })
    await expect(session.spawn({ commandLine: 'pwsh', cwd: 'C:\\work', env: {}, stdin: null }))
      .resolves.toMatchObject({ kind: 'failed' })
    await expect(session.read(HANDLE, 1, 16)).resolves.toMatchObject({ kind: 'failed' })
    await expect(session.kill(HANDLE)).resolves.toMatchObject({ kind: 'failed' })
  })

  it('delivers one exit to a registered process and forgets it afterwards', async () => {
    const channel = new FakeChannel()
    const session = new EndpointSession({ channel })
    const exits: number[] = []
    const unsubscribe = session.register(HANDLE, (result) => { exits.push(result.handle) })
    channel.emit({ type: 'exit', result: { handle: HANDLE, code: 0 } })
    channel.emit({ type: 'exit', result: { handle: HANDLE, code: 1 } })
    expect(exits).toEqual([HANDLE])
    unsubscribe()
    channel.emit({ type: 'exit', result: { handle: HANDLE, code: 2 } })
    expect(exits).toEqual([HANDLE])
  })

  it('delivers an exit that arrived before the process registered a listener', async () => {
    const channel = new FakeChannel()
    const session = new EndpointSession({ channel })
    const exits: number[] = []
    channel.emit({ type: 'exit', result: { handle: HANDLE, code: 0 } })
    const unsubscribe = session.register(HANDLE, (result) => { exits.push(result.handle) })
    expect(exits).toEqual([HANDLE])
    unsubscribe()
    expect(session.isOpen).toBe(true)
  })

  it('turns a rejected write into a failed channel', async () => {
    const channel = new FakeChannel()
    const session = new EndpointSession({ channel })
    channel.sendFailure = 'socket is gone'
    const answer = session.spawn({ commandLine: 'pwsh', cwd: 'C:\\work', env: {}, stdin: null })
    await expect(answer).resolves.toMatchObject({ kind: 'failed' })
    expect(session.isOpen).toBe(false)
    const close = await channel.closed
    expect(close).toMatchObject({ kind: 'failed' })
    if (close.kind === 'failed') expect(close.error.message).toBe('socket is gone')
  })

  it('closes the channel gracefully', async () => {
    const channel = new FakeChannel()
    const session = new EndpointSession({ channel })
    await session.close()
    await expect(session.closed).resolves.toEqual({ kind: 'closed' })
    session.dispose()
  })

  it('routes an extension answer back to its caller', async () => {
    const channel = new FakeChannel()
    const session = new EndpointSession({ channel })
    const pending = session.call({ op: 'fs.test', path: 'a' })
    const payload = firstRequest(channel)
    expect(payload).toMatchObject({ op: 'fs.test', path: 'a' })
    channel.emit({ type: 'response', payload: { id: idOf(payload), ok: true, value: { answer: 7 } } })
    await expect(pending).resolves.toEqual({ ok: true, value: { answer: 7 } })
  })

  it('discards the answer to a cancelled extension request', async () => {
    const channel = new FakeChannel()
    const session = new EndpointSession({ channel })
    const controller = new AbortController()
    const pending = session.call({ op: 'fs.test' }, controller.signal)
    const payload = firstRequest(channel)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'ENDPOINT_CANCELLED' })
    channel.emit({ type: 'response', payload: { id: idOf(payload), ok: true, value: null } })
    expect(session.isOpen).toBe(true)
    const next = session.call({ op: 'fs.test' })
    const second = channel.sent.at(-1)
    if (second?.type !== 'request') throw new Error('session sent no second request')
    channel.emit({ type: 'response', payload: { id: idOf(second.payload), ok: true, value: null } })
    await expect(next).resolves.toEqual({ ok: true, value: null })
    // Reading the cancelled answer released its request id: answering it again names no request.
    channel.emit({ type: 'response', payload: { id: idOf(payload), ok: true, value: null } })
    await session.closed
    expect(session.isOpen).toBe(false)
  })

  it('rejects a caller that is already aborted without sending a request', async () => {
    const channel = new FakeChannel()
    const session = new EndpointSession({ channel })
    const controller = new AbortController()
    controller.abort()
    await expect(session.call({ op: 'fs.test' }, controller.signal)).rejects.toMatchObject({ code: 'ENDPOINT_CANCELLED' })
    expect(channel.sent).toHaveLength(0)
    expect(session.isOpen).toBe(true)
  })

  it('fails the channel on a malformed extension answer', async () => {
    const channel = new FakeChannel()
    const session = new EndpointSession({ channel })
    const pending = session.call({ op: 'fs.test' })
    channel.emit({ type: 'response', payload: { id: idOf(firstRequest(channel)), ok: true, unexpected: 1 } })
    await expect(pending).rejects.toMatchObject({ code: 'ENDPOINT_CLOSED' })
    expect(session.isOpen).toBe(false)
  })

  it('settles a spawn with the closed failure when its response is not a primitive response', async () => {
    const channel = new FakeChannel()
    const session = new EndpointSession({ channel })
    const answer = session.spawn({ commandLine: 'pwsh', cwd: 'C:\\work', env: {}, stdin: null })
    channel.emit({ type: 'response', payload: { id: idOf(firstRequest(channel)), ok: 'yes' } })
    await expect(answer).resolves.toMatchObject({ kind: 'failed', error: { code: 'ENDPOINT_CLOSED' } })
    expect(session.isOpen).toBe(false)
  })

  it('settles a kill with the closed failure when its response is not a primitive response', async () => {
    const channel = new FakeChannel()
    const session = new EndpointSession({ channel })
    const answer = session.kill(HANDLE)
    channel.emit({ type: 'response', payload: { id: idOf(firstRequest(channel)), ok: 'yes' } })
    await expect(answer).resolves.toMatchObject({ kind: 'failed', error: { code: 'ENDPOINT_CLOSED' } })
    expect(session.isOpen).toBe(false)
  })

  it('settles a pull with the closed failure when its response is not a primitive response', async () => {
    const channel = new FakeChannel()
    const session = new EndpointSession({ channel })
    const pull = session.read(HANDLE, 1, 16)
    channel.emit({ type: 'response', payload: { id: idOf(firstRequest(channel)), ok: 'yes' } })
    await expect(pull).resolves.toMatchObject({ kind: 'failed', error: { code: 'ENDPOINT_CLOSED' } })
    expect(session.isOpen).toBe(false)
  })

  it('reports a refused kill', async () => {
    const channel = new FakeChannel()
    const session = new EndpointSession({ channel })
    const answer = session.kill(HANDLE)
    channel.emit({
      type: 'response',
      payload: { id: idOf(firstRequest(channel)), ok: false, code: 'HANDLE_UNKNOWN', message: 'gone' },
    })
    await expect(answer).resolves.toMatchObject({ kind: 'refused', error: { code: 'ENDPOINT_KILL_FAILED' } })
  })

  it('rejects a call on a settled session', async () => {
    const channel = new FakeChannel()
    const session = new EndpointSession({ channel })
    channel.end()
    await session.closed
    await expect(session.call({ op: 'fs.test' })).rejects.toMatchObject({ code: 'ENDPOINT_CLOSED' })
  })

  it('fails the channel when a response carries no request id', async () => {
    const channel = new FakeChannel()
    const session = new EndpointSession({ channel })
    channel.emit({ type: 'response', payload: { ok: true } })
    await session.closed
    expect(session.isOpen).toBe(false)
  })

  it.each([
    ['a non-object payload', null],
    ['a string payload', 'no'],
    ['a non-numeric id', { id: 'one', ok: true }],
    ['a zero id', { id: 0, ok: true }],
  ])('fails the channel on %s', async (_label, payload) => {
    const channel = new FakeChannel()
    const session = new EndpointSession({ channel })
    channel.emit({ type: 'response', payload: payload as JsonValue })
    await session.closed
    expect(session.isOpen).toBe(false)
  })

  it('returns a failure envelope from an extension', async () => {
    const channel = new FakeChannel()
    const session = new EndpointSession({ channel })
    const pending = session.call({ op: 'fs.test' })
    channel.emit({
      type: 'response',
      payload: { id: idOf(firstRequest(channel)), ok: false, code: 'FS_NOT_FOUND', message: 'missing' },
    })
    await expect(pending).resolves.toEqual({ ok: false, code: 'FS_NOT_FOUND', message: 'missing' })
  })

  it.each([
    ['a non-object body', 'text'],
    ['a non-boolean ok', { id: 1, ok: 'yes' }],
    ['a non-string message', { id: 1, ok: false, message: 4 }],
    ['a non-string code', { id: 1, ok: false, code: 4, message: 'x' }],
  ])('fails the channel on %s from an extension', async (_label, payload) => {
    const channel = new FakeChannel()
    const session = new EndpointSession({ channel })
    const pending = session.call({ op: 'fs.test' })
    const id = idOf(firstRequest(channel))
    channel.emit({
      type: 'response',
      payload: typeof payload === 'object' && payload !== null && !Array.isArray(payload)
        ? { ...payload, id }
        : payload as JsonValue,
    })
    await expect(pending).rejects.toMatchObject({ code: 'ENDPOINT_CLOSED' })
    expect(session.isOpen).toBe(false)
  })
})
