import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { brandNumber } from '@deepseek-ai/dsh-brand'
import { DSH_ENV_PREFIX, SENSITIVE_ENV_PATTERN } from '@deepseek-ai/dsh-subprocess'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { describe, expect, it } from 'vitest'
import {
  attachEndpointHelper,
  endpointChildEnvironment,
  type EndpointHelper,
  type EndpointHelperChannel,
  type EndpointPrimitiveExtension,
  type SpawnChild,
} from '../src/helper.ts'
import { requestIdOf } from '../src/primitives.ts'
import {
  MAX_STREAM_PAYLOAD_BYTES,
  OUTPUT_STREAM_STDERR,
  OUTPUT_STREAM_STDOUT,
  type EndpointFrame,
  type EndpointHandle,
} from '../src/protocol.ts'
import type { EndpointClose } from '../src/transport.ts'
import type { EndpointJobHost, JobHandle } from '../src/win32-job.ts'

const handle = (value: number): EndpointHandle => brandNumber<EndpointHandle>(value)

/** Brand one stand-in Job handle. */
const jobHandle = (value: number): JobHandle => BigInt(value) as JobHandle

/** The process environment, narrowed to the string values a spawn request carries. */
function stringEnvironment(extra: Record<string, string> = {}): Record<string, string> {
  const entries: Array<[string, string]> = []
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) entries.push([key, value])
  }
  return { ...Object.fromEntries(entries), ...extra }
}

/** Resolve after the helper's microtasks and pending stream callbacks ran. */
async function settle(): Promise<void> {
  await new Promise<void>((resolve) => { setImmediate(resolve) })
}

/** One frame the helper sent plus ordered awaits for the frames it will send. */
class RecordingChannel implements EndpointHelperChannel {
  readonly frames: EndpointFrame[] = []
  readonly closed: Promise<EndpointClose>
  failNextSend = false
  private readonly listeners = new Set<(frame: EndpointFrame) => void>()
  private readonly waiters: Array<() => void> = []
  private settleClose: (close: EndpointClose) => void = () => {}
  private cursor = 0

  constructor() {
    this.closed = new Promise<EndpointClose>((resolve) => { this.settleClose = resolve })
  }

  onFrame(listener: (frame: EndpointFrame) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  send(frame: EndpointFrame): Promise<void> {
    if (this.failNextSend) {
      this.failNextSend = false
      return Promise.reject(new Error('channel is closed'))
    }
    this.frames.push(frame)
    for (const wake of this.waiters.splice(0, this.waiters.length)) wake()
    return Promise.resolve()
  }

  /** Deliver one request payload to the helper. */
  request(payload: JsonValue): void {
    this.deliver({ type: 'request', payload })
  }

  /** Deliver one frame to the helper, including frames a helper normally ignores. */
  deliver(frame: EndpointFrame): void {
    for (const listener of [...this.listeners]) listener(frame)
  }

  /** Close the channel, which disposes the helper. */
  end(): void {
    this.settleClose({ kind: 'closed' })
  }

  /** Await the next frame the helper sent, in wire order. */
  async take(): Promise<EndpointFrame> {
    while (this.frames.length <= this.cursor) {
      await new Promise<void>((resolve) => { this.waiters.push(resolve) })
    }
    const frame = this.frames[this.cursor]
    this.cursor += 1
    if (frame === undefined) throw new Error('frame cursor escaped the recorded frames')
    return frame
  }
}

/** A Job host that records every lifecycle call. */
class RecordingJobs implements EndpointJobHost {
  readonly created: JobHandle[] = []
  readonly assigned: Array<{ readonly job: JobHandle; readonly pid: number }> = []
  readonly terminated: JobHandle[] = []
  readonly closed: JobHandle[] = []
  assignFailure: unknown
  terminateFailure: unknown
  closeFailure: unknown

  create(): JobHandle {
    const job = jobHandle(this.created.length + 1)
    this.created.push(job)
    return job
  }

  assign(job: JobHandle, pid: number): void {
    this.assigned.push({ job, pid })
    if (this.assignFailure !== undefined) throw this.assignFailure
  }

  terminate(job: JobHandle): void {
    this.terminated.push(job)
    if (this.terminateFailure !== undefined) throw this.terminateFailure
  }

  close(job: JobHandle): void {
    this.closed.push(job)
    if (this.closeFailure !== undefined) throw this.closeFailure
  }
}

/** A stand-in child process whose streams and lifecycle events the test drives. */
interface FakeChild {
  readonly child: ChildProcess
  readonly stdout: PassThrough | null
  readonly stderr: PassThrough | null
  readonly stdin: PassThrough | null
  readonly killed: { value: boolean }
}

/**
 * Build one fake child process.
 * @param options - overrides for the process id and standard streams.
 * @returns the child and the streams the test writes.
 */
function fakeChild(options: {
  readonly pid?: number | undefined
  readonly stdout?: PassThrough | null
  readonly stderr?: PassThrough | null
  readonly stdin?: PassThrough | null
} = {}): FakeChild {
  const killed = { value: false }
  const stdout = options.stdout === undefined ? new PassThrough() : options.stdout
  const stderr = options.stderr === undefined ? new PassThrough() : options.stderr
  const stdin = options.stdin === undefined ? new PassThrough() : options.stdin
  const child = Object.assign(new EventEmitter(), {
    pid: 'pid' in options ? options.pid : 4242,
    stdout,
    stderr,
    stdin,
    kill: (): boolean => {
      killed.value = true
      return true
    },
  }) as ChildProcess
  return { child, stdout, stderr, stdin, killed }
}

/** One helper wired to a recording channel, fake child factory, and recording Job host. */
interface Harness {
  readonly channel: RecordingChannel
  readonly jobs: RecordingJobs
  readonly helper: EndpointHelper
  readonly spawns: Array<{ readonly program: string; readonly args: readonly string[]; readonly options: SpawnOptions }>
}

/**
 * Build one helper harness.
 * @param options - child factory, Job host, start handle, environment base, and child overrides.
 * @returns the helper and everything the test observes.
 */
function harness(options: {
  readonly child?: FakeChild
  readonly spawn?: SpawnChild
  readonly startHandle?: number
  readonly env?: Readonly<NodeJS.ProcessEnv>
  readonly jobs?: RecordingJobs
} = {}): Harness {
  const channel = new RecordingChannel()
  const jobs = options.jobs ?? new RecordingJobs()
  const spawns: Harness['spawns'] = []
  const spawn: SpawnChild = options.spawn ?? ((program, args, spawnOptions) => {
    spawns.push({ program, args, options: spawnOptions })
    const child = options.child ?? fakeChild()
    setImmediate(() => { child.child.emit('spawn') })
    return child.child
  })
  const helper = attachEndpointHelper({
    channel,
    ...options.env === undefined ? {} : { env: options.env },
  }, {
    spawn,
    loadJobHost: () => jobs,
    ...options.startHandle === undefined ? {} : { startHandle: options.startHandle },
  })
  return { channel, jobs, helper, spawns }
}

/** One spawn request payload. */
function spawnRequest(
  id: number,
  commandLine: string,
  extra: { readonly stdin?: string | null; readonly env?: Record<string, string>; readonly cwd?: string } = {},
): JsonValue {
  return { id, op: 'spawn', commandLine, ...extra }
}

/** The response body of one response frame. */
function responseOf(frame: EndpointFrame): Record<string, JsonValue> {
  if (frame.type !== 'response') throw new Error(`expected a response frame, received ${frame.type}`)
  return frame.payload as Record<string, JsonValue>
}

/** One stream frame's payload as text. */
function streamText(frame: EndpointFrame): string {
  if (frame.type !== 'stream') throw new Error(`expected a stream frame, received ${frame.type}`)
  return frame.payload.toString('utf8')
}

/** Whether one stream frame ends its stream. */
function streamEof(frame: EndpointFrame): boolean {
  if (frame.type !== 'stream') throw new Error(`expected a stream frame, received ${frame.type}`)
  return frame.eof
}

/**
 * Spawn one process through the harness and return its handle.
 * @param h - harness to drive.
 * @returns the handle the helper published.
 */
async function spawnOne(h: Harness): Promise<EndpointHandle> {
  h.channel.request(spawnRequest(1, 'node demo.mjs'))
  const response = responseOf(await h.channel.take())
  expect(response).toMatchObject({ id: 1, ok: true, handle: 1 })
  return handle(1)
}

describe('endpoint helper spawn', () => {
  it('starts the command line it was sent and publishes its handle', async () => {
    const child = fakeChild()
    const h = harness({ child })
    expect(await spawnOne(h)).toBe(handle(1))
    expect(h.spawns).toHaveLength(1)
    expect(h.spawns[0]?.program).toBe('node')
    expect(h.spawns[0]?.args).toEqual(['demo.mjs'])
    expect(h.spawns[0]?.options).toMatchObject({
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    expect(h.jobs.created).toEqual([jobHandle(1)])
    expect(h.jobs.assigned).toEqual([{ job: jobHandle(1), pid: 4242 }])
    expect(child.stdout?.writable).toBe(true)
  })

  it('passes the quoted executable token and leaves the rest verbatim', async () => {
    const h = harness({ child: fakeChild() })
    h.channel.request(spawnRequest(1, '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command "exit 0"'))
    expect(responseOf(await h.channel.take()).ok).toBe(true)
    expect(h.spawns[0]?.program).toBe('C:\\Program Files\\PowerShell\\7\\pwsh.exe')
    expect(h.spawns[0]?.args).toEqual(['-NoProfile', '-Command', 'exit 0'])
  })

  it('accepts a command line that is only an executable', async () => {
    const h = harness({ child: fakeChild() })
    h.channel.request(spawnRequest(1, '  pwsh  '))
    expect(responseOf(await h.channel.take()).ok).toBe(true)
    expect(h.spawns[0]?.program).toBe('pwsh')
    expect(h.spawns[0]?.args).toEqual([])
  })

  it('treats a tab as a token separator', async () => {
    const h = harness({ child: fakeChild() })
    h.channel.request(spawnRequest(1, '\tpwsh\t-NoProfile'))
    expect(responseOf(await h.channel.take()).ok).toBe(true)
    expect(h.spawns[0]?.program).toBe('pwsh')
    expect(h.spawns[0]?.args).toEqual(['-NoProfile'])
  })

  it.each([
    ['an escaped quote', 'prog "a\\\"b"', ['a"b']],
    ['a doubled quote inside a quoted argument', 'prog "a""b"', ['a"b']],
    ['backslashes that end an argument', 'prog "a b\\\\"', ['a b\\']],
    ['an empty quoted argument', 'prog ""', ['']],
    ['an unclosed quote', 'prog "a b', ['a b']],
    ['adjacent quoted and bare runs', 'prog ab"c d"ef', ['abc def']],
  ])('splits %s the way the platform does', async (_label, commandLine, expected) => {
    const h = harness({ child: fakeChild() })
    h.channel.request(spawnRequest(1, commandLine))
    expect(responseOf(await h.channel.take()).ok).toBe(true)
    expect(h.spawns[0]?.program).toBe('prog')
    expect(h.spawns[0]?.args).toEqual(expected)
  })

  it.each([
    ['an empty command line', ''],
    ['a whitespace-only command line', '   '],
    ['an empty quoted executable', '"" -NoProfile'],
  ])('rejects %s', async (_label, commandLine) => {
    const h = harness({ child: fakeChild() })
    h.channel.request(spawnRequest(4, commandLine))
    const response = responseOf(await h.channel.take())
    expect(response).toMatchObject({ id: 4, ok: false, code: 'INVALID_REQUEST' })
    expect(h.spawns).toHaveLength(0)
    expect(h.jobs.created).toHaveLength(0)
  })

  it('carries the working directory and environment into the child', async () => {
    const h = harness({ child: fakeChild() })
    h.channel.request(spawnRequest(1, 'node demo.mjs', { cwd: 'C:\\work', env: { PATH: 'C:\\Windows' } }))
    expect(responseOf(await h.channel.take()).ok).toBe(true)
    expect(h.spawns[0]?.options.cwd).toBe('C:\\work')
    // The request entries overlay the helper's scrubbed environment; both reach the child.
    const env = h.spawns[0]?.options.env as Record<string, string>
    expect(env.PATH).toBe('C:\\Windows')
    const inherited = Object.entries(process.env).find(([key, value]) => value !== undefined
      && key.toUpperCase() !== 'PATH'
      && !SENSITIVE_ENV_PATTERN.test(key)
      && !key.toUpperCase().startsWith(DSH_ENV_PREFIX))
    expect(inherited).toBeDefined()
    expect(env[inherited?.[0] ?? '']).toBe(inherited?.[1])
  })

  it('spawns from the configured environment base with request entries overlaid', async () => {
    // The packaged helper hands the ripgrep-patched PATH here, so a bare `rg` resolves in every
    // shell child, not only in the subprocess extension's resolve answer.
    const h = harness({ child: fakeChild(), env: { PATH: 'C:\\rg\\bin;C:\\Windows', FIXTURE_TEXT: 'hello' } })
    h.channel.request(spawnRequest(1, 'pwsh -Command x', { env: { DSH_REQUEST_ONLY: 'yes' } }))
    expect(responseOf(await h.channel.take()).ok).toBe(true)
    const env = h.spawns[0]?.options.env as Record<string, string>
    expect(env.PATH).toBe('C:\\rg\\bin;C:\\Windows')
    expect(env.FIXTURE_TEXT).toBe('hello')
    expect(env.DSH_REQUEST_ONLY).toBe('yes')
    expect(Object.keys(env)).toEqual(['PATH', 'FIXTURE_TEXT', 'DSH_REQUEST_ONLY'])
  })

  it('scrubs credential-shaped and DSH_* names from the configured environment base', async () => {
    const h = harness({ child: fakeChild(), env: { DEEPSEEK_API_KEY: 'secret', DSH_INTERNAL: 'x', KEEP: '1' } })
    h.channel.request(spawnRequest(1, 'node demo.mjs'))
    expect(responseOf(await h.channel.take()).ok).toBe(true)
    const env = h.spawns[0]?.options.env as Record<string, string>
    expect(env).toEqual({ KEEP: '1' })
  })

  it('writes standard input once and closes it', async () => {
    const stdin = new PassThrough()
    let received = ''
    stdin.on('data', (chunk: Buffer) => { received += chunk.toString('utf8') })
    const h = harness({ child: fakeChild({ stdin }) })
    h.channel.request(spawnRequest(1, 'node demo.mjs', { stdin: Buffer.from('hello').toString('base64') }))
    expect(responseOf(await h.channel.take()).ok).toBe(true)
    await settle()
    expect(h.spawns[0]?.options.stdio).toEqual(['pipe', 'pipe', 'pipe'])
    expect(received).toBe('hello')
    expect(stdin.writableEnded).toBe(true)
  })

  it('leaves standard input absent when the request omits it', async () => {
    const stdin = new PassThrough()
    const h = harness({ child: fakeChild({ stdin }) })
    h.channel.request(spawnRequest(1, 'node demo.mjs'))
    expect(responseOf(await h.channel.take()).ok).toBe(true)
    await settle()
    expect(h.spawns[0]?.options.stdio).toEqual(['ignore', 'pipe', 'pipe'])
    expect(stdin.writableEnded).toBe(false)
  })

  it('ignores a broken standard input pipe', async () => {
    const stdin = new PassThrough()
    const h = harness({ child: fakeChild({ stdin }) })
    h.channel.request(spawnRequest(1, 'node demo.mjs', { stdin: Buffer.from('hello').toString('base64') }))
    expect(responseOf(await h.channel.take()).ok).toBe(true)
    stdin.emit('error', new Error('EPIPE'))
    h.channel.request({ id: 2, op: 'kill', handle: 1 })
    expect(responseOf(await h.channel.take()).ok).toBe(true)
  })

  it('reports a process that never starts', async () => {
    const child = fakeChild()
    const fake: SpawnChild = () => {
      setImmediate(() => { child.child.emit('error', new Error('spawn ENOENT')) })
      return child.child
    }
    const h = harness({ spawn: fake })
    h.channel.request(spawnRequest(2, 'missing.exe'))
    expect(responseOf(await h.channel.take())).toMatchObject({ id: 2, ok: false, code: 'SPAWN_FAILED' })
    expect(child.killed.value).toBe(true)
    expect(h.jobs.closed).toEqual([jobHandle(1)])
  })

  it('reports a process that cannot enter its Job', async () => {
    const jobs = new RecordingJobs()
    jobs.assignFailure = new Error('assign failed')
    const child = fakeChild()
    const h = harness({ child, jobs })
    h.channel.request(spawnRequest(1, 'node demo.mjs'))
    expect(responseOf(await h.channel.take()).code).toBe('SPAWN_FAILED')
    expect(child.killed.value).toBe(true)
    expect(jobs.closed).toEqual([jobHandle(1)])
  })

  it('renders a thrown value that is not an error', async () => {
    const jobs = new RecordingJobs()
    jobs.assignFailure = 'assign failed'
    const h = harness({ child: fakeChild(), jobs })
    h.channel.request(spawnRequest(1, 'node demo.mjs'))
    expect(responseOf(await h.channel.take()).message).toBe('assign failed')
  })

  it('reports a child without a process id', async () => {
    const h = harness({ child: fakeChild({ pid: undefined }) })
    h.channel.request(spawnRequest(1, 'node demo.mjs'))
    expect(responseOf(await h.channel.take()).code).toBe('SPAWN_FAILED')
    expect(h.jobs.closed).toEqual([jobHandle(1)])
  })

  it('reports a child without output pipes', async () => {
    const h = harness({ child: fakeChild({ stdout: null }) })
    h.channel.request(spawnRequest(1, 'node demo.mjs'))
    expect(responseOf(await h.channel.take()).code).toBe('INTERNAL')
    expect(h.jobs.closed).toEqual([jobHandle(1)])
  })

  it('refuses a handle once the connection used the wire range', async () => {
    const h = harness({ child: fakeChild(), startHandle: 0xffff_ffff + 1 })
    h.channel.request(spawnRequest(1, 'node demo.mjs'))
    expect(responseOf(await h.channel.take()).code).toBe('HANDLE_EXHAUSTED')
    expect(h.spawns).toHaveLength(0)
  })

  it('starts a real child process when no factory is injected', async () => {
    const channel = new RecordingChannel()
    const jobs = new RecordingJobs()
    attachEndpointHelper({ channel }, { loadJobHost: () => jobs })
    const fixture = fileURLToPath(new URL('./fixtures/echo.mjs', import.meta.url))
    channel.request(spawnRequest(1, `"${process.execPath}" ${fixture}`, {
      env: stringEnvironment({ FIXTURE_TEXT: 'hello' }),
    }))
    const response = responseOf(await channel.take())
    expect(response).toMatchObject({ id: 1, ok: true, handle: 1 })
    let text = ''
    let ended = false
    let exited = false
    let nextId = 2
    // The exit frame reports the settled process independently of the remaining pulls, so either
    // frame may arrive first: collect both without assuming an order.
    while (!ended || !exited) {
      if (!ended) {
        channel.request({ id: nextId, op: 'read-stream', handle: 1, stream: OUTPUT_STREAM_STDOUT, maxBytes: 64 })
        nextId += 1
      }
      const frame = await channel.take()
      if (frame.type === 'stream') {
        text += frame.payload.toString('utf8')
        ended = frame.eof
      } else if (frame.type === 'exit') {
        expect(frame.result).toMatchObject({ handle: handle(1), code: 0 })
        exited = true
      }
    }
    expect(text).toBe('hello\n')
    expect(jobs.assigned).toEqual([{ job: jobHandle(1), pid: expect.any(Number) as number }])
  })

  it.skipIf(process.platform === 'win32')('reports a host without kernel32 when no Job host is injected', async () => {
    const channel = new RecordingChannel()
    attachEndpointHelper({ channel })
    channel.request(spawnRequest(1, 'pwsh -Command "exit 0"'))
    expect(responseOf(await channel.take())).toMatchObject({ id: 1, ok: false, code: 'INTERNAL' })
  })

  it('kills a process that starts after the channel closed', async () => {
    const child = fakeChild()
    const fake: SpawnChild = () => child.child
    const h = harness({ spawn: fake })
    h.channel.request(spawnRequest(1, 'node demo.mjs'))
    await settle()
    h.channel.end()
    child.child.emit('spawn')
    await settle()
    expect(child.killed.value).toBe(true)
    expect(h.jobs.closed).toEqual([jobHandle(1)])
    expect(h.channel.frames).toHaveLength(0)
  })
})

describe('endpoint helper output pull', () => {
  it('returns buffered output in pull-order chunks and ends with an eof frame', async () => {
    const child = fakeChild()
    const h = harness({ child })
    await spawnOne(h)
    child.stdout?.write('ab')
    await settle()
    child.stdout?.write('cd')
    await settle()
    h.channel.request({ id: 2, op: 'read-stream', handle: 1, stream: OUTPUT_STREAM_STDOUT, maxBytes: 4 })
    const first = await h.channel.take()
    expect(streamText(first)).toBe('abcd')
    expect(streamEof(first)).toBe(false)
    child.stdout?.end()
    await settle()
    h.channel.request({ id: 3, op: 'read-stream', handle: 1, stream: OUTPUT_STREAM_STDOUT, maxBytes: 4 })
    const second = await h.channel.take()
    expect(streamText(second)).toBe('')
    expect(streamEof(second)).toBe(true)
  })

  it('takes part of a chunk when the pull limit is smaller', async () => {
    const child = fakeChild()
    const h = harness({ child })
    await spawnOne(h)
    child.stdout?.write('abcdef')
    await settle()
    for (const [id, expected] of [[2, 'ab'], [3, 'cd'], [4, 'ef']] as const) {
      h.channel.request({ id, op: 'read-stream', handle: 1, stream: OUTPUT_STREAM_STDOUT, maxBytes: 2 })
      expect(streamText(await h.channel.take())).toBe(expected)
    }
  })

  it('never buffers more than one stream payload', async () => {
    const child = fakeChild()
    const h = harness({ child })
    await spawnOne(h)
    const payload = Buffer.alloc(MAX_STREAM_PAYLOAD_BYTES, 0x61)
    child.stdout?.write(payload)
    child.stdout?.write(payload)
    child.stdout?.write(payload)
    await settle()
    for (const id of [2, 3, 4]) {
      h.channel.request({ id, op: 'read-stream', handle: 1, stream: OUTPUT_STREAM_STDOUT, maxBytes: MAX_STREAM_PAYLOAD_BYTES })
      expect(streamText(await h.channel.take()).length).toBe(MAX_STREAM_PAYLOAD_BYTES)
    }
    child.stdout?.end()
    await settle()
    h.channel.request({ id: 5, op: 'read-stream', handle: 1, stream: OUTPUT_STREAM_STDOUT, maxBytes: 1 })
    expect(streamText(await h.channel.take())).toBe('')
  })

  it('waits for output that has not arrived yet', async () => {
    const child = fakeChild()
    const h = harness({ child })
    await spawnOne(h)
    h.channel.request({ id: 2, op: 'read-stream', handle: 1, stream: OUTPUT_STREAM_STDOUT, maxBytes: 8 })
    await settle()
    expect(h.channel.frames).toHaveLength(1)
    child.stdout?.write('later')
    const frame = await h.channel.take()
    expect(streamText(frame)).toBe('later')
    expect(streamEof(frame)).toBe(false)
  })

  it('pulls each stream independently', async () => {
    const child = fakeChild()
    const h = harness({ child })
    await spawnOne(h)
    child.stdout?.write('out')
    child.stderr?.write('err')
    await settle()
    h.channel.request({ id: 2, op: 'read-stream', handle: 1, stream: OUTPUT_STREAM_STDERR, maxBytes: 8 })
    expect(streamText(await h.channel.take())).toBe('err')
    h.channel.request({ id: 3, op: 'read-stream', handle: 1, stream: OUTPUT_STREAM_STDOUT, maxBytes: 8 })
    expect(streamText(await h.channel.take())).toBe('out')
  })

  it('ends a stream whose pipe breaks', async () => {
    const child = fakeChild()
    const h = harness({ child })
    await spawnOne(h)
    child.stdout?.emit('error', new Error('pipe broke'))
    await settle()
    h.channel.request({ id: 2, op: 'read-stream', handle: 1, stream: OUTPUT_STREAM_STDOUT, maxBytes: 8 })
    const frame = await h.channel.take()
    expect(streamText(frame)).toBe('')
    expect(streamEof(frame)).toBe(true)
  })

  it('reports an unknown handle', async () => {
    const h = harness()
    h.channel.request({ id: 9, op: 'read-stream', handle: 77, stream: OUTPUT_STREAM_STDOUT, maxBytes: 1 })
    expect(responseOf(await h.channel.take())).toMatchObject({ id: 9, ok: false, code: 'HANDLE_UNKNOWN' })
  })
})

describe('endpoint helper settlement', () => {
  it('reports the exit code and releases the Job', async () => {
    const child = fakeChild()
    const h = harness({ child })
    const spawned = await spawnOne(h)
    child.child.emit('exit', 7, null)
    expect(await h.channel.take()).toEqual({ type: 'exit', result: { handle: spawned, code: 7 } })
    expect(h.jobs.terminated).toEqual([jobHandle(1)])
    expect(h.jobs.closed).toEqual([jobHandle(1)])
  })

  it('reports a signal that ended the process', async () => {
    const child = fakeChild()
    const h = harness({ child })
    const spawned = await spawnOne(h)
    child.child.emit('exit', null, 'SIGTERM')
    expect(await h.channel.take()).toEqual({ type: 'exit', result: { handle: spawned, signal: 'SIGTERM' } })
  })

  it('settles a post-spawn failure without an outcome', async () => {
    const child = fakeChild()
    const h = harness({ child })
    const spawned = await spawnOne(h)
    child.child.emit('error', new Error('child failed'))
    expect(await h.channel.take()).toEqual({ type: 'exit', result: { handle: spawned } })
  })

  it('reports one exit frame per process', async () => {
    const child = fakeChild()
    const h = harness({ child })
    await spawnOne(h)
    child.child.emit('exit', 0, null)
    child.child.emit('exit', 0, null)
    child.child.emit('error', new Error('late'))
    await h.channel.take()
    await settle()
    expect(h.channel.frames).toHaveLength(2)
  })

  it('keeps settled buffered output readable until its eof frame', async () => {
    const child = fakeChild()
    const h = harness({ child })
    await spawnOne(h)
    child.stdout?.write('tail')
    child.stdout?.end()
    await settle()
    child.child.emit('exit', 0, null)
    await h.channel.take()
    h.channel.request({ id: 2, op: 'read-stream', handle: 1, stream: OUTPUT_STREAM_STDOUT, maxBytes: 8 })
    const frame = await h.channel.take()
    expect(streamText(frame)).toBe('tail')
    expect(streamEof(frame)).toBe(true)
  })
})

describe('endpoint helper kill', () => {
  it('terminates the Job and acknowledges', async () => {
    const child = fakeChild()
    const h = harness({ child })
    await spawnOne(h)
    h.channel.request({ id: 2, op: 'kill', handle: 1 })
    expect(await h.channel.take()).toEqual({ type: 'response', payload: { id: 2, ok: true } })
    expect(h.jobs.terminated).toEqual([jobHandle(1)])
    expect(h.jobs.closed).toEqual([jobHandle(1)])
    child.child.emit('exit', 1, null)
    expect(await h.channel.take()).toEqual({ type: 'exit', result: { handle: handle(1), code: 1 } })
  })

  it('acknowledges a kill of a settled process without a second exit frame', async () => {
    const child = fakeChild()
    const h = harness({ child })
    await spawnOne(h)
    child.child.emit('exit', 0, null)
    await h.channel.take()
    h.channel.request({ id: 2, op: 'kill', handle: 1 })
    expect(await h.channel.take()).toEqual({ type: 'response', payload: { id: 2, ok: true } })
    expect(h.jobs.terminated).toEqual([jobHandle(1)])
  })

  it('reports an unknown handle', async () => {
    const h = harness()
    h.channel.request({ id: 3, op: 'kill', handle: 5 })
    expect(responseOf(await h.channel.take())).toMatchObject({ id: 3, ok: false, code: 'HANDLE_UNKNOWN' })
  })
})

describe('endpoint helper lifecycle', () => {
  it('terminates every owned process when the channel closes', async () => {
    const child = fakeChild()
    const h = harness({ child })
    await spawnOne(h)
    h.channel.request({ id: 2, op: 'read-stream', handle: 1, stream: OUTPUT_STREAM_STDOUT, maxBytes: 8 })
    await settle()
    h.channel.end()
    await settle()
    expect(h.jobs.terminated).toEqual([jobHandle(1)])
    expect(h.jobs.closed).toEqual([jobHandle(1)])
    expect(h.channel.frames).toHaveLength(1)
  })

  it('ignores a process that settles after the channel closed', async () => {
    const child = fakeChild()
    const h = harness({ child })
    await spawnOne(h)
    h.channel.end()
    await settle()
    child.child.emit('exit', 0, null)
    await settle()
    expect(h.channel.frames).toHaveLength(1)
  })

  it('tolerates a Job that cannot be terminated or closed', async () => {
    const jobs = new RecordingJobs()
    jobs.terminateFailure = new Error('terminate failed')
    jobs.closeFailure = new Error('close failed')
    const child = fakeChild()
    const h = harness({ child, jobs })
    await spawnOne(h)
    child.child.emit('exit', 0, null)
    expect((await h.channel.take()).type).toBe('exit')
    expect(jobs.terminated).toHaveLength(1)
    expect(jobs.closed).toHaveLength(1)
  })

  it('disposes once', async () => {
    const child = fakeChild()
    const h = harness({ child })
    await spawnOne(h)
    h.helper.dispose()
    h.helper.dispose()
    expect(h.jobs.terminated).toEqual([jobHandle(1)])
  })

  it('disposes when a response cannot be written', async () => {
    const child = fakeChild()
    const h = harness({ child })
    await spawnOne(h)
    h.channel.failNextSend = true
    h.channel.request({ id: 2, op: 'kill', handle: 99 })
    await settle()
    expect(h.jobs.terminated).toEqual([jobHandle(1)])
  })
})

describe('endpoint helper request validation', () => {
  it('answers a malformed request with id zero', async () => {
    const h = harness()
    h.channel.request({ op: 'kill' })
    expect(responseOf(await h.channel.take())).toMatchObject({ id: 0, ok: false, code: 'INVALID_REQUEST' })
  })

  it('echoes the id of a request whose fields are invalid', async () => {
    const h = harness()
    h.channel.request({ id: 8, op: 'spawn', commandLine: '' })
    expect(responseOf(await h.channel.take())).toMatchObject({ id: 8, ok: false, code: 'INVALID_REQUEST' })
  })

  it('ignores frames that are not requests', async () => {
    const channel = new RecordingChannel()
    const jobs = new RecordingJobs()
    attachEndpointHelper({ channel }, { spawn: () => fakeChild().child, loadJobHost: () => jobs })
    channel.deliver({ type: 'exit', result: { handle: handle(1) } })
    await settle()
    expect(channel.frames).toHaveLength(0)
    channel.request({ id: 1, op: 'kill', handle: 4 })
    expect(responseOf(await channel.take()).code).toBe('HANDLE_UNKNOWN')
  })
})

describe('endpoint helper extensions', () => {
  it('dispatches an owned op and sends the body the extension returns', async () => {
    const channel = new RecordingChannel()
    const extension: EndpointPrimitiveExtension = {
      handles: op => op === 'fs.test',
      execute: async payload => ({ id: requestIdOf(payload) ?? 0, ok: true, value: { echo: true } }),
    }
    attachEndpointHelper({ channel, extensions: [extension] })
    channel.request({ id: 5, op: 'fs.test' })
    expect(responseOf(await channel.take())).toEqual({ id: 5, ok: true, value: { echo: true } })
    channel.end()
  })

  it('reports a thrown extension failure with its stable code', async () => {
    class CodedFailure extends Error {
      readonly code = 'FS_NOT_FOUND'
    }
    const channel = new RecordingChannel()
    const extension: EndpointPrimitiveExtension = {
      handles: () => true,
      execute: async () => { throw new CodedFailure('missing') },
    }
    attachEndpointHelper({ channel, extensions: [extension] })
    channel.request({ id: 9, op: 'fs.test' })
    expect(responseOf(await channel.take())).toEqual({ id: 9, ok: false, code: 'FS_NOT_FOUND', message: 'missing' })
    channel.end()
  })

  it('leaves an unowned op to the process primitives', async () => {
    const channel = new RecordingChannel()
    const extension: EndpointPrimitiveExtension = {
      handles: op => op === 'fs.test',
      execute: async () => ({ id: 0, ok: true, value: null }),
    }
    attachEndpointHelper({ channel, extensions: [extension] })
    channel.request({ id: 3, op: 'fs.unknown' })
    expect(responseOf(await channel.take())).toMatchObject({ id: 3, ok: false, code: 'INVALID_REQUEST' })
    channel.end()
  })

  it('keeps another extension attached when one teardown throws', async () => {
    const channel = new RecordingChannel()
    let disposed = false
    const broken: EndpointPrimitiveExtension = {
      handles: op => op === 'fs.broken',
      execute: async payload => ({ id: requestIdOf(payload) ?? 0, ok: true, value: null }),
      dispose: () => { throw new Error('teardown failed') },
    }
    const healthy: EndpointPrimitiveExtension = {
      handles: op => op === 'fs.healthy',
      execute: async payload => ({ id: requestIdOf(payload) ?? 0, ok: true, value: null }),
      dispose: () => { disposed = true },
    }
    attachEndpointHelper({ channel, extensions: [broken, healthy] })
    channel.end()
    await settle()
    expect(disposed).toBe(true)
  })

  it('routes a malformed request to the primitive parser when no extension owns an op', async () => {
    const channel = new RecordingChannel()
    const extension: EndpointPrimitiveExtension = {
      handles: () => false,
      execute: async () => ({ id: 0, ok: true, value: null }),
    }
    attachEndpointHelper({ channel, extensions: [extension] })
    channel.request({ id: 4 })
    expect(responseOf(await channel.take())).toMatchObject({ id: 4, ok: false, code: 'INVALID_REQUEST' })
    channel.end()
  })

  it('reports an extension failure without an id or a string code', async () => {
    class NonStringCode extends Error {
      readonly code = 7
    }
    const channel = new RecordingChannel()
    const extension: EndpointPrimitiveExtension = {
      handles: () => true,
      execute: async () => { throw new NonStringCode('plain') },
    }
    attachEndpointHelper({ channel, extensions: [extension] })
    channel.request({ op: 'fs.test' })
    expect(responseOf(await channel.take())).toEqual({ id: 0, ok: false, message: 'plain' })
    channel.end()
  })

  it('aborts the extension and disposes it when the helper stops', async () => {
    const channel = new RecordingChannel()
    let observed: AbortSignal | undefined
    let disposed = false
    const extension: EndpointPrimitiveExtension = {
      handles: () => true,
      execute: async (payload, signal) => {
        observed = signal
        return { id: requestIdOf(payload) ?? 0, ok: true, value: null }
      },
      dispose: () => { disposed = true },
    }
    attachEndpointHelper({ channel, extensions: [extension] })
    channel.request({ id: 1, op: 'fs.test' })
    await channel.take()
    channel.end()
    await settle()
    expect(disposed).toBe(true)
    expect(observed?.aborted).toBe(true)
  })
})

describe('endpoint child environment', () => {
  it('overlays the request entries on the helper environment', () => {
    expect(endpointChildEnvironment({ KEEP: 'yes', OVERRIDE: 'old' }, { OVERRIDE: 'new' }, 'darwin'))
      .toEqual({ KEEP: 'yes', OVERRIDE: 'new' })
  })

  it('drops undefined base entries and returns the base alone without a patch', () => {
    expect(endpointChildEnvironment({ KEEP: 'yes', MISSING: undefined }, undefined, 'darwin'))
      .toEqual({ KEEP: 'yes' })
  })

  it('replaces an inherited spelling that differs only in case on Windows', () => {
    expect(endpointChildEnvironment({ Path: 'C:\\Windows', Keep: 'yes' }, { PATH: 'D:\\bin' }, 'win32'))
      .toEqual({ Keep: 'yes', PATH: 'D:\\bin' })
  })

  it('keeps an identical inherited spelling and names that differ by more than case', () => {
    expect(endpointChildEnvironment({ PATH: 'C:\\Windows' }, { PATH: 'D:\\bin', PATHEXT: '.EXE' }, 'win32'))
      .toEqual({ PATH: 'D:\\bin', PATHEXT: '.EXE' })
  })

  it('removes an inherited name for a null entry, matching its case on Windows', () => {
    expect(endpointChildEnvironment({ Path: 'C:\\Windows', KEEP: 'yes' }, { PATH: null }, 'win32'))
      .toEqual({ KEEP: 'yes' })
    expect(endpointChildEnvironment({ PATH: 'C:\\Windows', KEEP: 'yes' }, { PATH: null }, 'darwin'))
      .toEqual({ KEEP: 'yes' })
  })

  it('withholds credential-shaped names the helper inherited', () => {
    expect(endpointChildEnvironment({
      PATH: 'C:\\Windows',
      LANG: 'C',
      GITHUB_TOKEN: 'inherited',
      DB_PASSWORD: 'inherited',
      SSH_SECRET: 'inherited',
      API_KEY: 'inherited',
    }, undefined, 'win32')).toEqual({ PATH: 'C:\\Windows', LANG: 'C' })
  })

  it('withholds inherited DSH names whatever their case', () => {
    expect(endpointChildEnvironment({ DSH_HOME: 'C:\\dsh', dsh_profile: 'default', PATH: 'C:\\Windows' }, undefined, 'win32'))
      .toEqual({ PATH: 'C:\\Windows' })
  })

  it('keeps a credential the request supplies deliberately', () => {
    expect(endpointChildEnvironment({ GITHUB_TOKEN: 'inherited' }, { GITHUB_TOKEN: 'explicit' }, 'darwin'))
      .toEqual({ GITHUB_TOKEN: 'explicit' })
  })

  it('agrees with the ambient scrub definition local spawns use', () => {
    const base = {
      PATH: 'C:\\Windows',
      HOME: 'C:\\Users\\operator',
      LANG: 'C',
      KEEP: 'yes',
      GITHUB_TOKEN: 'inherited',
      DB_PASSWORD: 'inherited',
      SSH_SECRET: 'inherited',
      API_KEY: 'inherited',
      DSH_HOME: 'C:\\dsh',
      dsh_profile: 'default',
    }
    const expected = Object.fromEntries(Object.entries(base)
      .filter(([key]) => !SENSITIVE_ENV_PATTERN.test(key) && !key.toUpperCase().startsWith(DSH_ENV_PREFIX)))
    expect(endpointChildEnvironment(base, undefined, 'win32')).toEqual(expected)
  })
})

describe('endpoint helper malformed extension input', () => {
  it('reports a non-object extension failure without a code', async () => {
    const channel = new RecordingChannel()
    const extension: EndpointPrimitiveExtension = {
      handles: () => true,
      execute: async () => { throw 'plain failure' },
    }
    attachEndpointHelper({ channel, extensions: [extension] })
    channel.request({ id: 2, op: 'fs.test' })
    expect(responseOf(await channel.take())).toEqual({ id: 2, ok: false, message: 'plain failure' })
    channel.end()
  })

  it('treats a non-object request payload as a primitive parse failure', async () => {
    const channel = new RecordingChannel()
    attachEndpointHelper({ channel })
    channel.request(null)
    expect(responseOf(await channel.take())).toMatchObject({ id: 0, ok: false, code: 'INVALID_REQUEST' })
    channel.end()
  })
})
