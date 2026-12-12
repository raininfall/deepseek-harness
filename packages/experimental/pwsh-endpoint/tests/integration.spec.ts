/**
 * End-to-end provider behavior against the real endpoint helper and TLS channel.
 *
 * The helper runs on this machine, so its Win32 Job host is replaced with a local process-group stub;
 * the child it starts is a Node process standing in for `pwsh`, mapped from the exact command text
 * the provider composed. Everything between them — quoting, framing, the pull buffers, exit
 * reporting, and connection-loss process death — is the shipping implementation.
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { EndpointConnection } from '@deepseek-ai/dsh-endpoint'
import { ENCODING_PREAMBLE } from '@deepseek-ai/dsh-pwsh-local'
import {
  attachEndpointHelper,
  listenEndpointServer,
  type EndpointServer,
  type EndpointJobHost,
  type JobHandle,
} from '@deepseek-ai/dsh-windows-endpoint'
import { PwshEndpointExecutor } from '../src/index.ts'
import { TEST_SECRET } from './fixtures/scripted-endpoint.ts'

/** Working directory the provider composes; the stand-in child runs in a real local directory. */
const WORKDIR = 'C:\\work'

/** Brand one stand-in Job handle. */
const jobHandle = (value: number): JobHandle => BigInt(value) as JobHandle

/** One child the stand-in helper started. */
interface StartedChild {
  readonly child: ChildProcess
  readonly program: string
  readonly args: readonly string[]
  readonly options: SpawnOptions
}

/** The Job host stand-in: it kills the child it assigned, which is the tree on POSIX here. */
class LocalJobs implements EndpointJobHost {
  private readonly processes = new Map<JobHandle, number>()
  private next = 0

  create(): JobHandle {
    this.next += 1
    return jobHandle(this.next)
  }

  assign(job: JobHandle, pid: number): void {
    this.processes.set(job, pid)
  }

  terminate(job: JobHandle): void {
    const pid = this.processes.get(job)
    if (pid === undefined) return
    try {
      process.kill(pid, 'SIGKILL')
    } catch (error) {
      // ESRCH: the process already exited between observation and termination.
      void error
    }
  }

  close(job: JobHandle): void {
    this.processes.delete(job)
  }
}

/** One real-endpoint harness. */
interface Harness {
  readonly ctx: Context
  readonly executor: PwshEndpointExecutor
  readonly server: EndpointServer
  readonly children: StartedChild[]
  readonly dir: string
}

const cleanups: Array<() => Promise<void>> = []
const dirs: string[] = []

afterEach(async () => {
  const owned = cleanups.splice(0)
  for (const cleanup of owned.reverse()) await cleanup()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/**
 * Start the real helper and one executor wired to it.
 * @param scripts - child script per command text, keyed by the model command.
 * @param config - executor configuration overrides.
 * @returns the harness, including the children the helper started.
 */
async function harness(
  scripts: Readonly<Record<string, string>>,
  config: { readonly graceMs?: number; readonly maxOutputBytes?: number } = {},
): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pwsh-endpoint-'))
  dirs.push(dir)
  const children: StartedChild[] = []
  const jobs = new LocalJobs()
  const server = await listenEndpointServer({
    secret: TEST_SECRET,
    onConnection: (channel) => {
      attachEndpointHelper({ channel }, {
        spawn: (program, args, options) => {
          const line = args.at(-1) ?? ''
          const command = line.startsWith(ENCODING_PREAMBLE) ? line.slice(ENCODING_PREAMBLE.length) : line
          const script = scripts[command]
          if (script === undefined) throw new Error(`no stand-in script for command ${JSON.stringify(command)}`)
          const child = spawn(process.execPath, ['-e', script], { ...options, cwd: dir })
          children.push({ child, program, args, options })
          return child
        },
        loadJobHost: () => jobs,
      })
    },
  })
  cleanups.push(async () => { await server.close() })
  const ctx = new Context()
  cleanups.push(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(EndpointConnection, {
    host: '127.0.0.1',
    port: server.port,
    secret: TEST_SECRET,
    connectTimeoutMs: 2_000,
  })
  await ctx.plugin(PwshEndpointExecutor, {
    cwd: WORKDIR,
    timeoutMs: 5_000,
    maxOutputBytes: config.maxOutputBytes ?? 4_096,
    graceMs: config.graceMs ?? 500,
  })
  return { ctx, executor: ctx.shell as PwshEndpointExecutor, server, children, dir }
}

describe('real endpoint helper', () => {
  it('runs a command and reports its output and exit code', async () => {
    const { executor, children } = await harness({
      hello: "process.stdout.write('hello\\n'); process.stderr.write('warn\\n')",
      fail: "process.stderr.write('bad\\n'); process.exit(3)",
    })
    const ok = await (await executor.execute(executor.resolve({ command: 'hello' }))).result()
    expect(ok).toMatchObject({ exitCode: 0, timedOut: false, aborted: false })
    expect(ok.stdout.text).toBe('hello\n')
    expect(ok.stderr.text).toBe('warn\n')
    expect(children[0]?.program).toBe('pwsh')
    expect(children[0]?.options.windowsHide).toBe(true)
    const failed = await (await executor.execute(executor.resolve({ command: 'fail' }))).result()
    expect(failed.exitCode).toBe(3)
    expect(failed.stderr.text).toBe('bad\n')
  })

  it('passes the caller environment and standard input to the child', async () => {
    const { executor, children } = await harness({
      echo: "process.stdin.setEncoding('utf8'); process.stdin.on('data', chunk => process.stdout.write(chunk)); process.stdout.write(process.env.CUSTOM ?? '')",
    })
    const result = await (await executor.execute(executor.resolve({
      command: 'echo',
      env: { CUSTOM: 'value' },
      stdin: 'from-stdin',
    }))).result()
    expect(result.stdout.text).toBe('valuefrom-stdin')
    expect(children[0]?.options.env).toMatchObject({ CUSTOM: 'value', NO_COLOR: '1' })
  })

  it('kills a running process tree and reports the signal', async () => {
    const { executor } = await harness({ hang: 'setInterval(() => {}, 1_000)' })
    const execution = await executor.execute(executor.resolve({ command: 'hang', onExpiry: 'none' }))
    await expect.poll(() => execution.status).toBe('running')
    expect(execution.kill()).toBe(true)
    await execution.done
    const result = await execution.result()
    expect(execution.status).toBe('killed')
    expect(result.signal).toBe('SIGKILL')
  })

  it('classifies a deadline kill as timedOut', async () => {
    const { executor } = await harness({ hang: 'setInterval(() => {}, 1_000)' })
    const result = await (await executor.execute(executor.resolve({ command: 'hang', timeoutMs: 200 }))).result()
    expect(result).toMatchObject({ timedOut: true, aborted: false })
  })

  it('streams background output through the consuming cursor', async () => {
    const { executor } = await harness({
      tick: 'let count = 0; const t = setInterval(() => { process.stdout.write(`tick ${++count}\\n`); if (count === 3) { clearInterval(t); process.exit(0) } }, 20)',
    })
    const execution = await executor.execute(executor.resolve({ command: 'tick' }))
    let all = ''
    await expect.poll(() => {
      all += execution.readOutput().delta
      return all
    }).toContain('tick 2')
    await execution.done
    all += execution.readOutput().delta
    expect(all).toContain('tick 3')
    expect(execution.readOutput().delta).toBe('')
  })

  it('kills the child when the owning composition tears down', async () => {
    const { ctx, executor, children } = await harness({ hang: 'setInterval(() => {}, 1_000)' })
    const execution = await executor.execute(executor.resolve({ command: 'hang', onExpiry: 'none' }))
    await expect.poll(() => children.length).toBe(1)
    const child = children[0]?.child
    await ctx.fiber.dispose()
    await execution.done
    expect(execution.status).toBe('killed')
    await expect.poll(() => child?.exitCode !== null || child?.signalCode !== null).toBe(true)
  })
})
