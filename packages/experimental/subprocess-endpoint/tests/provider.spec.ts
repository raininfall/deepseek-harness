/**
 * Provider behavior over a scripted endpoint session: spawn framing, standard input shapes,
 * collected and piped output, inherited streams, termination, lost connections, unsupported channel
 * requests, executable lookup, environment facts, and disposal. The session stands in for the
 * authenticated channel, whose framing is already covered by the wire and PowerShell suites.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { SubprocessError, SubprocessExecutableNotFoundError } from '@deepseek-ai/dsh-subprocess'
import type { SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import {
  EndpointExecutionError,
  OUTPUT_STREAM_STDOUT,
  type EndpointCallAnswer,
  type EndpointCallRequest,
  type EndpointClose,
  type EndpointHandle,
  type EndpointSessionApi,
  type ExitResult,
  type OutputStream,
  type KillAnswer,
  type SpawnAnswer,
  type SpawnFields,
  type StreamAnswer,
} from '@deepseek-ai/dsh-windows-endpoint'
import { EndpointSubprocessRuntime } from '../src/index.ts'

/** One scripted endpoint session. */
interface FakeOptions {
  /** Standard-output chunks delivered in order. */
  readonly stdout?: readonly string[]
  /** Standard-error chunks delivered in order. */
  readonly stderr?: readonly string[]
  /** Exit facts reported once both streams reached their end. */
  readonly exit?: { readonly code?: number; readonly signal?: string }
  /** Report the exit as soon as the spawn is accepted, without waiting for the streams. */
  readonly exitOnSpawn?: boolean
  /** Leave every pull after the queued chunks pending, as a pipe a survivor still holds open. */
  readonly stallStreams?: boolean
  /** Answer the spawn request instead of accepting it. */
  readonly spawn?: () => Promise<SpawnAnswer>
  /** Answer extension requests. */
  readonly call?: (request: EndpointCallRequest) => EndpointCallAnswer
  /** Answer kill requests instead of acknowledging them. */
  readonly kill?: () => KillAnswer
  /** Fail the connection attempt with this value instead of opening the session. */
  readonly connectFailure?: unknown
  /** Fail every extension request with this value. */
  readonly callFailure?: Error | string
}

/** One accepted process as the fake helper knows it. */
interface FakeProcess {
  readonly handle: EndpointHandle
  readonly queues: { readonly stdout: string[]; readonly stderr: string[] }
  readonly ended: { stdout: boolean; stderr: boolean }
  exited: boolean
}

/**
 * A session that scripts the helper's answers.
 *
 * Reads answer from per-stream queues; when both queues are empty and at least one stream ended, the
 * exit is reported. A pending pull settles as failed when the test ends the connection.
 */
class FakeSession implements EndpointSessionApi {
  readonly closed: Promise<EndpointClose>
  readonly spawns: SpawnFields[] = []
  readonly kills: EndpointHandle[] = []
  readonly calls: EndpointCallRequest[] = []
  /** How many output pulls the provider issued. */
  reads = 0
  isOpen = true
  private readonly close = Promise.withResolvers<EndpointClose>()
  private readonly registrations = new Map<number, (result: ExitResult) => void>()
  private readonly processes = new Map<number, FakeProcess>()
  private readonly pending: Array<(answer: StreamAnswer) => void> = []
  private nextHandle = 1

  /**
   * @param options - chunks, exit, and scripted answers this session serves.
   */
  constructor(private readonly options: FakeOptions) {
    this.closed = this.close.promise
  }

  register(handle: EndpointHandle, accept: (result: ExitResult) => void): () => void {
    this.registrations.set(handle, accept)
    return () => { this.registrations.delete(handle) }
  }

  async spawn(fields: SpawnFields): Promise<SpawnAnswer> {
    this.spawns.push(fields)
    if (this.options.spawn !== undefined) return this.options.spawn()
    const handle = this.nextHandle as EndpointHandle
    this.nextHandle += 1
    const process: FakeProcess = {
      handle,
      queues: { stdout: [...(this.options.stdout ?? [])], stderr: [...(this.options.stderr ?? [])] },
      ended: { stdout: false, stderr: false },
      exited: false,
    }
    this.processes.set(handle, process)
    // The provider registers the handle after this answer arrives, so the scripted exit waits for a
    // timer turn rather than a microtask the registration would miss.
    if (this.options.exitOnSpawn === true) setTimeout(() => { this.reportExit(process) }, 0)
    return { kind: 'spawned', handle }
  }

  read(handle: EndpointHandle, stream: OutputStream, _maxBytes: number): Promise<StreamAnswer> {
    this.reads += 1
    const process = this.processes.get(handle)
    if (process === undefined) return Promise.resolve({ kind: 'failed', error: new Error(`unknown handle ${handle}`) })
    const name = stream === OUTPUT_STREAM_STDOUT ? 'stdout' : 'stderr'
    const next = process.queues[name].shift()
    if (next !== undefined) {
      queueMicrotask(() => { this.settleExit(handle) })
      return Promise.resolve({ kind: 'chunk', payload: Buffer.from(next, 'utf8'), eof: false })
    }
    if (this.options.stallStreams === true && !process.exited) {
      return new Promise<StreamAnswer>((resolve) => { this.pending.push(resolve) })
    }
    process.ended[name] = true
    queueMicrotask(() => { this.settleExit(handle) })
    return Promise.resolve({ kind: 'chunk', payload: Buffer.alloc(0), eof: true })
  }

  kill(handle: EndpointHandle): Promise<KillAnswer> {
    this.kills.push(handle)
    const answer = this.options.kill?.()
    if (answer !== undefined) return Promise.resolve(answer)
    // A real helper releases the Job and reports the exit once the tree is gone.
    const process = this.processes.get(handle)
    if (process !== undefined) queueMicrotask(() => { this.reportExit(process) })
    return Promise.resolve({ kind: 'acknowledged' })
  }

  call(request: EndpointCallRequest): Promise<EndpointCallAnswer> {
    this.calls.push(request)
    if (this.options.callFailure !== undefined) {
      return Promise.reject(
        typeof this.options.callFailure === 'string' ? new Error(this.options.callFailure) : this.options.callFailure,
      )
    }
    return Promise.resolve(this.options.call?.(request) ?? { ok: true, value: undefined })
  }

  dispose(): void {}

  /** End the channel, failing every outstanding pull and settling the session. */
  disconnect(error?: Error): void {
    this.isOpen = false
    this.close.resolve(error === undefined ? { kind: 'closed' } : { kind: 'failed', error })
    const pending = this.pending.splice(0, this.pending.length)
    for (const resolve of pending) resolve({ kind: 'failed', error: new Error('the endpoint connection closed') })
  }

  /** Report the scripted exit now, without waiting for the streams to reach their end. */
  exitNow(): void {
    for (const process of this.processes.values()) this.reportExit(process)
  }

  /** Answer one stalled pull with a chunk, as a pipe a survivor still holds open would. */
  deliverLate(payload: string): void {
    const resolve = this.pending.shift()
    resolve?.({ kind: 'chunk', payload: Buffer.from(payload, 'utf8'), eof: false })
  }

  /** Report the exit of one process once its output is drained. */
  private settleExit(handle: number): void {
    const process = this.processes.get(handle)
    if (process === undefined || process.exited) return
    const drained = process.queues.stdout.length === 0 && process.queues.stderr.length === 0
    const ended = process.ended.stdout || process.ended.stderr
    if (!drained || !ended) return
    this.reportExit(process)
  }

  /** Publish the scripted exit once. */
  private reportExit(process: FakeProcess): void {
    if (process.exited) return
    const accept = this.registrations.get(process.handle)
    // An exit that arrives before the provider subscribed is delivered by the next report.
    if (accept === undefined) return
    process.exited = true
    accept({ handle: process.handle, ...this.options.exit ?? { code: 0 } })
  }
}

/** The fake connection service, registered as `ctx.endpoint`. */
class FakeEndpoint {
  readonly session: FakeSession
  connects = 0
  private readonly options: FakeOptions

  constructor(options: FakeOptions = {}) {
    this.options = options
    this.session = new FakeSession(options)
  }

  async connect(): Promise<EndpointSessionApi> {
    this.connects += 1
    if (this.options.connectFailure !== undefined) throw this.options.connectFailure
    return this.session
  }
}

/**
 * Build a service class that provides the fake connection.
 * @param endpoint - fake connection this service returns.
 * @returns the plugin class for `ctx.plugin`.
 */
function connectionPlugin(endpoint: FakeEndpoint): new (ctx: Context) => Service {
  return class FakeEndpointConnection extends Service {
    constructor(ctx: Context) {
      super(ctx, 'endpoint')
    }

    connect(): Promise<EndpointSessionApi> {
      return endpoint.connect()
    }
  }
}

/** One harnessed provider and its scripted endpoint. */
interface Harness {
  readonly ctx: Context
  readonly runtime: EndpointSubprocessRuntime
  readonly endpoint: FakeEndpoint
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  const owned = cleanups.splice(0)
  for (const cleanup of owned.reverse()) await cleanup()
})

/**
 * Start one loaded provider over a fake connection.
 * @param options - the scripted endpoint's answers and the provider's configuration.
 * @returns the context, the provider, and the fake connection.
 */
async function harness(options: FakeOptions & { readonly graceMs?: number } = {}): Promise<Harness> {
  const endpoint = new FakeEndpoint(options)
  const ctx = new Context()
  cleanups.push(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(connectionPlugin(endpoint))
  await ctx.plugin(EndpointSubprocessRuntime, { graceMs: options.graceMs ?? 100 })
  return { ctx, runtime: ctx.subprocess as EndpointSubprocessRuntime, endpoint }
}

/** One spec with defaults every test shares. */
function spec(overrides: Partial<SubprocessSpawnSpec> = {}): SubprocessSpawnSpec {
  return {
    argv: ['rg', '--files'],
    cwd: 'C:\\work',
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: 1_024 },
      stderr: { maxBytes: 1_024 },
    },
    graceMs: 50,
    ...overrides,
  }
}

/**
 * Run one call that must throw.
 * @param call - call expected to fail synchronously.
 * @returns the thrown value.
 */
function thrown(call: () => unknown): unknown {
  try {
    call()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to throw')
}

describe('endpoint subprocess spawn', () => {
  it('composes the wire request from argv, cwd, and batch standard input', async () => {
    const { runtime, endpoint } = await harness({ stdout: ['found\n'] })
    const handle = runtime.spawn(spec({ stdio: { stdin: { data: 'two\nlines' }, stdout: { maxBytes: 1_024 }, stderr: { maxBytes: 1_024 } } }))
    await handle.done
    expect(endpoint.session.spawns[0]).toEqual({
      commandLine: 'rg --files',
      cwd: 'C:\\work',
      env: {},
      stdin: Buffer.from('two\nlines', 'utf8').toString('base64'),
    })
  })

  it('quotes an argument vector with spaces and quotes so the helper recovers it', async () => {
    const { runtime, endpoint } = await harness({ stdout: [] })
    const handle = runtime.spawn(spec({ argv: ['C:\\Program Files\\rg.exe', '-g', 'two words'] }))
    await handle.done
    expect(endpoint.session.spawns[0]?.commandLine).toBe('"C:\\Program Files\\rg.exe" -g "two words"')
  })

  it('turns a tombstoned environment entry into a removal marker', async () => {
    const { runtime, endpoint } = await harness({ stdout: [] })
    const handle = runtime.spawn(spec({ env: { KEEP: 'yes', DROP: undefined } }))
    await handle.done
    expect(endpoint.session.spawns[0]?.env).toEqual({ KEEP: 'yes', DROP: null })
  })

  it('closes standard input when the spec ignores it', async () => {
    const { runtime, endpoint } = await harness({ stdout: [] })
    const handle = runtime.spawn(spec())
    await handle.done
    expect(endpoint.session.spawns[0]?.stdin).toBeNull()
  })
})

describe('endpoint subprocess output', () => {
  it('resolves collected streams through offset-based readers after settlement', async () => {
    const { runtime } = await harness({ stdout: ['hello\n'], stderr: ['warn\n'], exit: { code: 3 } })
    const handle = runtime.spawn(spec())
    const outcome = await handle.done
    expect(outcome).toEqual({ exitCode: 3, signal: null })
    expect(handle.collected.stdout?.readFrom(0)).toMatchObject({ text: 'hello\n', nextOffset: 6, lossy: false })
    expect(handle.collected.stderr?.readFrom(0)).toMatchObject({ text: 'warn\n', nextOffset: 5, lossy: false })
  })

  it('keeps the tail and reports truncation when a stream overflows its cap', async () => {
    const { runtime } = await harness({ stdout: ['aaaa', 'bbbb', 'cccc'] })
    const handle = runtime.spawn(spec({ stdio: { stdin: 'ignore', stdout: { maxBytes: 8 }, stderr: { maxBytes: 8 } } }))
    await handle.done
    const read = handle.collected.stdout?.readFrom(0)
    expect(read?.text).toBe('bbbbcccc')
    expect(read?.lossy).toBe(true)
  })

  it('reports a piped stream in delivery order through the readable', async () => {
    const { runtime } = await harness({ stdout: ['one', 'two'] })
    const handle = runtime.spawn(spec({
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: { maxBytes: 64 } },
    }))
    expect(handle.collected.stdout).toBeUndefined()
    const chunks: string[] = []
    for await (const chunk of handle.stdout as AsyncIterable<Buffer>) chunks.push(chunk.toString('utf8'))
    await handle.done
    expect(chunks.join('')).toBe('onetwo')
    expect(handle.collected.stdout).toBeUndefined()
  })

  it('re-emits an inherited stream on the host stream', async () => {
    const writes: string[] = []
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
      return true
    }))
    try {
      const { runtime } = await harness({ stderr: ['diagnostic\n'] })
      const handle = runtime.spawn(spec({ stdio: { stdin: 'ignore', stdout: { maxBytes: 64 }, stderr: 'inherit' } }))
      await handle.done
    } finally {
      spy.mockRestore()
    }
    expect(writes.join('')).toBe('diagnostic\n')
  })
})

describe('endpoint subprocess lifecycle', () => {
  it('settles a refused spawn by rejecting done with the helper failure', async () => {
    const refusal = new EndpointExecutionError('the Windows helper could not start the process', 'ENDPOINT_SPAWN_FAILED')
    const { runtime } = await harness({ spawn: async () => ({ kind: 'refused', error: refusal }) })
    const handle = runtime.spawn(spec())
    await expect(handle.done).rejects.toBe(refusal)
    await expect(handle.waitForExit()).resolves.toBe(true)
  })

  it('rejects done and waitForExit when the connection ends before the exit', async () => {
    const { runtime, endpoint } = await harness({ stallStreams: true })
    const handle = runtime.spawn(spec())
    await vi.waitFor(() => { expect(endpoint.session.spawns).toHaveLength(1) })
    endpoint.session.disconnect()
    await expect(handle.done).rejects.toThrow(/connection closed before the process reported an outcome/u)
    await expect(handle.waitForExit()).rejects.toBeInstanceOf(EndpointExecutionError)
  })

  it('sends kill on terminate and settles on the exit the helper reports', async () => {
    const { runtime, endpoint } = await harness({ exitOnSpawn: true, stallStreams: true })
    const handle = runtime.spawn(spec())
    await vi.waitFor(() => { expect(endpoint.session.reads).toBeGreaterThan(0) })
    handle.terminate()
    await expect(handle.done).resolves.toEqual({ exitCode: 0, signal: null })
    expect(endpoint.session.kills).toEqual([1])
    await expect(handle.waitForExit()).resolves.toBe(true)
  })

  it('cancels a spawn whose round trip is still in flight, killing the late handle', async () => {
    let release: (answer: SpawnAnswer) => void = () => {}
    const inFlight = new Promise<SpawnAnswer>((resolve) => { release = resolve })
    const { runtime, endpoint } = await harness({ spawn: () => inFlight })
    const handle = runtime.spawn(spec())
    await vi.waitFor(() => { expect(endpoint.session.spawns).toHaveLength(1) })
    handle.terminate()
    await expect(handle.done).rejects.toThrow(/terminated before/u)
    release({ kind: 'spawned', handle: 7 as EndpointHandle })
    await vi.waitFor(() => { expect(endpoint.session.kills).toEqual([7]) })
  })

  it('bounds settlement when a stream never ends', async () => {
    const { runtime } = await harness({ stallStreams: true, exitOnSpawn: true, graceMs: 25 })
    const handle = runtime.spawn(spec())
    await expect(handle.done).resolves.toEqual({ exitCode: 0, signal: null })
  })

  it('drops a payload that arrives after the drain grace sealed the collectors', async () => {
    const { runtime, endpoint } = await harness({ stallStreams: true, graceMs: 25 })
    const handle = runtime.spawn(spec())
    await vi.waitFor(() => { expect(endpoint.session.reads).toBeGreaterThan(1) })
    endpoint.session.exitNow()
    await expect(handle.done).resolves.toEqual({ exitCode: 0, signal: null })
    // The helper answers the pull it had held open past settlement; the sealed collector keeps nothing.
    endpoint.session.deliverLate('late\n')
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    expect(handle.collected.stdout?.readFrom(0)).toMatchObject({ text: '', nextOffset: 0 })
  })
})


describe('endpoint subprocess settlement', () => {
  it('reports an unobservable range when the helper refuses the termination', async () => {
    const { runtime, endpoint } = await harness({
      stallStreams: true,
      kill: () => ({ kind: 'refused', error: new EndpointExecutionError('unknown handle', 'ENDPOINT_KILL_FAILED') }),
    })
    const handle = runtime.spawn(spec())
    await vi.waitFor(() => { expect(endpoint.session.reads).toBeGreaterThan(0) })
    handle.terminate()
    await expect(handle.done).rejects.toMatchObject({ code: 'ENDPOINT_KILL_FAILED' })
    await expect(handle.waitForExit()).rejects.toThrow(/refused the termination request/u)
  })

  it('returns false when the caller signal aborted before the wait', async () => {
    const { runtime, endpoint } = await harness({ stallStreams: true })
    const handle = runtime.spawn(spec())
    await vi.waitFor(() => { expect(endpoint.session.reads).toBeGreaterThan(0) })
    const controller = new AbortController()
    controller.abort()
    await expect(handle.waitForExit(controller.signal)).resolves.toBe(false)
    handle.terminate()
  })

  it('does nothing when termination arrives after settlement', async () => {
    const { runtime, endpoint } = await harness({ stdout: ['done\n'] })
    const handle = runtime.spawn(spec())
    await handle.done
    handle.terminate()
    expect(endpoint.session.kills).toEqual([])
  })

  it('ignores a connection end reported after the exit', async () => {
    const { runtime, endpoint } = await harness({ stdout: [] })
    const handle = runtime.spawn(spec())
    await handle.done
    endpoint.session.disconnect()
    await expect(handle.done).resolves.toEqual({ exitCode: 0, signal: null })
  })

  it('settles without draining when both streams are piped', async () => {
    const { runtime } = await harness({ exitOnSpawn: true })
    const handle = runtime.spawn(spec({ stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' } }))
    await expect(handle.done).resolves.toEqual({ exitCode: 0, signal: null })
  })

  it('fails a piped stream when the connection ends mid-read', async () => {
    const { runtime, endpoint } = await harness({ stallStreams: true, exit: { code: 0 } })
    const handle = runtime.spawn(spec({ stdio: { stdin: 'ignore', stdout: 'pipe', stderr: { maxBytes: 64 } } }))
    const reading = (async () => {
      for await (const _chunk of handle.stdout as AsyncIterable<Buffer>) { /* drain */ }
    })()
    await vi.waitFor(() => { expect(endpoint.session.reads).toBeGreaterThan(0) })
    endpoint.session.disconnect()
    await expect(reading).rejects.toThrow(/connection closed/u)
    await expect(handle.done).rejects.toBeInstanceOf(EndpointExecutionError)
  })

  it('writes a spill file when a collected stream asks for one', async () => {
    const { runtime } = await harness({ stdout: ['aaaa', 'bbbb'] })
    const handle = runtime.spawn(spec({
      stdio: { stdin: 'ignore', stdout: { maxBytes: 4, spill: { maxBytes: 1_024 } }, stderr: { maxBytes: 64 } },
    }))
    await handle.done
    const read = handle.collected.stdout?.readFrom(0)
    expect(read?.lossy).toBe(true)
    expect(read?.spillPath).toMatch(/stdout\.log$/u)
  })
})

describe('endpoint subprocess connection failures', () => {
  it('reports a connection failure raised by the service', async () => {
    const failure = new EndpointExecutionError('no channel', 'ENDPOINT_CLOSED')
    const { runtime } = await harness({ connectFailure: failure })
    await expect(runtime.resolveExecutable('rg')).rejects.toBe(failure)
  })

  it('converts a foreign rejection into an Error', async () => {
    const { runtime } = await harness({ connectFailure: 'connection refused' })
    await expect(runtime.resolveExecutable('rg')).rejects.toThrow('connection refused')
  })

  it('reports the caller cancellation reason when the signal aborted', async () => {
    const { runtime } = await harness({ connectFailure: new Error('no channel') })
    const controller = new AbortController()
    const reason = new Error('caller gave up')
    controller.abort(reason)
    await expect(runtime.resolveExecutable('rg', undefined, controller.signal)).rejects.toBe(reason)
  })

  it('refuses work after disposal with the closed code', async () => {
    const { ctx, runtime } = await harness()
    await ctx.fiber.dispose()
    await expect(runtime.resolveExecutable('rg')).rejects.toMatchObject({ code: 'ENDPOINT_CLOSED' })
    await expect(runtime.terminalEnvironment()).rejects.toMatchObject({ code: 'ENDPOINT_CLOSED' })
  })
})

describe('endpoint subprocess configuration', () => {
  it('rejects an unusable drain grace at load', async () => {
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await ctx.plugin(connectionPlugin(new FakeEndpoint()))
    await expect(ctx.plugin(EndpointSubprocessRuntime, { graceMs: 0 })).rejects.toThrow(/graceMs must be a positive integer/u)
  })
})

describe('endpoint subprocess validation', () => {
  it('rejects interactive standard input', async () => {
    const { runtime } = await harness()
    const error = thrown(() => runtime.spawn(spec({ stdio: { stdin: 'pipe', stdout: { maxBytes: 64 }, stderr: { maxBytes: 64 } } })))
    expect(error).toBeInstanceOf(SubprocessError)
    expect(error).toMatchObject({ code: 'SUBPROCESS_SPAWN_FAILED' })
  })

  it('rejects a separate control channel', async () => {
    const { runtime } = await harness()
    const error = thrown(() => runtime.spawn(spec({
      stdio: { stdin: 'ignore', stdout: { maxBytes: 64 }, stderr: { maxBytes: 64 }, control: 'pipe' },
    })))
    expect(error).toBeInstanceOf(SubprocessError)
    expect(error).toMatchObject({ code: 'SUBPROCESS_SPAWN_FAILED' })
  })

  it('rejects an empty program', async () => {
    const { runtime } = await harness()
    expect(thrown(() => runtime.spawn(spec({ argv: [] })))).toMatchObject({ code: 'SUBPROCESS_INVALID_ARGV' })
  })

  it('rejects a pre-aborted spawn synchronously with a cancellation error', async () => {
    const { runtime } = await harness()
    const controller = new AbortController()
    controller.abort()
    expect(() => runtime.spawn(spec({ signal: controller.signal }))).toThrow(/aborted before spawn/u)
  })

  it('rejects an unusable grace', async () => {
    const { runtime } = await harness()
    expect(() => runtime.spawn(spec({ graceMs: 0 }))).toThrow(/graceMs must be a positive finite number/u)
  })
})

describe('endpoint subprocess facts', () => {
  it('resolves an executable through the helper', async () => {
    const { runtime, endpoint } = await harness({
      call: () => ({ ok: true, value: { path: 'C:\\tools\\rg.exe' } }),
    })
    await expect(runtime.resolveExecutable('rg', { PATH: 'C:\\tools' })).resolves.toBe('C:\\tools\\rg.exe')
    expect(endpoint.session.calls[0]).toEqual({ op: 'subprocess.resolve-executable', command: 'rg', env: { PATH: 'C:\\tools' } })
  })

  it('maps a failed lookup onto the seam failure', async () => {
    const { runtime } = await harness({
      call: () => ({ ok: false, code: 'SUBPROCESS_EXECUTABLE_NOT_FOUND', message: 'not on PATH' }),
    })
    await expect(runtime.resolveExecutable('rg')).rejects.toBeInstanceOf(SubprocessExecutableNotFoundError)
  })

  it('maps an invalid relative command onto the seam code', async () => {
    const { runtime } = await harness({
      call: () => ({ ok: false, code: 'SUBPROCESS_INVALID_ARGV', message: 'relative path' }),
    })
    await expect(runtime.resolveExecutable('sub/rg')).rejects.toMatchObject({ code: 'SUBPROCESS_INVALID_ARGV' })
  })

  it('rejects a malformed lookup answer', async () => {
    const { runtime } = await harness({ call: () => ({ ok: true, value: { path: '' } }) })
    await expect(runtime.resolveExecutable('rg')).rejects.toMatchObject({ code: 'ENDPOINT_PROTOCOL' })
  })

  it('reports the helper platform as the seam environment', async () => {
    const { runtime } = await harness({ call: () => ({ ok: true, value: { platform: 'windows', defaultShell: 'pwsh' } }) })
    await expect(runtime.terminalEnvironment()).resolves.toEqual({ platform: 'windows', defaultShell: 'pwsh' })
  })

  it('rejects malformed environment facts', async () => {
    const { runtime } = await harness({ call: () => ({ ok: true, value: { platform: 'beos' } }) })
    await expect(runtime.terminalEnvironment()).rejects.toMatchObject({ code: 'ENDPOINT_PROTOCOL' })
  })

  it('rejects terminal allocation with the seam pty code', async () => {
    const { runtime } = await harness()
    const request = { argv: ['pwsh'], cwd: 'C:\\work', rows: 24, cols: 80, terminalType: 'xterm-256color', graceMs: 50 }
    await expect(runtime.spawnTerminal(request)).rejects.toBeInstanceOf(SubprocessError)
    await expect(runtime.spawnTerminal(request)).rejects.toMatchObject({ code: 'SUBPROCESS_PTY_UNAVAILABLE' })
  })
})

describe('endpoint subprocess disposal', () => {
  it('terminates every live process and awaits its range', async () => {
    const { ctx, runtime, endpoint } = await harness({ stallStreams: true })
    runtime.spawn(spec())
    await vi.waitFor(() => { expect(endpoint.session.reads).toBeGreaterThan(0) })
    await ctx.fiber.dispose()
    expect(endpoint.session.kills).toEqual([1])
  })

  it('refuses new work after disposal', async () => {
    const { ctx, runtime } = await harness()
    await ctx.fiber.dispose()
    expect(() => runtime.spawn(spec())).toThrow(/disposed/u)
  })
})

describe('endpoint subprocess cancellation paths', () => {
  it('terminates the process when the caller signal aborts after publication', async () => {
    const { runtime, endpoint } = await harness({ stallStreams: true })
    const controller = new AbortController()
    const handle = runtime.spawn(spec({ signal: controller.signal }))
    await vi.waitFor(() => { expect(endpoint.session.reads).toBeGreaterThan(0) })
    controller.abort()
    await expect(handle.done).resolves.toEqual({ exitCode: 0, signal: null })
    expect(endpoint.session.kills).toEqual([1])
  })

  it('rejects a spawn terminated before its connection opened', async () => {
    const { runtime } = await harness({ stallStreams: true })
    const handle = runtime.spawn(spec())
    handle.terminate()
    await expect(handle.done).rejects.toThrow(/terminated before its connection opened/u)
  })

  it('reports a spawn connection failure as the process failure', async () => {
    const failure = new EndpointExecutionError('no channel', 'ENDPOINT_CLOSED')
    const { runtime } = await harness({ connectFailure: failure })
    const handle = runtime.spawn(spec())
    await expect(handle.done).rejects.toBe(failure)
    await expect(handle.waitForExit()).resolves.toBe(true)
  })

  it('converts a foreign spawn connection failure into an Error', async () => {
    const { runtime } = await harness({ connectFailure: 'socket closed' })
    const handle = runtime.spawn(spec())
    await expect(handle.done).rejects.toThrow('socket closed')
  })

  it('kills nothing when a cancelled spawn is refused instead', async () => {
    let release: (answer: SpawnAnswer) => void = () => {}
    const inFlight = new Promise<SpawnAnswer>((resolve) => { release = resolve })
    const { runtime, endpoint } = await harness({ spawn: () => inFlight })
    const handle = runtime.spawn(spec())
    await vi.waitFor(() => { expect(endpoint.session.spawns).toHaveLength(1) })
    handle.terminate()
    release({ kind: 'refused', error: new EndpointExecutionError('late refusal', 'ENDPOINT_SPAWN_FAILED') })
    await expect(handle.done).rejects.toThrow(/terminated before its process started/u)
    expect(endpoint.session.kills).toEqual([])
  })

  it('stops waiting when the caller signal aborts during waitForExit', async () => {
    const { runtime, endpoint } = await harness({ stallStreams: true })
    const handle = runtime.spawn(spec())
    await vi.waitFor(() => { expect(endpoint.session.reads).toBeGreaterThan(0) })
    const controller = new AbortController()
    const waiting = handle.waitForExit(controller.signal)
    controller.abort()
    await expect(waiting).resolves.toBe(false)
    handle.terminate()
  })

  it('reports an abort reason that is not an Error', async () => {
    const { runtime } = await harness({ connectFailure: new Error('no channel') })
    const controller = new AbortController()
    controller.abort('plain reason')
    await expect(runtime.resolveExecutable('rg', undefined, controller.signal))
      .rejects.toThrow('the endpoint request was aborted')
  })

  it('re-emits an inherited standard-output stream on the host stream', async () => {
    const writes: string[] = []
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
      return true
    }))
    try {
      const { runtime } = await harness({ stdout: ['progress\n'] })
      const handle = runtime.spawn(spec({ stdio: { stdin: 'ignore', stdout: 'inherit', stderr: { maxBytes: 64 } } }))
      await handle.done
    } finally {
      spy.mockRestore()
    }
    expect(writes.join('')).toBe('progress\n')
  })

  it('reports a signal-only exit with no exit code', async () => {
    const { runtime } = await harness({ stdout: [], exit: { signal: 'SIGTERM' } })
    const handle = runtime.spawn(spec())
    await expect(handle.done).resolves.toEqual({ exitCode: null, signal: 'SIGTERM' })
  })

  it('names a failed connection in the process failure', async () => {
    const { runtime, endpoint } = await harness({ stallStreams: true })
    const handle = runtime.spawn(spec())
    await vi.waitFor(() => { expect(endpoint.session.reads).toBeGreaterThan(0) })
    endpoint.session.disconnect(new Error('tls reset'))
    await expect(handle.done).rejects.toThrow(/connection failed before the process reported an outcome: tls reset/u)
  })
})

describe('endpoint subprocess fact failures', () => {
  it('maps an unrecognized helper lookup failure onto the protocol code', async () => {
    const { runtime } = await harness({ call: () => ({ ok: false, code: 'SOMETHING_ELSE', message: 'helper broke' }) })
    await expect(runtime.resolveExecutable('rg')).rejects.toMatchObject({ code: 'ENDPOINT_PROTOCOL' })
  })

  it('reports a helper that cannot answer the environment request', async () => {
    const { runtime } = await harness({ call: () => ({ ok: false, code: undefined, message: 'unsupported' }) })
    await expect(runtime.terminalEnvironment()).rejects.toMatchObject({ code: 'ENDPOINT_PROTOCOL' })
  })

  it('omits the default shell when the helper reports none', async () => {
    const { runtime } = await harness({ call: () => ({ ok: true, value: { platform: 'posix' } }) })
    await expect(runtime.terminalEnvironment()).resolves.toEqual({ platform: 'posix' })
  })

  it('converts a rejected extension request into an Error', async () => {
    const { runtime } = await harness({ callFailure: 'helper disconnected' })
    await expect(runtime.resolveExecutable('rg')).rejects.toThrow('helper disconnected')
  })
})
