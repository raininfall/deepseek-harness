/**
 * Provider behavior over the real endpoint channel: spawn framing, the consuming output cursor,
 * deadline and abort classification, refused spawns and spawns without a handle, kill, lost
 * connections, protocol violations, and teardown. Each test scripts the helper's answers, so the
 * transport and request correlation are real while the remote process is deterministic.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createServer, type Socket } from 'node:net'
import { ENCODING_PREAMBLE } from '@deepseek-ai/dsh-pwsh-local'
import { EndpointConnection } from '@deepseek-ai/dsh-endpoint'
import type { ShellExecRequest, ShellExecution, ShellRunResult } from '@deepseek-ai/dsh-shell'
import {
  OUTPUT_STREAM_STDERR,
  OUTPUT_STREAM_STDOUT,
  splitCommandLine,
  type OutputStream,
} from '@deepseek-ai/dsh-windows-endpoint'
import { assertServiceableConfig } from '../src/config.ts'
import { PwshEndpointExecutor, type Config } from '../src/index.ts'
import {
  scriptStreams,
  startScriptedEndpoint,
  TEST_SECRET,
  wireHandle,
  type ScriptedEndpoint,
  type ScriptedRequest,
} from './fixtures/scripted-endpoint.ts'

/** Working directory every scripted command runs in; the remote machine resolves it on its own. */
const WORKDIR = 'C:\\work'

/** Render the stream selector of one pull request. */
function streamOf(request: ScriptedRequest): OutputStream {
  return request.stream === OUTPUT_STREAM_STDERR ? OUTPUT_STREAM_STDERR : OUTPUT_STREAM_STDOUT
}

/** One harnessed executor and the scripted helper it talks to. */
interface Harness {
  readonly ctx: Context
  readonly executor: PwshEndpointExecutor
  readonly endpoint: ScriptedEndpoint
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  const owned = cleanups.splice(0)
  for (const cleanup of owned.reverse()) await cleanup()
})

describe('execution location', () => {
  it('reports commands as running in a remote execution world', async () => {
    const { executor } = await harness()
    expect(executor.executionLocation).toBe('remote')
  })
})

/** Executor configuration overrides a test may set. */
type TestConfig = {
  readonly cwd?: string
  readonly timeoutMs?: number
  readonly maxOutputBytes?: number
  readonly maxSpillBytes?: number
  readonly graceMs?: number
  readonly pwshPath?: string
  readonly connectTimeoutMs?: number
}

/**
 * Start a scripted endpoint and one loaded executor.
 * @param config - executor configuration overrides.
 * @param existing - endpoint to reuse instead of starting one.
 * @returns the executor and its scripted helper.
 */
async function harness(config: TestConfig = {}, existing?: ScriptedEndpoint): Promise<Harness> {
  const endpoint = existing ?? await startScriptedEndpoint()
  const ctx = new Context()
  cleanups.push(async () => { await ctx.fiber.dispose() })
  cleanups.push(async () => { await endpoint.close() })
  const { connectTimeoutMs = 2_000, ...executorConfig } = config
  await ctx.plugin(EndpointConnection, {
    host: '127.0.0.1',
    port: endpoint.port,
    secret: TEST_SECRET,
    connectTimeoutMs,
  })
  await ctx.plugin(PwshEndpointExecutor, {
    cwd: WORKDIR,
    timeoutMs: 5_000,
    maxTimeoutMs: 10_000,
    maxOutputBytes: 4_096,
    maxSpillBytes: 65_536,
    graceMs: 100,
    pwshPath: 'pwsh',
    ...executorConfig,
  })
  return { ctx, executor: ctx.shell as PwshEndpointExecutor, endpoint }
}

/**
 * Resolve and execute one request.
 * @param executor - provider under test.
 * @param request - caller request fields.
 * @returns the published execution.
 */
async function start(executor: PwshEndpointExecutor, request: ShellExecRequest): Promise<ShellExecution> {
  return executor.execute(executor.resolve(request))
}

/**
 * Resolve, execute, and project one request.
 * @param executor - provider under test.
 * @param request - caller request fields.
 * @returns the settled foreground result.
 */
async function run(executor: PwshEndpointExecutor, request: ShellExecRequest): Promise<ShellRunResult> {
  return (await start(executor, request)).result()
}

/**
 * Answer one process's output with its end and report the exit.
 * @param endpoint - endpoint answering the provider.
 * @param handle - process handle the helper published.
 * @param exit - exit facts to report.
 */
function streamEnd(
  endpoint: ScriptedEndpoint,
  handle: number,
  exit: { readonly code?: number; readonly signal?: string } = { code: 0 },
): void {
  endpoint.handler = (request, self) => {
    if (request.op === 'spawn') {
      self.respond(request.id, { ok: true, handle })
      return
    }
    if (request.op === 'read-stream') {
      self.send({ type: 'stream', handle: wireHandle(handle), stream: streamOf(request), eof: true, payload: Buffer.alloc(0) })
      return
    }
    if (request.op !== 'kill') return
    self.respond(request.id, { ok: true })
    self.send({ type: 'exit', result: { handle: wireHandle(handle), ...exit } })
  }
}

describe('spawn framing and foreground results', () => {
  it('sends the composed invocation and reports its split output', async () => {
    const { executor, endpoint } = await harness()
    scriptStreams(endpoint, { handle: 7, stdout: ['hello\r\n'], stderr: ['warn\r\n'] })
    const result = await run(executor, { command: 'Write-Output hello' })
    expect(result).toMatchObject({ exitCode: 0, timedOut: false, aborted: false, timeoutMs: 5_000 })
    expect(result.stdout).toEqual({ text: 'hello\r\n', truncated: false })
    expect(result.stderr.text).toBe('warn\r\n')
    const spawn = endpoint.requests.find(request => request.op === 'spawn')
    expect(spawn?.cwd).toBe(WORKDIR)
    expect(spawn?.env).toMatchObject({ NO_COLOR: '1', PAGER: 'cat', GIT_PAGER: 'cat' })
    expect(spawn?.stdin).toBeNull()
    expect(splitCommandLine(spawn?.commandLine ?? '')).toEqual({
      program: 'pwsh',
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `${ENCODING_PREAMBLE}Write-Output hello`],
    })
  })

  it('carries the caller environment, managed facts, and standard input', async () => {
    const { executor, endpoint } = await harness({ pwshPath: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' })
    scriptStreams(endpoint, { handle: 1 })
    await run(executor, {
      command: 'Get-ChildItem',
      env: { CUSTOM: 'value' },
      dshEnv: { DSH_HOME: 'C:\\dsh' },
      stdin: 'input',
    })
    const spawn = endpoint.requests.find(request => request.op === 'spawn')
    expect(spawn?.env).toMatchObject({ NO_COLOR: '1', CUSTOM: 'value', DSH_HOME: 'C:\\dsh' })
    expect(spawn?.stdin).toBe(Buffer.from('input').toString('base64'))
    expect(splitCommandLine(spawn?.commandLine ?? '').program).toBe('C:\\Program Files\\PowerShell\\7\\pwsh.exe')
  })

  it('classifies a nonzero exit without rejecting the result', async () => {
    const { executor, endpoint } = await harness()
    scriptStreams(endpoint, { handle: 2, stderr: ['bad\r\n'], exit: { code: 3 } })
    const result = await run(executor, { command: 'exit 3' })
    expect(result.exitCode).toBe(3)
    expect(result.signal).toBeNull()
    expect(result.timedOut).toBe(false)
    expect(result.stderr.text).toBe('bad\r\n')
  })

  it('consumes background output once and merges stderr under its section', async () => {
    const { executor, endpoint } = await harness()
    scriptStreams(endpoint, { handle: 3, stdout: ['first\r\n', 'second\r\n'], stderr: ['oops\r\n'] })
    const execution = await start(executor, { command: 'Get-Content x', onExpiry: 'none' })
    let all = ''
    await expect.poll(() => {
      all += execution.readOutput().delta
      return all
    }).toContain('second')
    all += execution.readOutput().delta
    await execution.done
    all += execution.readOutput().delta
    expect(all).toContain('first\r\n')
    expect(all).toContain('[stderr]\noops\r\n')
    expect(all.split('first').length - 1).toBe(1)
    expect(execution.readOutput()).toEqual({ delta: '', lossy: false })
  })

  it('reports lossy reads and the spill path when the in-memory cap overflows', async () => {
    const { executor, endpoint } = await harness({ maxOutputBytes: 4, maxSpillBytes: 1_024 })
    scriptStreams(endpoint, { handle: 4, stdout: ['abcdefgh'] })
    const result = await run(executor, { command: 'Write-Output abcdefgh' })
    expect(result.stdout.text).toBe('efgh')
    expect(result.stdout.truncated).toBe(true)
    expect(result.stdout.spillPath).toBeTypeOf('string')
  })

  it('publishes both streams through the observed readers after settlement', async () => {
    const { executor, endpoint } = await harness()
    scriptStreams(endpoint, { handle: 5, stdout: ['out\r\n'], stderr: ['err\r\n'] })
    const execution = await start(executor, { command: 'Get-Thing' })
    await execution.done
    expect(execution.observed.stdout.readFrom(0).text).toBe('out\r\n')
    expect(execution.observed.stderr.readFrom(0).text).toBe('err\r\n')
  })

  it('marks a stderr-only background read without a leading blank line', async () => {
    const { executor, endpoint } = await harness()
    scriptStreams(endpoint, { handle: 6, stderr: ['only error\r\n'] })
    const execution = await start(executor, { command: 'Get-Thing', onExpiry: 'none' })
    let all = ''
    await expect.poll(() => {
      all += execution.readOutput().delta
      return all
    }).toContain('only error')
    expect(all).toBe('[stderr]\nonly error\r\n')
  })

  it('reports the spill path of the stream that overflowed', async () => {
    const { executor, endpoint } = await harness({ maxOutputBytes: 4, maxSpillBytes: 1_024 })
    scriptStreams(endpoint, { handle: 8, stdout: ['abcdefgh'], stderr: ['ijklmnop'] })
    const execution = await start(executor, { command: 'x', onExpiry: 'none' })
    await execution.done
    const read = execution.readOutput()
    expect(read).toMatchObject({ lossy: true })
    expect(read.stdoutSpillPath).toBeTypeOf('string')
    expect(read.stderrSpillPath).toBeTypeOf('string')
  })
})

describe('refused and malformed spawns', () => {
  it('settles a refused spawn as killed, notes it once, and rejects only the result', async () => {
    const { executor, endpoint } = await harness()
    endpoint.handler = (request, self) => {
      if (request.op === 'spawn') {
        self.respond(request.id, { ok: false, code: 'SPAWN_FAILED', message: 'pwsh was not found' })
      }
    }
    const execution = await executor.execute(executor.resolve({ command: 'Get-ChildItem' }))
    expect(execution.status).toBe('killed')
    await execution.done
    await expect(execution.result()).rejects.toMatchObject({ code: 'ENDPOINT_SPAWN_FAILED' })
    expect(execution.readOutput().delta).toBe('spawn failed: the Windows helper could not start the process: pwsh was not found')
    expect(execution.observed.stderr.readFrom(0).text).toContain('spawn failed:')
    expect(execution.kill()).toBe(false)
  })

  it('fails the channel when a spawn answer carries no handle', async () => {
    const { executor, endpoint } = await harness()
    endpoint.handler = (request, self) => {
      if (request.op === 'spawn') self.respond(request.id, { ok: true })
    }
    const execution = await executor.execute(executor.resolve({ command: 'Get-ChildItem' }))
    await expect(execution.result()).rejects.toMatchObject({ code: 'ENDPOINT_PROTOCOL' })
    expect(execution.observed.stderr.readFrom(0).text).toContain('spawn without a process handle')
  })
})

describe('termination and deadline classification', () => {
  it('kills a background process and reports its exit', async () => {
    const { executor, endpoint } = await harness()
    streamEnd(endpoint, 11, { code: 1 })
    const execution = await start(executor, { command: 'Start-Sleep 60', onExpiry: 'none' })
    await expect.poll(() => endpoint.requests.some(request => request.op === 'spawn')).toBe(true)
    expect(execution.kill()).toBe(true)
    await execution.done
    const result = await execution.result()
    expect(result).toMatchObject({ exitCode: 1, timedOut: false, aborted: false })
    expect(execution.status).toBe('killed')
    expect(endpoint.requests.some(request => request.op === 'kill' && request.handle === 11)).toBe(true)
    expect(execution.kill()).toBe(false)
  })

  it('settles killed with a note when the helper no longer knows the handle', async () => {
    const { executor, endpoint } = await harness()
    endpoint.handler = (request, self) => {
      if (request.op === 'spawn') {
        self.respond(request.id, { ok: true, handle: 12 })
        return
      }
      if (request.op === 'read-stream') {
        self.send({ type: 'stream', handle: wireHandle(12), stream: streamOf(request), eof: true, payload: Buffer.alloc(0) })
        return
      }
      if (request.op === 'kill') {
        self.respond(request.id, { ok: false, code: 'HANDLE_UNKNOWN', message: 'handle 12 is gone' })
      }
    }
    const execution = await start(executor, { command: 'x', onExpiry: 'none' })
    expect(execution.kill()).toBe(true)
    await execution.done
    expect(execution.status).toBe('killed')
    expect(execution.observed.stderr.readFrom(0).text).toContain('no longer knew the process')
    await expect(execution.result()).resolves.toMatchObject({ exitCode: null, timedOut: false, aborted: false })
  })

  it('kills at the deadline and classifies the settled process timedOut', async () => {
    const { executor, endpoint } = await harness()
    streamEnd(endpoint, 13, { code: 1 })
    const result = await run(executor, { command: 'Start-Sleep 60', timeoutMs: 200 })
    expect(result).toMatchObject({ timedOut: true, aborted: false, exitCode: 1 })
    expect(endpoint.requests.some(request => request.op === 'kill' && request.handle === 13)).toBe(true)
  })

  it('kills on the caller signal and classifies the settled process aborted', async () => {
    const { executor, endpoint } = await harness()
    streamEnd(endpoint, 14, { code: 1 })
    const controller = new AbortController()
    const execution = await start(executor, { command: 'Start-Sleep 60', signal: controller.signal })
    await expect.poll(() => endpoint.requests.some(request => request.op === 'spawn')).toBe(true)
    controller.abort(new Error('stopped by the caller'))
    await execution.done
    expect(await execution.result()).toMatchObject({ timedOut: false, aborted: true, exitCode: 1 })
  })

  it('returns a settled timedOut handle when the spawn round trip outlives the deadline', async () => {
    const { executor, endpoint } = await harness()
    endpoint.handler = () => {}
    const execution = await executor.execute(executor.resolve({ command: 'x', timeoutMs: 50 }))
    expect(execution.status).toBe('killed')
    expect(await execution.result()).toMatchObject({ exitCode: null, timedOut: true, aborted: false, stdout: { text: '' } })
    const spawn = endpoint.requests.find(request => request.op === 'spawn')
    expect(spawn).toBeDefined()
    endpoint.respond(spawn?.id ?? 0, { ok: true, handle: 21 })
    await expect.poll(() => endpoint.requests.some(request => request.op === 'kill' && request.handle === 21)).toBe(true)
  })

  it('rejects when the caller cancels before the process is published', async () => {
    const { executor, endpoint } = await harness()
    endpoint.handler = () => {}
    const controller = new AbortController()
    const pending = executor.execute(executor.resolve({
      command: 'x',
      timeoutMs: 60_000,
      signal: controller.signal,
    }))
    await expect.poll(() => endpoint.requests.some(request => request.op === 'spawn')).toBe(true)
    controller.abort(new Error('cancelled during spawn'))
    await expect(pending).rejects.toThrow('cancelled during spawn')
  })

  it('rejects a request that was already cancelled', async () => {
    const { executor } = await harness()
    const controller = new AbortController()
    controller.abort(new Error('already cancelled'))
    await expect(executor.execute(executor.resolve({ command: 'x', signal: controller.signal })))
      .rejects.toThrow('already cancelled')
  })

  it('rejects with the signal reason during the connection handshake', async () => {
    const { executor } = await harness()
    const controller = new AbortController()
    const pending = executor.execute(executor.resolve({ command: 'x', signal: controller.signal }))
    controller.abort(new Error('stopped during the handshake'))
    await expect(pending).rejects.toThrow('stopped during the handshake')
  })

  it('reports a generic cancellation when the signal reason is not an error', async () => {
    const { executor } = await harness()
    const controller = new AbortController()
    const pending = executor.execute(executor.resolve({ command: 'x', signal: controller.signal }))
    controller.abort('plain text reason')
    await expect(pending).rejects.toThrow('the execution was aborted before its process started')
  })

  it('returns a settled timedOut handle when the connection outlives the deadline', async () => {
    const sockets = new Set<Socket>()
    const silent = createServer((socket) => {
      sockets.add(socket)
      socket.on('close', () => { sockets.delete(socket) })
    })
    await new Promise<void>((resolve) => { silent.listen(0, '127.0.0.1', resolve) })
    const address = silent.address()
    if (address === null || typeof address === 'string') throw new Error('silent server has no TCP port')
    const ctx = new Context()
    cleanups.push(async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => { silent.close(() => { resolve() }) })
    })
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await ctx.plugin(EndpointConnection, {
      host: '127.0.0.1',
      port: address.port,
      secret: TEST_SECRET,
      connectTimeoutMs: 300,
    })
    await ctx.plugin(PwshEndpointExecutor, { cwd: WORKDIR, timeoutMs: 100 })
    const executor = ctx.shell as PwshEndpointExecutor
    const execution = await executor.execute(executor.resolve({ command: 'x' }))
    expect(execution.observed.stdout.readFrom(0)).toEqual({ text: '', nextOffset: 0, lossy: false })
    expect(execution.readOutput().delta).toBe('')
    expect(execution.readOutput().delta).toBe('')
    expect(await execution.result()).toMatchObject({ exitCode: null, timedOut: true, aborted: false })
  })

  it('does not terminate a process whose exit already arrived', async () => {
    const { executor, endpoint } = await harness({ graceMs: 200 })
    endpoint.handler = (request, self) => {
      if (request.op === 'spawn') {
        self.respond(request.id, { ok: true, handle: 71 })
        self.send({ type: 'exit', result: { handle: wireHandle(71), code: 0 } })
      }
      // No pull answer: the drain waits out the grace period, and the deadline fires meanwhile.
    }
    const execution = await executor.execute(executor.resolve({ command: 'x', timeoutMs: 50 }))
    await execution.done
    expect(execution.status).toBe('killed')
    expect(await execution.result()).toMatchObject({ timedOut: true, exitCode: 0 })
    expect(endpoint.requests.some(request => request.op === 'kill')).toBe(false)
  })

  it('drops a payload that arrives after the drain bound sealed the collectors', async () => {
    const { executor, endpoint } = await harness({ graceMs: 20, maxOutputBytes: 8 })
    // Every pull stays unanswered, as a pipe a breakaway survivor still holds open.
    endpoint.handler = (request, self) => {
      if (request.op === 'spawn') self.respond(request.id, { ok: true, handle: 72 })
    }
    const execution = await start(executor, { command: 'x', onExpiry: 'none' })
    await expect.poll(() => endpoint.requests.some(request => request.op === 'read-stream')).toBe(true)
    endpoint.send({ type: 'exit', result: { handle: wireHandle(72), code: 0 } })
    await execution.done
    // The helper finally answers a pull the drain had already given up on.
    endpoint.send({
      type: 'stream',
      handle: wireHandle(72),
      stream: OUTPUT_STREAM_STDOUT,
      eof: false,
      payload: Buffer.from('late\r\n', 'utf8'),
    })
    await new Promise((resolve) => { setTimeout(resolve, 50) })
    expect(execution.readOutput().delta).toBe('')
  })
})

describe('lost connections', () => {
  it('settles a running process as killed with a stage-neutral note', async () => {
    const { executor, endpoint } = await harness()
    endpoint.handler = (request, self) => {
      if (request.op === 'spawn') {
        self.respond(request.id, { ok: true, handle: 31 })
        return
      }
      if (request.op === 'read-stream') self.destroy(new Error('link down'))
    }
    const execution = await start(executor, { command: 'Invoke-WebRequest', onExpiry: 'none' })
    await execution.done
    expect(execution.status).toBe('killed')
    const result = await execution.result()
    expect(result).toMatchObject({ exitCode: null, timedOut: false, aborted: false })
    // The peer's destroy reaches the host as a socket error or a clean close; either wording is the
    // same stage-neutral note.
    expect(result.stderr.text).toContain('before the process reported an outcome')
  })

  it('settles killed when the helper ends the connection gracefully before an exit', async () => {
    const { executor, endpoint } = await harness()
    endpoint.handler = (request, self) => {
      if (request.op === 'spawn') {
        self.respond(request.id, { ok: true, handle: 32 })
        return
      }
      if (request.op === 'read-stream') void self.close()
    }
    const execution = await start(executor, { command: 'x', onExpiry: 'none' })
    await execution.done
    expect(await execution.result()).toMatchObject({ exitCode: null, timedOut: false })
    expect(execution.observed.stderr.readFrom(0).text).toContain('before the process reported an outcome')
  })

  it('rejects the result when the connection ends before the spawn answer', async () => {
    const { executor, endpoint } = await harness()
    endpoint.handler = (request, self) => {
      if (request.op === 'spawn') self.destroy(new Error('link down during spawn'))
    }
    const execution = await executor.execute(executor.resolve({ command: 'x' }))
    await execution.done
    await expect(execution.result()).rejects.toMatchObject({ code: 'ENDPOINT_CLOSED' })
  })

  it('reconnects for a later command instead of replaying the lost one', async () => {
    const { executor, endpoint } = await harness()
    let attempts = 0
    endpoint.handler = (request, self) => {
      if (request.op === 'spawn') {
        attempts += 1
        self.respond(request.id, { ok: true, handle: attempts })
        return
      }
      if (request.op === 'kill') {
        self.respond(request.id, { ok: true })
        return
      }
      if (request.op !== 'read-stream') return
      if (attempts === 1) {
        self.destroy(new Error('link down'))
        return
      }
      self.send({ type: 'stream', handle: wireHandle(2), stream: streamOf(request), eof: true, payload: Buffer.alloc(0) })
      self.send({ type: 'exit', result: { handle: wireHandle(2), code: 0 } })
    }
    const first = await start(executor, { command: 'x', onExpiry: 'none' })
    await first.done
    expect(first.status).toBe('killed')
    const second = await run(executor, { command: 'y' })
    expect(second.exitCode).toBe(0)
    expect(endpoint.requests.filter(request => request.op === 'spawn')).toHaveLength(2)
  })

  it('bounds the drain of output still buffered remotely after an exit', async () => {
    const { executor, endpoint } = await harness()
    const answered = new Set<number>()
    endpoint.handler = (request, self) => {
      if (request.op === 'spawn') {
        self.respond(request.id, { ok: true, handle: 41 })
        self.send({ type: 'exit', result: { handle: wireHandle(41), code: 0 } })
        return
      }
      if (request.op !== 'read-stream') return
      const stream = streamOf(request)
      if (answered.has(stream)) return
      answered.add(stream)
      // One chunk, then a stream that never ends: the exit must still settle the handle.
      self.send({ type: 'stream', handle: wireHandle(41), stream, eof: false, payload: Buffer.from('tail\r\n') })
    }
    const execution = await start(executor, { command: 'x', onExpiry: 'none' })
    await execution.done
    expect(execution.status).toBe('completed')
    expect((await execution.result()).stdout.text).toBe('tail\r\n')
  })

  it('fails on a stream frame no pull awaits', async () => {
    const { executor, endpoint } = await harness()
    endpoint.handler = (request, self) => {
      if (request.op === 'spawn') {
        self.respond(request.id, { ok: true, handle: 51 })
        self.send({ type: 'stream', handle: wireHandle(77), stream: OUTPUT_STREAM_STDOUT, eof: true, payload: Buffer.alloc(0) })
      }
    }
    const execution = await start(executor, { command: 'x', onExpiry: 'none' })
    await execution.done
    expect(execution.status).toBe('killed')
    expect(execution.observed.stderr.readFrom(0).text).toContain('with no pull outstanding')
  })

  it('fails on a host request the helper should never send', async () => {
    const { executor, endpoint } = await harness()
    endpoint.handler = (request, self) => {
      if (request.op === 'spawn') {
        self.respond(request.id, { ok: true, handle: 52 })
        self.send({ type: 'request', payload: { id: 1, op: 'spawn', commandLine: 'x' } })
      }
    }
    const execution = await start(executor, { command: 'x', onExpiry: 'none' })
    await execution.done
    expect(execution.observed.stderr.readFrom(0).text).toContain('sent a request to its host')
  })

  it('fails on a response no request awaits', async () => {
    const { executor, endpoint } = await harness()
    endpoint.handler = (request, self) => {
      if (request.op === 'spawn') {
        self.respond(request.id, { ok: true, handle: 53 })
        self.respond(9_999, { ok: true })
      }
    }
    const execution = await start(executor, { command: 'x', onExpiry: 'none' })
    await execution.done
    expect(execution.observed.stderr.readFrom(0).text).toContain('which is not outstanding')
  })

  it('ignores an exit for a process the host never published', async () => {
    const { executor, endpoint } = await harness()
    endpoint.handler = (request, self) => {
      if (request.op === 'spawn') {
        self.respond(request.id, { ok: true, handle: 54 })
        self.send({ type: 'exit', result: { handle: wireHandle(90), code: 0 } })
        return
      }
      if (request.op === 'read-stream') {
        self.send({ type: 'stream', handle: wireHandle(54), stream: streamOf(request), eof: true, payload: Buffer.alloc(0) })
        self.send({ type: 'exit', result: { handle: wireHandle(54), code: 0 } })
      }
    }
    const result = await run(executor, { command: 'x' })
    expect(result.exitCode).toBe(0)
  })

  it('fails the channel when the helper refuses an output pull', async () => {
    const { executor, endpoint } = await harness()
    endpoint.handler = (request, self) => {
      if (request.op === 'spawn') {
        self.respond(request.id, { ok: true, handle: 55 })
        return
      }
      if (request.op === 'read-stream') {
        self.respond(request.id, { ok: false, code: 'HANDLE_UNKNOWN', message: 'gone' })
      }
    }
    const execution = await start(executor, { command: 'x', onExpiry: 'none' })
    await execution.done
    expect(execution.observed.stderr.readFrom(0).text).toContain('could not read the process output: gone')
  })

  it('separates a partial stderr note from whatever the command already wrote', async () => {
    for (const partial of ['partial', 'partial\n']) {
      const { executor, endpoint } = await harness()
      let announced = false
      endpoint.handler = (request, self) => {
        if (request.op === 'spawn') {
          self.respond(request.id, { ok: true, handle: 56 })
          return
        }
        if (request.op !== 'read-stream') return
        const stream = streamOf(request)
        if (stream !== OUTPUT_STREAM_STDERR) return
        if (!announced) {
          announced = true
          self.send({ type: 'stream', handle: wireHandle(56), stream, eof: false, payload: Buffer.from(partial) })
          return
        }
        self.destroy(new Error('link down'))
      }
      const execution = await start(executor, { command: 'x', onExpiry: 'none' })
      await execution.done
      expect(execution.observed.stderr.readFrom(0).text).toContain('partial\nthe Windows endpoint connection')
    }
  })

  it('fails the channel when the helper sends a response the primitives do not define', async () => {
    const { executor, endpoint } = await harness()
    endpoint.handler = (request, self) => {
      if (request.op === 'spawn') {
        self.respond(request.id, { ok: 'yes' })
      }
    }
    const execution = await executor.execute(executor.resolve({ command: 'x' }))
    await expect(execution.result()).rejects.toMatchObject({ code: 'ENDPOINT_CLOSED' })
  })
})

describe('connection lifecycle', () => {
  it('reuses one authenticated connection for sequential commands', async () => {
    const { executor, endpoint } = await harness()
    scriptStreams(endpoint, { handle: 1 })
    await run(executor, { command: 'first' })
    scriptStreams(endpoint, { handle: 2 })
    await run(executor, { command: 'second' })
    expect(endpoint.requests.filter(request => request.op === 'spawn')).toHaveLength(2)
    expect(endpoint.connections).toBe(1)
  })

  it('shares one in-flight connection between concurrent commands', async () => {
    const { executor, endpoint } = await harness()
    let next = 100
    endpoint.handler = (request, self) => {
      if (request.op === 'spawn') {
        next += 1
        self.respond(request.id, { ok: true, handle: next })
        return
      }
      if (request.op !== 'read-stream') return
      const handle = request.handle ?? 0
      self.send({ type: 'stream', handle: wireHandle(handle), stream: streamOf(request), eof: true, payload: Buffer.alloc(0) })
      if (request.stream === OUTPUT_STREAM_STDERR) self.send({ type: 'exit', result: { handle: wireHandle(handle), code: 0 } })
    }
    const firstPending = executor.execute(executor.resolve({ command: 'first' }))
    const secondPending = executor.execute(executor.resolve({ command: 'second' }))
    const [first, second] = await Promise.all([firstPending, secondPending])
    await Promise.all([first.done, second.done])
    expect(endpoint.connections).toBe(1)
    expect(endpoint.requests.filter(request => request.op === 'spawn')).toHaveLength(2)
  })

  it('rejects an execution whose connection cannot be authenticated', async () => {
    const closed = await startScriptedEndpoint()
    const { port } = closed
    await closed.close()
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await ctx.plugin(EndpointConnection, {
      host: '127.0.0.1',
      port,
      secret: TEST_SECRET,
      connectTimeoutMs: 500,
    })
    await ctx.plugin(PwshEndpointExecutor, { cwd: WORKDIR })
    const executor = ctx.shell as PwshEndpointExecutor
    await expect(executor.execute(executor.resolve({ command: 'x' }))).rejects.toMatchObject({ code: 'HANDSHAKE' })
  })

  it('rejects a working directory the remote machine cannot resolve, before connecting', async () => {
    const { executor, endpoint } = await harness()
    for (const workdir of ['/tmp/work', 'relative', '', 'C:relative']) {
      await expect(executor.execute(executor.resolve({ command: 'x', workdir })))
        .rejects.toMatchObject({ code: 'ENDPOINT_WORKDIR' })
    }
    expect(endpoint.requests).toHaveLength(0)
  })

  it('terminates live processes and closes the connection on teardown', async () => {
    const { ctx, executor, endpoint } = await harness()
    endpoint.handler = (request, self) => {
      if (request.op === 'spawn') self.respond(request.id, { ok: true, handle: 61 })
    }
    const execution = await start(executor, { command: 'x', onExpiry: 'none' })
    await expect.poll(() => endpoint.requests.some(request => request.op === 'spawn')).toBe(true)
    await ctx.fiber.dispose()
    await execution.done
    expect(execution.status).toBe('killed')
    await expect(endpoint.channelClosed).resolves.toBeUndefined()
  })

  it('rejects an execution whose connection opened while the executor unloaded', async () => {
    const endpoint = await startScriptedEndpoint()
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    cleanups.push(async () => { await endpoint.close() })
    await ctx.plugin(EndpointConnection, {
      host: '127.0.0.1',
      port: endpoint.port,
      secret: TEST_SECRET,
      connectTimeoutMs: 2_000,
    })
    const executorFiber = await ctx.plugin(PwshEndpointExecutor, { cwd: WORKDIR })
    const executor = ctx.shell as PwshEndpointExecutor
    const pending = executor.execute(executor.resolve({ command: 'x' }))
    await executorFiber.dispose()
    await expect(pending).rejects.toMatchObject({ code: 'ENDPOINT_CLOSED' })
  })

  it('kills a process that started while the executor unloaded', async () => {
    const endpoint = await startScriptedEndpoint()
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    cleanups.push(async () => { await endpoint.close() })
    await ctx.plugin(EndpointConnection, {
      host: '127.0.0.1',
      port: endpoint.port,
      secret: TEST_SECRET,
      connectTimeoutMs: 2_000,
    })
    const executorFiber = await ctx.plugin(PwshEndpointExecutor, { cwd: WORKDIR })
    const executor = ctx.shell as PwshEndpointExecutor
    const pending = executor.execute(executor.resolve({ command: 'x' }))
    await expect.poll(() => endpoint.requests.some(request => request.op === 'spawn')).toBe(true)
    const spawn = endpoint.requests.find(request => request.op === 'spawn')
    await executorFiber.dispose()
    if (spawn !== undefined) endpoint.respond(spawn.id, { ok: true, handle: 91 })
    await expect(pending).rejects.toMatchObject({ code: 'ENDPOINT_CLOSED' })
    await expect.poll(() => endpoint.requests.some(request => request.op === 'kill')).toBe(true)
  })

  it('rejects a command after disposal', async () => {
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await ctx.plugin(EndpointConnection, { port: 1, secret: TEST_SECRET })
    await ctx.plugin(PwshEndpointExecutor, { cwd: WORKDIR })
    const executor = ctx.shell as PwshEndpointExecutor
    await ctx.fiber.dispose()
    await expect(executor.execute(executor.resolve({ command: 'x' }))).rejects.toMatchObject({ code: 'ENDPOINT_CLOSED' })
  })

  it('refuses an execution whose connection opened after disposal', async () => {
    const { ctx, executor } = await harness()
    const pending = executor.execute(executor.resolve({ command: 'x' }))
    await ctx.fiber.dispose()
    await expect(pending).rejects.toMatchObject({ code: 'ENDPOINT_CLOSED' })
  })
})

describe('configuration validation', () => {
  /**
   * Build one stand-in config with live budget slots.
   * @param overrides - fields to replace.
   * @returns the config the validator reads.
   */
  function config(overrides: Partial<Config> = {}): Config {
    const live = <T>(value: T) => ({ get: () => value })
    return {
      cwd: live(WORKDIR),
      timeoutMs: live(5_000),
      maxTimeoutMs: live(10_000),
      maxOutputBytes: live(1_024),
      maxSpillBytes: live(4_096),
      graceMs: live(100),
      pwshPath: live('pwsh'),
      ...overrides,
    }
  }

  const positive = [
    ['timeoutMs', config({ timeoutMs: { get: () => 0 } })],
    ['maxTimeoutMs', config({ maxTimeoutMs: { get: () => -1 } })],
    ['maxOutputBytes', config({ maxOutputBytes: { get: () => Number.NaN } })],
    ['maxSpillBytes', config({ maxSpillBytes: { get: () => Number.POSITIVE_INFINITY } })],
    ['graceMs', config({ graceMs: { get: () => 0 } })],
  ] as const

  it.each(positive)('rejects a non-positive %s', (_field, invalid) => {
    expect(() => { assertServiceableConfig(invalid) }).toThrow('must be a positive finite number')
  })

  it('rejects a budget larger than one Node timer', () => {
    expect(() => { assertServiceableConfig(config({ graceMs: { get: () => 2_147_483_648 } })) })
      .toThrow('graceMs must be no greater than')
    expect(() => { assertServiceableConfig(config()) }).not.toThrow()
  })
})
