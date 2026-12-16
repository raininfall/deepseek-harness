/**
 * Confinement behavior of `SandboxPwshEndpointExecutor` over the real endpoint channel: argv
 * wrapping fidelity through the wire's command-line join and split, policy hand-off with the
 * remote workspace root, danger-full-access bypass, provider fail-closed propagation, cancellation
 * before a late confinement reply, and the settlement facts each projection publishes. The final
 * block is the plan's item-4 gate: the same confined scenarios run through the local confining
 * executor and this one over a scripted fake subprocess, and the tool-visible projections match.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import type { ShellExecRequest, ShellExecution, ShellRunResult } from '@deepseek-ai/dsh-shell'
import {
  SandboxPreparationError,
  SandboxProvider,
  SandboxUnavailableError,
} from '@deepseek-ai/dsh-sandbox'
import type { ConfinedArgv, RunnerFailureRule, SandboxExecutionPolicy, SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { SandboxPwshExecutor } from '@deepseek-ai/dsh-pwsh-sandbox'
import { EndpointConnection } from '@deepseek-ai/dsh-endpoint'
import { splitCommandLine } from '@deepseek-ai/dsh-windows-endpoint'
import { SandboxPwshEndpointExecutor } from '../src/sandbox.ts'
import {
  scriptStreams,
  startScriptedEndpoint,
  TEST_SECRET,
  type ScriptedEndpoint,
} from './fixtures/scripted-endpoint.ts'

/** Working directory every scripted command runs in; the remote machine resolves it on its own. */
const WORKDIR = 'C:\\work'

/** The runner failure rules the AppContainer provider publishes. */
const RUNNER_RULES: readonly RunnerFailureRule[] = [{
  allowedExitCodes: [127],
  fatalSignatures: ['dsh-appcontainer-run: '],
  informationalLines: ['dsh-appcontainer-run: cleanup:'],
}]

/** The denial dialect the AppContainer provider publishes. */
const DENIAL_SIGNATURES = ['access is denied', 'access to the path', 'permission denied', 'operation not permitted']

/** One confined policy with a remote-spelling root. */
const RO: SandboxExecutionPolicy = { mode: 'read-only', workspaceRoot: WORKDIR }

/**
 * A passthrough wrap carrying the AppContainer provider's diagnostic dialect.
 * @param argv - the caller's argv, unmodified.
 * @returns the confinement record.
 */
function passthrough(argv: readonly string[]): ConfinedArgv {
  return { argv: [...argv], enforcement: 'full', denialSignatures: DENIAL_SIGNATURES, runnerFailureRules: RUNNER_RULES }
}

/** One recorded provider call: the argv handed over and the policy it rode with. */
interface ConfineCall {
  argv: string[]
  policy: SandboxPolicy
}

/** Provider behavior: a wrap, a rejection, or a deferred reply. */
type ProviderBehavior = (argv: readonly string[], policy: SandboxPolicy, signal?: AbortSignal) => ConfinedArgv | Promise<ConfinedArgv>

/** Executor configuration overrides a test may set. */
type TestConfig = {
  readonly cwd?: string
  readonly timeoutMs?: number
  readonly maxTimeoutMs?: number
  readonly maxOutputBytes?: number
  readonly maxSpillBytes?: number
  readonly graceMs?: number
  readonly pwshPath?: string
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  const owned = cleanups.splice(0)
  for (const cleanup of owned.reverse()) await cleanup()
})

/**
 * Start a scripted endpoint and load one executor confining through a scripted sandbox provider.
 * @param options - provider behavior and executor configuration overrides.
 * @returns the executor, the recorded confine calls, and the scripted helper.
 */
async function harness(
  options: { readonly behavior?: ProviderBehavior; readonly config?: TestConfig } = {},
): Promise<{ executor: SandboxPwshEndpointExecutor; calls: ConfineCall[]; endpoint: ScriptedEndpoint }> {
  const calls: ConfineCall[] = []
  class FakeSandboxProvider extends SandboxProvider {
    async confine(argv: readonly string[], policy: SandboxPolicy, signal?: AbortSignal): Promise<ConfinedArgv> {
      calls.push({ argv: [...argv], policy })
      return options.behavior === undefined ? passthrough(argv) : options.behavior(argv, policy, signal)
    }
  }
  const endpoint = await startScriptedEndpoint()
  cleanups.push(async () => { await endpoint.close() })
  const ctx = new Context()
  cleanups.push(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(EndpointConnection, { host: '127.0.0.1', port: endpoint.port, secret: TEST_SECRET, connectTimeoutMs: 2_000 })
  await ctx.plugin(FakeSandboxProvider)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: WORKDIR })
  await ctx.plugin(SandboxPwshEndpointExecutor, {
    cwd: WORKDIR,
    timeoutMs: 5_000,
    maxTimeoutMs: 10_000,
    maxOutputBytes: 4_096,
    maxSpillBytes: 65_536,
    graceMs: 100,
    pwshPath: 'pwsh',
    ...options.config,
  })
  return { executor: ctx.shell as SandboxPwshEndpointExecutor, calls, endpoint }
}

/**
 * Resolve and execute one request.
 * @param executor - provider under test.
 * @param request - caller request fields.
 * @returns the published or settled execution.
 */
async function start(executor: SandboxPwshEndpointExecutor, request: ShellExecRequest): Promise<ShellExecution> {
  return executor.execute(executor.resolve(request))
}

/**
 * Resolve, execute, and project one request.
 * @param executor - provider under test.
 * @param request - caller request fields.
 * @returns the settled foreground result.
 */
async function run(executor: SandboxPwshEndpointExecutor, request: ShellExecRequest): Promise<ShellRunResult> {
  return (await start(executor, request)).result()
}

/** The spawn fields the scripted helper received, with its command line present. */
interface SpawnFields {
  readonly commandLine: string
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
}

/** The spawn fields the scripted helper received. */
function spawnOf(endpoint: ScriptedEndpoint): SpawnFields {
  const request = endpoint.requests.find(entry => entry.op === 'spawn')
  if (request?.commandLine === undefined) throw new Error('the scripted helper received no spawn request')
  return {
    commandLine: request.commandLine,
    ...request.cwd === undefined ? {} : { cwd: request.cwd },
    ...request.env === undefined ? {} : { env: request.env },
  }
}

/** The argv the helper's command-line splitter reconstructs for one execution.
 * @param endpoint - the scripted helper that answered the spawn.
 * @returns the argv the remote machine was asked to start.
 */
function remoteArgv(endpoint: ScriptedEndpoint): string[] {
  const { program, args } = splitCommandLine(spawnOf(endpoint).commandLine)
  return [program, ...args]
}

describe('SandboxPwshEndpointExecutor', () => {
  it('wraps the endpoint pwsh argv through ctx.sandbox with the per-call remote policy', async () => {
    const { executor, calls, endpoint } = await harness()
    scriptStreams(endpoint, { handle: 1, stdout: ['wrapped remote'], exit: { code: 0 } })
    const sessionId = brandString<SessionId>('session-1')
    const result = await run(executor, { command: 'Get-ChildItem .', sandboxPolicy: { ...RO, sessionId } })
    expect(result.exitCode).toBe(0)
    expect(result.sandbox).toEqual({ mode: 'read-only', denied: false, enforcement: 'full' })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.policy).toEqual({ ...RO, sessionId })
    // The provider receives the endpoint pwsh invocation, ready for a runner prefix.
    expect(calls[0]?.argv.slice(0, 5)).toEqual(['pwsh', '-NoLogo', '-NoProfile', '-NonInteractive', '-Command'])
    expect(calls[0]?.argv.at(-1)).toContain('Get-ChildItem .')
    // What ran remotely is exactly what the provider wrapped, after the wire round trip.
    expect(remoteArgv(endpoint)).toEqual(calls[0]?.argv)
  })

  it('advertises the deployment default mode and stamps the deployment policy when none rides the request', async () => {
    const { executor, calls, endpoint } = await harness()
    expect(executor.sandboxMode).toBe('workspace-write')
    scriptStreams(endpoint, { handle: 1, exit: { code: 0 } })
    await run(executor, { command: 'Get-Date' })
    expect(calls[0]?.policy.mode).toBe('workspace-write')
    expect(calls[0]?.policy.workspaceRoot).toBe(WORKDIR)
  })

  it('confines the call directory on the remote machine as the workspace root', async () => {
    const { executor, calls, endpoint } = await harness()
    scriptStreams(endpoint, { handle: 1, exit: { code: 0 } })
    const hostOnly: SandboxExecutionPolicy = { mode: 'workspace-write', workspaceRoot: '/Users/me/host-only' }
    await run(executor, { command: 'Get-Process', workdir: 'C:\\other', sandboxPolicy: hostOnly })
    expect(calls[0]?.policy.mode).toBe('workspace-write')
    expect(calls[0]?.policy.workspaceRoot).toBe('C:\\other')
  })

  it('drops host-side additional roots that name no remote directory', async () => {
    const { executor, calls, endpoint } = await harness()
    scriptStreams(endpoint, { handle: 1, exit: { code: 0 } })
    await run(executor, {
      command: 'Get-Process',
      sandboxPolicy: { mode: 'workspace-write', workspaceRoot: WORKDIR, additionalWritableRoots: ['/Users/me/notes'] },
    })
    expect(calls[0]?.policy.additionalWritableRoots).toBeUndefined()
  })

  it('danger-full-access bypasses confine entirely and stamps full-access facts', async () => {
    const { executor, calls, endpoint } = await harness()
    scriptStreams(endpoint, { handle: 1, stdout: ['full'], exit: { code: 0 } })
    const result = await run(executor, { command: 'Get-Content x', sandboxPolicy: { mode: 'danger-full-access', workspaceRoot: WORKDIR } })
    expect(calls).toHaveLength(0)
    expect(result.exitCode).toBe(0)
    expect(result.sandbox).toEqual({ mode: 'danger-full-access', denied: false })
    expect(remoteArgv(endpoint)[0]).toBe('pwsh')
  })

  it('propagates a provider rejection unchanged and spawns nothing', async () => {
    const { executor, endpoint } = await harness({
      behavior: () => {
        throw new SandboxPreparationError('the profile could not be created: the ACL store refused', 'SANDBOX_PREPARATION_FAILED')
      },
    })
    scriptStreams(endpoint, { handle: 1, exit: { code: 0 } })
    await expect(run(executor, { command: 'Get-Process', sandboxPolicy: RO })).rejects.toThrow(SandboxPreparationError)
    expect(endpoint.requests.filter(request => request.op === 'spawn')).toHaveLength(0)
  })

  it('propagates a provider-unavailable rejection unchanged', async () => {
    const { executor, endpoint } = await harness({
      behavior: () => { throw new SandboxUnavailableError('workspace-write', 'the endpoint connection closed') },
    })
    scriptStreams(endpoint, { handle: 1, exit: { code: 0 } })
    await expect(run(executor, { command: 'Get-Process', sandboxPolicy: RO })).rejects.toThrow(SandboxUnavailableError)
  })

  it.each(['kill', 'none'] as const)('reports caller cancellation when %s aborts before a late confinement reply', async (onExpiry) => {
    const entered = Promise.withResolvers<AbortSignal>()
    const reply = Promise.withResolvers<ConfinedArgv>()
    const { executor, endpoint } = await harness({
      behavior: (_argv, _policy, signal) => {
        entered.resolve(signal!)
        return reply.promise
      },
    })
    scriptStreams(endpoint, { handle: 1, exit: { code: 0 } })
    const controller = new AbortController()
    const reason = new Error('cancel pending confinement')
    const pending = run(executor, { command: 'Get-Process', signal: controller.signal, sandboxPolicy: RO, onExpiry })
    const rejected = expect(pending).rejects.toBe(reason)
    const signal = await entered.promise
    controller.abort(reason)
    expect(signal.aborted).toBe(true)
    reply.resolve(passthrough(['pwsh']))
    await rejected
    expect(endpoint.requests.filter(request => request.op === 'spawn')).toHaveLength(0)
  })

  it('returns a settled timedOut handle when the deadline expires during confinement preparation', async () => {
    const reply = Promise.withResolvers<ConfinedArgv>()
    const { executor, endpoint } = await harness({
      behavior: () => reply.promise,
      config: { timeoutMs: 150, maxTimeoutMs: 1_000 },
    })
    const result = await run(executor, { command: 'Get-Process', sandboxPolicy: RO, timeoutMs: 150 })
    expect(result).toMatchObject({ timedOut: true, exitCode: null })
    // The wrap never arrived, so the report states the requested mode with no confinement claims.
    expect(result.sandbox).toEqual({ mode: 'read-only', denied: false })
    expect(endpoint.requests.filter(request => request.op === 'spawn')).toHaveLength(0)
    reply.resolve(passthrough(['pwsh']))
  })

  it('classifies a denial-dialect stderr as denied with no runner failure', async () => {
    const { executor, endpoint } = await harness()
    scriptStreams(endpoint, {
      handle: 1,
      stderr: ["Exception: Access to the path 'C:\\blocked' is denied."],
      exit: { code: 1 },
    })
    const result = await run(executor, { command: 'Set-Content C:\\blocked\\x 1', sandboxPolicy: RO })
    expect(result.sandbox).toEqual({ mode: 'read-only', denied: true, enforcement: 'full' })
  })

  it('classifies a runner report as runner failure: foreground throws SANDBOX_UNAVAILABLE, the handle carries runnerFailed', async () => {
    const { executor, endpoint } = await harness()
    scriptStreams(endpoint, {
      handle: 1,
      stderr: ['dsh-appcontainer-run: cleanup: scratch left\n', 'dsh-appcontainer-run: CreateProcessWithLogonW failed\n'],
      exit: { code: 127 },
    })
    const execution = await start(executor, { command: 'x', sandboxPolicy: RO })
    await expect(execution.result()).rejects.toThrow(SandboxUnavailableError)
    await execution.done
    expect(execution.sandbox).toEqual({ mode: 'read-only', denied: false, enforcement: 'full', runnerFailed: true })
  })

  it('leaves a confined command that merely prints the runner signature on a clean exit unflagged', async () => {
    const { executor, endpoint } = await harness()
    scriptStreams(endpoint, { handle: 1, stderr: ['dsh-appcontainer-run: imposter text\n'], exit: { code: 0 } })
    const result = await run(executor, { command: 'x', sandboxPolicy: RO })
    expect(result.sandbox).toEqual({ mode: 'read-only', denied: false, enforcement: 'full' })
  })

  it('settles a refused confined spawn stage-neutrally: the note is on the handle, result() rejects unchanged', async () => {
    const { executor, endpoint } = await harness()
    endpoint.handler = (request, self) => {
      if (request.op === 'spawn') self.respond(request.id, { ok: false, code: 'SPAWN_FAILED', message: 'spawn pwsh ENOENT' })
    }
    const execution = await start(executor, { command: 'x', sandboxPolicy: RO })
    await execution.done
    expect(execution.status).toBe('killed')
    // A missing working directory and a missing runner program both reach the host as the same
    // `spawn <program> ENOENT` text, so nothing here attributes the failure to the confinement
    // runner; the report states only the confined mode that was requested.
    expect(execution.sandbox).toEqual({ mode: 'read-only', denied: false, enforcement: 'full' })
    expect(execution.observed.stderr.readFrom(0).text).toContain('the Windows helper could not start the process: spawn pwsh ENOENT')
    await expect(execution.result()).rejects.toMatchObject({ code: 'ENDPOINT_SPAWN_FAILED' })
  })

  it('stamps a lost confined process without denial or runner attribution', async () => {
    const { executor, endpoint } = await harness()
    endpoint.handler = (request, self) => {
      if (request.op === 'spawn') {
        self.respond(request.id, { ok: true, handle: 7 })
        return
      }
      if (request.op === 'read-stream') self.destroy(new Error('link down'))
    }
    const execution = await start(executor, { command: 'x', sandboxPolicy: RO, onExpiry: 'none' })
    await execution.done
    expect(execution.sandbox).toEqual({ mode: 'read-only', denied: false, enforcement: 'full' })
    expect(await execution.result()).toMatchObject({ exitCode: null, timedOut: false, aborted: false })
  })

  it('reports caller cancellation when a failed confined launch result is read after abort', async () => {
    const { executor, endpoint } = await harness()
    endpoint.handler = (request, self) => {
      if (request.op === 'spawn') self.respond(request.id, { ok: false, code: 'SPAWN_FAILED', message: 'spawn pwsh ENOENT' })
    }
    const controller = new AbortController()
    const reason = new Error('caller abandoned the refused launch')
    const execution = await start(executor, { command: 'x', sandboxPolicy: RO, signal: controller.signal, onExpiry: 'none' })
    await execution.done
    controller.abort(reason)
    // An upstream abort outranks the transport failure that prevented the spawn.
    await expect(execution.result()).rejects.toBe(reason)
  })

  it('publishes the same sandbox object on the result projection and the handle', async () => {
    const { executor, endpoint } = await harness()
    scriptStreams(endpoint, { handle: 1, stderr: ["Access to the path 'C:\\blocked' is denied.\n"], exit: { code: 1 } })
    const execution = await start(executor, { command: 'x', sandboxPolicy: RO })
    const result = await execution.result()
    await execution.done
    expect(result.sandbox).toEqual(execution.sandbox)
  })

  it('memoizes the decorated result projection', async () => {
    const { executor, endpoint } = await harness()
    scriptStreams(endpoint, { handle: 1, stdout: ['once'], exit: { code: 0 } })
    const execution = await start(executor, { command: 'x', sandboxPolicy: RO })
    const first = await execution.result()
    const second = await execution.result()
    expect(second).toBe(first)
  })

  it('spawns the remote runner program with the wrapped command line and the caller environment', async () => {
    const { executor, endpoint } = await harness({
      behavior: wrappedRunner(['C:\\dsh\\appcontainer-runner.cmd']),
    })
    scriptStreams(endpoint, { handle: 1, exit: { code: 0 } })
    await run(executor, { command: 'Get-Date', sandboxPolicy: RO, env: { DSH_PROBE: '1' } })
    const spawn = spawnOf(endpoint)
    const argv = remoteArgv(endpoint)
    expect(argv.slice(0, 2)).toEqual(['C:\\dsh\\appcontainer-runner.cmd', '--appcontainer-runner'])
    expect(argv.slice(2, 13)).toEqual([
      '--profile-name', 'dsh-0-1', '--profile-sid', 'S-1-16-0-1',
      '--workspace', 'C:\\work', '--mode', 'read-only', '--scratch', 'C:\\scratch\\a', '--',
    ])
    expect(argv.slice(13)).toEqual(['pwsh', '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', expect.stringContaining('Get-Date')])
    expect(spawn.env?.DSH_PROBE).toBe('1')
  })
})

/**
 * Provider behavior that prefixes a runner invocation, mirroring the AppContainer profile arguments.
 * @param runner - the runner program argv.
 * @returns the provider behavior.
 */
function wrappedRunner(runner: readonly string[]): ProviderBehavior {
  return argv => passthrough([
    ...runner,
    '--appcontainer-runner',
    '--profile-name', 'dsh-0-1',
    '--profile-sid', 'S-1-16-0-1',
    '--workspace', 'C:\\work',
    '--mode', 'read-only',
    '--scratch', 'C:\\scratch\\a',
    '--',
    ...argv,
  ])
}

/* ------------------------------------------------------------------ parity */

/** A sealed collected-stream reader the local executor consumes. */
interface CollectedReader {
  readFrom: () => { text: string; nextOffset: number; lossy: boolean }
}

/** One settled fake process. */
interface FakeProcess {
  readonly exitCode: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
}

/**
 * A subprocess service that settles every spawn with scripted facts, so the local executor and
 * this executor run identical scenarios with identical process evidence.
 * @param process - the outcome every fake process reports.
 * @returns the subprocess plugin class.
 */
function fakeSubprocessRuntime(process: FakeProcess): new (ctx: Context) => Service {
  return class extends Service {
    /**
     * @param ctx - the context this service registers as `ctx.subprocess` in.
     */
    constructor(ctx: Context) {
      super(ctx, 'subprocess')
    }

    /**
     * Record one spawn and settle it with the scripted facts.
     * @param spec - the requested spawn, whose argv the harness records.
     * @returns a handle whose output and exit match the scripted process.
     */
    spawn(spec: { argv: readonly string[]; cwd: string; env?: Record<string, string> }): {
      done: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>
      collected: { stdout: CollectedReader; stderr: CollectedReader }
      terminate: () => void
      waitForExit: () => Promise<boolean>
    } {
      spawnLog.push({ argv: [...spec.argv], cwd: spec.cwd })
      const reader = (text: string) => ({ readFrom: () => ({ text, nextOffset: text.length, lossy: false }) })
      return {
        done: Promise.resolve({ exitCode: process.exitCode, signal: process.signal }),
        collected: { stdout: reader(process.stdout), stderr: reader(process.stderr) },
        terminate: () => {},
        waitForExit: () => Promise.resolve(true),
      }
    }
  }
}

/** Spawn requests the fake subprocess service received, in order. */
let spawnLog: Array<{ argv: string[]; cwd: string; env?: Record<string, string> }> = []

/** One scenario's process evidence and expected confined facts. */
interface EquivalenceScenario {
  name: string
  process: FakeProcess
  expected: ShellRunResult['sandbox']
}

const CLEAN_EXIT: EquivalenceScenario = {
  name: 'clean confined exit',
  process: { exitCode: 0, signal: null, stdout: 'ok\n', stderr: '' },
  expected: { mode: 'read-only', denied: false, enforcement: 'full' },
}

const EQUIVALENCE_SCENARIOS: readonly EquivalenceScenario[] = [
  CLEAN_EXIT,
  {
    name: 'denied write inside the confined run',
    process: { exitCode: 1, signal: null, stdout: '', stderr: "Exception: Access to the path 'C:\\blocked' is denied." },
    expected: { mode: 'read-only', denied: true, enforcement: 'full' },
  },
  {
    name: 'runner reports its own failure',
    process: {
      exitCode: 127, signal: null, stdout: '',
      stderr: 'dsh-appcontainer-run: cleanup: scratch left\ndsh-appcontainer-run: CreateProcessWithLogonW failed',
    },
    expected: { mode: 'read-only', denied: false, enforcement: 'full', runnerFailed: true },
  },
  {
    name: 'timeout kill with no exit',
    process: { exitCode: null, signal: 'SIGKILL', stdout: '', stderr: '' },
    expected: { mode: 'read-only', denied: false, enforcement: 'full' },
  },
]

/** Load both executors confining through the same wrap, for one scenario's process facts. */
/** Both executors loaded against one scripted process, with the helper and the teardown. */
interface ExecutorPair {
  local: SandboxPwshExecutor
  endpoint: SandboxPwshEndpointExecutor
  scripted: ScriptedEndpoint
  cleanup: () => Promise<void>
}

/** Load both executors confining through the same wrap, for one scenario's process facts. */
async function loadPair(process: FakeProcess): Promise<ExecutorPair> {
  class SharedProvider extends SandboxProvider {
    async confine(argv: readonly string[], _policy: SandboxPolicy): Promise<ConfinedArgv> {
      return passthrough(argv)
    }
  }
  const scripted = await startScriptedEndpoint()
  scriptStreams(scripted, {
    handle: 1,
    stdout: process.stdout === '' ? [] : [process.stdout],
    stderr: process.stderr === '' ? [] : [process.stderr],
    exit: process.signal === null ? { code: process.exitCode ?? 0 } : { signal: process.signal },
  })
  const localCtx = new Context()
  const endpointCtx = new Context()
  spawnLog = []
  await localCtx.plugin(PersistedSessionDataService)
  await localCtx.plugin(SessionProjectionRegistry)
  await localCtx.plugin(SharedProvider)
  await localCtx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: WORKDIR })
  await localCtx.plugin(fakeSubprocessRuntime(process))
  await localCtx.plugin(SandboxPwshExecutor, { timeoutMs: 5_000, graceMs: 100, pwshPath: 'pwsh' })
  await endpointCtx.plugin(EndpointConnection, { host: '127.0.0.1', port: scripted.port, secret: TEST_SECRET, connectTimeoutMs: 2_000 })
  await endpointCtx.plugin(PersistedSessionDataService)
  await endpointCtx.plugin(SessionProjectionRegistry)
  await endpointCtx.plugin(SharedProvider)
  await endpointCtx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: WORKDIR })
  await endpointCtx.plugin(SandboxPwshEndpointExecutor, {
    cwd: WORKDIR,
    timeoutMs: 5_000,
    maxTimeoutMs: 10_000,
    maxOutputBytes: 4_096,
    maxSpillBytes: 65_536,
    graceMs: 100,
    pwshPath: 'pwsh',
  })
  return {
    local: localCtx.shell as SandboxPwshExecutor,
    endpoint: endpointCtx.shell as SandboxPwshEndpointExecutor,
    scripted,
    cleanup: async () => {
      await Promise.all([localCtx.fiber.dispose(), endpointCtx.fiber.dispose(), scripted.close()])
    },
  }
}

describe('local and endpoint confined reports are equivalent (plan item 4 gate)', () => {
  for (const scenario of EQUIVALENCE_SCENARIOS) {
    it(`reports "${scenario.name}" with the same sandbox facts from both executors`, async () => {
      const { local, endpoint, scripted, cleanup } = await loadPair(scenario.process)
      try {
        const localSpec = local.resolve({ command: 'Set-Content x', sandboxPolicy: RO })
        const endpointSpec = endpoint.resolve({ command: 'Set-Content x', sandboxPolicy: RO })
        const [localOutcome, endpointOutcome] = await Promise.allSettled([
          local.execute(localSpec).then(ex => ex.result()),
          endpoint.execute(endpointSpec).then(ex => ex.result()),
        ])
        expect(endpointOutcome.status).toBe(localOutcome.status)
        if (localOutcome.status === 'rejected' || endpointOutcome.status === 'rejected') {
          if (localOutcome.status === 'rejected') expect(localOutcome.reason).toBeInstanceOf(SandboxUnavailableError)
          if (endpointOutcome.status === 'rejected') expect(endpointOutcome.reason).toBeInstanceOf(SandboxUnavailableError)
        } else if (localOutcome.status === 'fulfilled' && endpointOutcome.status === 'fulfilled') {
          expect(endpointOutcome.value.sandbox).toEqual(localOutcome.value.sandbox)
          expect(endpointOutcome.value.sandbox).toEqual(scenario.expected)
        }
        // Both mounts handed the same pwsh invocation to the same provider.
        expect(remoteArgv(scripted)).toEqual(spawnLog[0]?.argv)
      } finally {
        await cleanup()
      }
    })
  }

  it('publishes the danger-full-access report identically', async () => {
    const policy: SandboxExecutionPolicy = { mode: 'danger-full-access', workspaceRoot: WORKDIR }
    const { local, endpoint, scripted, cleanup } = await loadPair(CLEAN_EXIT.process)
    try {
      const localResult = await local.execute(local.resolve({ command: 'x', sandboxPolicy: policy })).then(ex => ex.result())
      const endpointResult = await endpoint.execute(endpoint.resolve({ command: 'x', sandboxPolicy: policy })).then(ex => ex.result())
      expect(endpointResult.sandbox).toEqual(localResult.sandbox)
      expect(endpointResult.sandbox).toEqual({ mode: 'danger-full-access', denied: false })
      // Neither mount prefixed a runner program: the invocation reached its host unwrapped.
      expect(spawnLog[0]?.argv[0]).toBe('pwsh')
      expect(remoteArgv(scripted)[0]).toBe('pwsh')
    } finally {
      await cleanup()
    }
  })
})
