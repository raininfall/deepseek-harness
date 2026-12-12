import { spawnSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { attachEndpointHelper, type EndpointHelper } from '../src/helper.ts'
import { PRIMITIVE_KILL, PRIMITIVE_READ_STREAM, PRIMITIVE_SPAWN } from '../src/primitives.ts'
import {
  MAX_STREAM_PAYLOAD_BYTES,
  OUTPUT_STREAM_STDERR,
  OUTPUT_STREAM_STDOUT,
  type EndpointFrame,
  type StreamFrame,
} from '../src/protocol.ts'
import {
  connectEndpointChannel,
  listenEndpointServer,
  type EndpointChannel,
  type EndpointServer,
} from '../src/transport.ts'

/** Secret one test connection uses. */
const SECRET = 'ef'.repeat(32)

/** Local host both endpoints bind on. */
const HOST = '127.0.0.1'

/** Whether this host can run the live suite: Windows with PowerShell 7. */
const hasPwsh = process.platform === 'win32'
  && spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$true'], { encoding: 'utf8' }).status === 0

/** One host-side connection plus the helper serving it. */
interface LiveEndpoint {
  readonly client: PrimitiveClient
  readonly server: EndpointServer
  readonly helper: EndpointHelper
}

/** The channel response body for one request. */
interface ResponseBody {
  readonly id: number
  readonly ok: boolean
  readonly handle?: number
  readonly code?: string
  readonly message?: string
}

/** A host-side client that drives one helper and stashes the frames it is not waiting for. */
class PrimitiveClient {
  private readonly queue: EndpointFrame[] = []
  private readonly stashed: EndpointFrame[] = []
  private readonly waiters: Array<(frame: EndpointFrame) => void> = []

  /**
   * @param channel - connected host channel whose frames this client consumes.
   */
  constructor(private readonly channel: EndpointChannel) {
    channel.onFrame((frame) => {
      const waiter = this.waiters.shift()
      if (waiter === undefined) this.queue.push(frame)
      else waiter(frame)
    })
  }

  /**
   * Start one process.
   * @param id - request id.
   * @param commandLine - finished command line.
   * @param extra - optional environment and standard input.
   * @returns the helper response.
   */
  async spawn(
    id: number,
    commandLine: string,
    extra: { readonly env?: Record<string, string>; readonly stdin?: string | null } = {},
  ): Promise<ResponseBody> {
    await this.channel.send({
      type: 'request',
      payload: { id, op: PRIMITIVE_SPAWN, commandLine, ...extra },
    })
    return this.response(id)
  }

  /**
   * Pull one chunk of one output stream.
   * @param id - request id.
   * @param handle - process handle.
   * @param stream - output stream selector.
   * @param maxBytes - largest payload to ask for.
   * @returns the stream frame the helper answered with.
   */
  async read(
    id: number,
    handle: number,
    stream: typeof OUTPUT_STREAM_STDOUT | typeof OUTPUT_STREAM_STDERR,
    maxBytes: number,
  ): Promise<StreamFrame> {
    await this.channel.send({
      type: 'request',
      payload: { id, op: PRIMITIVE_READ_STREAM, handle, stream, maxBytes },
    })
    const frame = await this.await(candidate => candidate.type === 'stream'
      && candidate.handle === handle
      && candidate.stream === stream)
    if (frame.type !== 'stream') throw new Error('unreachable')
    return frame
  }

  /**
   * Terminate one process tree.
   * @param id - request id.
   * @param handle - process handle.
   * @returns the helper acknowledgement.
   */
  async kill(id: number, handle: number): Promise<ResponseBody> {
    await this.channel.send({ type: 'request', payload: { id, op: PRIMITIVE_KILL, handle } })
    return this.response(id)
  }

  /**
   * Await the exit frame of one process.
   * @param handle - process handle.
   * @returns the exit frame.
   */
  async exit(handle: number): Promise<Extract<EndpointFrame, { type: 'exit' }>> {
    const frame = await this.await(candidate => candidate.type === 'exit' && candidate.result.handle === handle)
    if (frame.type !== 'exit') throw new Error('unreachable')
    return frame
  }

  /** End the connection, as a host whose process died would. */
  destroy(): void {
    this.channel.destroy()
  }

  /**
   * Drain one stream to its end.
   * @param handle - process handle.
   * @param stream - output stream selector.
   * @returns the complete output text.
   */
  async drain(handle: number, stream: typeof OUTPUT_STREAM_STDOUT | typeof OUTPUT_STREAM_STDERR): Promise<string> {
    let text = ''
    for (let id = 1000; ; id += 1) {
      const frame = await this.read(id, handle, stream, MAX_STREAM_PAYLOAD_BYTES)
      text += frame.payload.toString('utf8')
      if (frame.eof) return text
    }
  }

  private async response(id: number): Promise<ResponseBody> {
    const frame = await this.await(candidate => candidate.type === 'response'
      && typeof candidate.payload === 'object'
      && candidate.payload !== null
      && !Array.isArray(candidate.payload)
      && candidate.payload.id === id)
    if (frame.type !== 'response') throw new Error('unreachable')
    const payload = frame.payload
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      throw new Error('a response frame carried no object body')
    }
    const { id: responseId, ok, handle, code, message } = payload
    if (typeof responseId !== 'number' || typeof ok !== 'boolean') {
      throw new Error('a response frame carried no id or outcome')
    }
    return {
      id: responseId,
      ok,
      ...typeof handle === 'number' ? { handle } : {},
      ...typeof code === 'string' ? { code } : {},
      ...typeof message === 'string' ? { message } : {},
    }
  }

  private async await(match: (frame: EndpointFrame) => boolean): Promise<EndpointFrame> {
    const stashed = this.stashed.findIndex(match)
    if (stashed !== -1) {
      const [frame] = this.stashed.splice(stashed, 1)
      if (frame !== undefined) return frame
    }
    for (;;) {
      const frame = await this.next()
      if (match(frame)) return frame
      this.stashed.push(frame)
    }
  }

  private async next(): Promise<EndpointFrame> {
    const queued = this.queue.shift()
    if (queued !== undefined) return queued
    return new Promise<EndpointFrame>((resolve) => { this.waiters.push(resolve) })
  }
}

const open: LiveEndpoint[] = []

afterEach(async () => {
  for (const endpoint of open.splice(0)) {
    endpoint.helper.dispose()
    endpoint.client.destroy()
    await endpoint.server.close()
  }
})

/**
 * Open one authenticated endpoint with a helper attached to the accepted channel.
 * @returns the connected host client and the serving helper.
 */
async function endpoint(): Promise<LiveEndpoint> {
  let helper: EndpointHelper | undefined
  const server = await listenEndpointServer({
    secret: SECRET,
    host: HOST,
    onConnection: (channel) => { helper = attachEndpointHelper({ channel }) },
  })
  const client = new PrimitiveClient(
    await connectEndpointChannel({ host: HOST, port: server.port, secret: SECRET, timeoutMs: 5000 }),
  )
  await delay(50)
  if (helper === undefined) throw new Error('the endpoint accepted no channel')
  const liveEndpoint: LiveEndpoint = { client, server, helper }
  open.push(liveEndpoint)
  return liveEndpoint
}

/**
 * Whether a process id is still running.
 * @param pid - process id to probe.
 * @returns true while the process exists.
 */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Read one process tree's two printed process ids.
 * @param client - host client driving the helper.
 * @param handle - handle of the spawned tree command.
 * @returns the direct process id and its child's.
 */
async function treePids(client: PrimitiveClient, handle: number): Promise<{ readonly direct: number; readonly grandchild: number }> {
  let text = ''
  for (let id = 1000; ; id += 1) {
    const frame = await client.read(id, handle, OUTPUT_STREAM_STDOUT, MAX_STREAM_PAYLOAD_BYTES)
    text += frame.payload.toString('utf8')
    if (text.trim().split(/\s+/).length >= 2 || frame.eof) break
  }
  const direct = Number(text.trim().split(/\s+/)[0])
  const grandchild = Number(text.trim().split(/\s+/)[1])
  if (!Number.isInteger(direct) || !Number.isInteger(grandchild)) {
    throw new Error(`the tree printed no process ids: ${JSON.stringify(text)}`)
  }
  return { direct, grandchild }
}

/**
 * Wait for a process to disappear.
 * @param pid - process id to watch.
 * @param timeoutMs - longest wait in milliseconds.
 * @returns true once the process is gone.
 */
async function waitForExit(pid: number, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isRunning(pid)) return true
    await delay(100)
  }
  return !isRunning(pid)
}

/** Error text one live test expects from a command line that cannot start. */
const MISSING_PROGRAM = 'definitely-not-a-real-program-3f19c2 -x'

describe.skipIf(!hasPwsh)('windows endpoint helper over a live channel', () => {
  it('runs a pwsh command and reports its output and exit code', async () => {
    const { client } = await endpoint()
    const response = await client.spawn(1, 'pwsh -NoLogo -NoProfile -NonInteractive -Command "Write-Output live-ok"')
    expect(response.ok).toBe(true)
    const handle = response.handle ?? 0
    expect(await client.drain(handle, OUTPUT_STREAM_STDOUT)).toContain('live-ok')
    expect(await client.exit(handle)).toMatchObject({ result: { handle, code: 0 } })
  }, 30_000)

  it('reports a non-zero exit code', async () => {
    const { client } = await endpoint()
    const response = await client.spawn(1, 'pwsh -NoLogo -NoProfile -NonInteractive -Command "exit 7"')
    expect(response.ok).toBe(true)
    expect(await client.exit(response.handle ?? 0)).toMatchObject({ result: { code: 7 } })
  }, 30_000)

  it('keeps standard error separate from standard output', async () => {
    const { client } = await endpoint()
    const response = await client.spawn(1, 'pwsh -NoLogo -NoProfile -NonInteractive -Command "Write-Output out-line; Write-Error err-line"')
    const handle = response.handle ?? 0
    expect(await client.drain(handle, OUTPUT_STREAM_STDOUT)).toContain('out-line')
    expect(await client.drain(handle, OUTPUT_STREAM_STDERR)).toContain('err-line')
    await client.exit(handle)
  }, 30_000)

  it('writes standard input once and closes it', async () => {
    const { client } = await endpoint()
    const response = await client.spawn(
      1,
      'pwsh -NoLogo -NoProfile -NonInteractive -Command "$text = [Console]::In.ReadToEnd(); Write-Output $text"',
      { stdin: Buffer.from('piped-input').toString('base64') },
    )
    const handle = response.handle ?? 0
    expect(await client.drain(handle, OUTPUT_STREAM_STDOUT)).toContain('piped-input')
    await client.exit(handle)
  }, 30_000)

  it('pulls more than one buffer in bounded chunks', async () => {
    const { client } = await endpoint()
    const total = MAX_STREAM_PAYLOAD_BYTES * 2 + 1024
    const script = `process.stdout.write('x'.repeat(${String(total)}))`
    const response = await client.spawn(1, `"${process.execPath}" -e "${script}"`)
    expect(response.ok).toBe(true)
    const handle = response.handle ?? 0
    let received = 0
    for (let id = 1000; ; id += 1) {
      const frame = await client.read(id, handle, OUTPUT_STREAM_STDOUT, MAX_STREAM_PAYLOAD_BYTES)
      expect(frame.payload.length).toBeLessThanOrEqual(MAX_STREAM_PAYLOAD_BYTES)
      received += frame.payload.length
      if (frame.eof) break
    }
    expect(received).toBe(total)
    await client.exit(handle)
  }, 30_000)

  it('terminates the whole process tree when the host kills the handle', async () => {
    const { client } = await endpoint()
    const tree = [
      'const { spawn } = require(\'node:child_process\')',
      'const grandchild = spawn(process.execPath, [\'-e\', \'setInterval(() => {}, 1000)\'], { stdio: \'ignore\' })',
      'console.log(process.pid)',
      'console.log(grandchild.pid)',
      'setInterval(() => {}, 1000)',
    ].join(';')
    const response = await client.spawn(1, `"${process.execPath}" -e "${tree}"`)
    expect(response.ok).toBe(true)
    const handle = response.handle ?? 0
    const { direct, grandchild } = await treePids(client, handle)
    expect(isRunning(direct)).toBe(true)
    expect(isRunning(grandchild)).toBe(true)
    expect((await client.kill(2, handle)).ok).toBe(true)
    await client.exit(handle)
    expect(await waitForExit(direct)).toBe(true)
    expect(await waitForExit(grandchild)).toBe(true)
  }, 30_000)

  it('terminates the tree when the channel closes, with no kill request', async () => {
    const { client } = await endpoint()
    const tree = [
      'const { spawn } = require(\'node:child_process\')',
      'const grandchild = spawn(process.execPath, [\'-e\', \'setInterval(() => {}, 1000)\'], { stdio: \'ignore\' })',
      'console.log(process.pid)',
      'console.log(grandchild.pid)',
      'setInterval(() => {}, 1000)',
    ].join(';')
    const response = await client.spawn(1, `"${process.execPath}" -e "${tree}"`)
    const handle = response.handle ?? 0
    const { direct, grandchild } = await treePids(client, handle)
    expect(isRunning(direct)).toBe(true)
    client.destroy()
    expect(await waitForExit(direct)).toBe(true)
    expect(await waitForExit(grandchild)).toBe(true)
  }, 30_000)

  it('reports a command line that cannot start', async () => {
    const { client } = await endpoint()
    const response = await client.spawn(1, MISSING_PROGRAM)
    expect(response).toMatchObject({ ok: false, code: 'SPAWN_FAILED' })
  }, 30_000)
})
