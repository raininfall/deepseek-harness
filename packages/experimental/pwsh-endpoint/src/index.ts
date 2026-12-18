/**
 * PowerShell Service Provider for the `ctx.shell` seam over a Windows execution endpoint.
 *
 * Every command runs as `pwsh -NoLogo -NoProfile -NonInteractive -Command <command>` on the machine
 * that owns the files and processes, exactly as `@deepseek-ai/dsh-pwsh-local` runs it locally. This
 * provider owns command defaulting, deadline and abort classification, the model-friendly terminal
 * environment, and the model-facing output merge; the wire's `spawn`, `read-stream`, and `kill`
 * primitives and the remote process tree belong to `@deepseek-ai/dsh-windows-endpoint`. No tool or
 * tool schema changes when a composition swaps this provider for the local executor.
 *
 * The authenticated channel belongs to `ctx.endpoint` and is shared with every other provider in
 * this execution world. Losing it settles every process it carried `killed`; a later command opens
 * a new channel through the service rather than replaying work.
 *
 * The host arms deadlines. A deadline that fires during preparation returns a settled `timedOut`
 * handle with no output; one that fires while the process runs sends `kill` and classifies the
 * settled process `timedOut`. A caller abort before publication rejects; one after publication
 * sends `kill` and classifies `aborted`. A result is never invented: when the connection ends, the
 * process settles `killed` with a stage-neutral note on standard error instead of replaying work.
 *
 * The remote invocation is composed at an argv-level seam ({@link PwshEndpointExecutor.argv} and
 * {@link PwshEndpointExecutor.executeArgv}) so a subclass can replace that argv through
 * `ctx.sandbox` before the command line is joined; the published handle reports its settlement
 * through {@link PwshEndpointExecutor.onProcessSettled}. See
 * `@deepseek-ai/dsh-pwsh-endpoint/sandbox` for the confining consumer of that seam.
 * @module @deepseek-ai/dsh-pwsh-endpoint
 */
import type { Volatile } from '@deepseek-ai/cordis'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { ENV_OVERRIDES } from '@deepseek-ai/dsh-pwsh-local'
import { ShellExecutor } from '@deepseek-ai/dsh-shell'
import type { ShellExecRequest, ShellExecSpec, ShellExecution, ShellExecutionLocation, ShellProcess } from '@deepseek-ai/dsh-shell'
import { logSpillFailure, OutputCollector, prepareManagedProcessBinding, type SpillFailureReporter } from '@deepseek-ai/dsh-subprocess-local/output'
import { clampTimeout, deadline, timeoutOf } from '@deepseek-ai/dsh-timeout'
import { EndpointExecutionError, windowsCommandLine, type EndpointHandle, type EndpointSessionApi, type SpawnFields } from '@deepseek-ai/dsh-windows-endpoint'
import type {} from '@deepseek-ai/dsh-endpoint'
import { pwshArgv } from './command-line.ts'
import { assertPositiveFinite, assertServiceableConfig } from './config.ts'
import { EndpointProcess, settledExecution } from './process.ts'

/** Default grace period for draining output still buffered remotely after the process settles. */
const DEFAULT_GRACE_MS = 3_000

/** Default per-stream spill cap, matching the local PowerShell executor. */
const DEFAULT_MAX_SPILL_BYTES = 64 * 1024 * 1024

/**
 * The working-directory forms the remote machine resolves without knowing the host's own directory:
 * a drive-qualified path or a UNC share.
 */
const WINDOWS_ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/])/

/** Validated plugin configuration with live command budgets. */
export interface Config {
  /** Default working directory on the Windows machine; the host-process-directory fallback must be a Windows path. */
  cwd: Volatile<string | undefined>
  /** Default foreground timeout in milliseconds. */
  timeoutMs: Volatile<number>
  /** Upper bound for per-call timeout overrides. */
  maxTimeoutMs: Volatile<number>
  /** Per-stream in-memory output cap; overflow spills to a temp file on the host. */
  maxOutputBytes: Volatile<number>
  /** Per-stream spill-file cap; larger streams retain only their in-memory tail. */
  maxSpillBytes: Volatile<number>
  /** Bound on draining output the helper still buffers after the process settles; at most `MAX_TIMER_DELAY_MS`. */
  graceMs: Volatile<number>
  /**
   * PowerShell executable on the Windows machine. Omitted runs `pwsh` from that machine's PATH; the
   * host never probes the remote filesystem.
   */
  pwshPath: Volatile<string | undefined>
}

/** The host-side deadline wiring one execution runs under. */
interface ExecutionWiring {
  /** Signal whose abort terminates the process; never aborted when the run has no deadline or caller signal. */
  readonly signal: AbortSignal
  /** First-cause classification read once the process settles. */
  readonly classify: () => { readonly timedOut: boolean; readonly aborted: boolean }
  /** Whether the deadline or the caller's signal aborted. */
  readonly cancelled: () => boolean
  /** Clears the deadline timer. */
  readonly disarm: () => void
}

/** One settled race between an asynchronous answer and the execution's signal. */
type Race<T> =
  | { readonly kind: 'answer'; readonly value: T }
  | { readonly kind: 'cancelled' }

/**
 * Build the abort error an execution throws when cancellation beats process publication.
 * @param signal - the aborted execution signal.
 * @returns the signal's reason when it is an error, otherwise a generic cancellation error.
 */
function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('the execution was aborted before its process started')
}

/**
 * Race one asynchronous answer against an abort signal.
 * @param promise - answer to await.
 * @param signal - signal that cancels the wait.
 * @returns the answer, or `cancelled` when the signal aborted first.
 */
function raceCancellation<T>(promise: Promise<T>, signal: AbortSignal): Promise<Race<T>> {
  /* v8 ignore next -- preparation refuses a pre-aborted signal; the check closes the window before this wait starts. */
  if (signal.aborted) return Promise.resolve({ kind: 'cancelled' })
  const cancelled = Promise.withResolvers<Race<T>>()
  const abort = (): void => { cancelled.resolve({ kind: 'cancelled' }) }
  signal.addEventListener('abort', abort, { once: true })
  return Promise.race([
    promise.then(value => ({ kind: 'answer' as const, value })),
    cancelled.promise,
  ]).finally(() => { signal.removeEventListener('abort', abort) })
}

/**
 * PowerShell executor that runs commands on the Windows machine behind an execution endpoint.
 *
 * One authenticated channel is reused for every command and reopened after it ends. A channel that
 * ends settles every process it carried `killed`; a later command opens a new channel and starts a
 * new process, because a replayed spawn would run the command twice.
 */
export class PwshEndpointExecutor extends ShellExecutor {
  static inject = ['endpoint']

  /* jscpd:ignore-start -- this executor mirrors dsh-pwsh-local call-for-call by design (see the package README). */
  static Config = z.object({
    cwd: z.string().volatile(),
    timeoutMs: z.number().default(120_000).volatile(),
    maxTimeoutMs: z.number().default(600_000).volatile(),
    maxOutputBytes: z.number().default(64_000).volatile(),
    maxSpillBytes: z.number().default(DEFAULT_MAX_SPILL_BYTES).volatile(),
    graceMs: z.number().default(DEFAULT_GRACE_MS).volatile(),
    pwshPath: z.string().volatile(),
  })

  private readonly spillDir: string
  private readonly reportSpillFailure: SpillFailureReporter
  private readonly live = new Set<EndpointProcess>()
  private disposed = false

  /**
   * @param ctx - the context this service registers as `ctx.shell` in.
   * @param config - validated plugin configuration.
   */
  constructor(ctx: Context, readonly config: Config) {
    super(ctx)
    const binding = prepareManagedProcessBinding({ onSpillFailure: logSpillFailure(ctx.logger, 'pwsh-endpoint') })
    this.spillDir = binding.spillDir
    this.reportSpillFailure = binding.onSpillFailure
    ctx.effect(() => () => { this.dispose() })
  }

  /**
   * Commands run on the machine behind the endpoint, not on the harness host;
   * the shell tools publish this fact beside the sandbox facts.
   * @returns `remote` for every command this executor runs.
   */
  override get executionLocation(): ShellExecutionLocation {
    return 'remote'
  }

  /**
   * Resolve a request into a fully-specified spec, mirroring the local PowerShell executor: fill
   * `workdir` from `config.cwd` (else the host process directory) and `timeoutMs` from
   * `config.timeoutMs`, capped at `config.maxTimeoutMs`.
   * @param request - the caller's request.
   * @returns the fully-specified spec to hand to {@link execute}.
   */
  resolve(request: ShellExecRequest): ShellExecSpec {
    assertServiceableConfig(this.config)
    const timeoutMs = clampTimeout(
      request.timeoutMs,
      this.config.timeoutMs.get(),
      this.config.maxTimeoutMs.get(),
      'pwsh-endpoint: request.timeoutMs',
    )
    const stdoutMaxBytes = request.stdoutMaxBytes ?? this.config.maxOutputBytes.get()
    assertPositiveFinite('request.stdoutMaxBytes', stdoutMaxBytes)
    return {
      command: request.command,
      workdir: request.workdir ?? this.config.cwd.get() ?? process.cwd(),
      timeoutMs,
      onExpiry: request.onExpiry ?? 'kill',
      stdoutMaxBytes,
      ...request.signal ? { signal: request.signal } : {},
      ...request.stdin !== undefined ? { stdin: request.stdin } : {},
      ...request.env !== undefined ? { env: request.env } : {},
      ...request.dshEnv !== undefined ? { dshEnv: request.dshEnv } : {},
      sandboxPolicy: request.sandboxPolicy,
    }
  }
  /* jscpd:ignore-end */

  /**
   * Prepare and start the command under its resolved deadline.
   * @param spec - a resolved spec from {@link resolve}, never a raw request.
   * @returns the published handle, or a settled handle when preparation or the spawn round trip
   *   expired; a refused spawn settles `killed` with its note on standard error.
   * @throws when the working directory cannot be resolved remotely, when the connection cannot be
   *   opened, or when the caller cancels before publication.
   */
  async execute(spec: ShellExecSpec): Promise<ShellExecution> {
    return this.executeArgv(spec, this.argv(spec))
  }

  /**
   * Execute an explicit argv with this executor's deadline, cancellation, and settlement
   * semantics. A confining subclass passes a preparation callback whose argv the `ctx.sandbox`
   * provider wrapped (the remote twin of `dsh-pwsh-local`'s `executeArgv` hook; see
   * `@deepseek-ai/dsh-pwsh-endpoint/sandbox`).
   * @param spec - a resolved spec from {@link resolve}, never a raw request.
   * @param argvOrPrepare - exact argv, or preparation observing the execution's cancellation signal.
   * @param onStarted - installs provider facts synchronously before the handle can be observed;
   *   `spawnRefused` tells the consumer the handle settled because the helper refused to start
   *   the process rather than because one was published.
   * @returns the published handle, or a settled handle when preparation or the spawn round trip
   *   expired; a refused spawn settles `killed` with its note on standard error.
   * @throws when the working directory cannot be resolved remotely, when the connection cannot be
   *   opened, when preparation throws, or when the caller cancels before publication.
   */
  protected async executeArgv(
    spec: ShellExecSpec,
    argvOrPrepare: readonly string[] | ((signal: AbortSignal) => Promise<readonly string[]>),
    onStarted?: (process: ShellExecution, spawnRefused: boolean) => void,
  ): Promise<ShellExecution> {
    const wiring = this.wiring(spec)
    let argv: readonly string[]
    try {
      spec.signal?.throwIfAborted()
      if (typeof argvOrPrepare === 'function') {
        // Preparation is asynchronous, so it observes the execution's own cancellation signal.
        const preparing = Promise.resolve().then(() => {
          wiring.signal.throwIfAborted()
          return argvOrPrepare(wiring.signal)
        })
        const raced = await raceCancellation(preparing, wiring.signal)
        if (raced.kind === 'cancelled') throw abortError(wiring.signal)
        argv = raced.value
      } else {
        argv = argvOrPrepare
      }
    } catch (error) {
      wiring.disarm()
      if (wiring.classify().timedOut) return settledExecution(spec, { kind: 'expired' })
      throw error
    }
    let fields: SpawnFields
    try {
      fields = this.compose(spec, argv)
    } catch (error) {
      wiring.disarm()
      throw error
    }
    let connection: EndpointSessionApi
    try {
      const raced = await raceCancellation(this.connect(), wiring.signal)
      if (raced.kind === 'cancelled') throw abortError(wiring.signal)
      connection = raced.value
    } catch (error) {
      wiring.disarm()
      if (wiring.classify().timedOut) return settledExecution(spec, { kind: 'expired' })
      throw error
    }
    if (this.disposed) {
      wiring.disarm()
      throw new EndpointExecutionError('the Windows endpoint executor was disposed while its connection opened', 'ENDPOINT_CLOSED')
    }
    const spawning = connection.spawn(fields)
    const raced = await raceCancellation(spawning, wiring.signal)
    if (raced.kind === 'cancelled') {
      // The request is already on the wire: a process it starts after the deadline must not run on
      // unreported, so the late handle is killed.
      void spawning.then((late) => {
        if (late.kind === 'spawned') void connection.kill(late.handle)
      })
      wiring.disarm()
      if (wiring.classify().timedOut) return settledExecution(spec, { kind: 'expired' })
      throw abortError(wiring.signal)
    }
    const answer = raced.value
    if (answer.kind === 'spawned') {
      if (this.isDisposed()) {
        // The process started while this provider was disposing, so no handle would own it.
        void connection.kill(answer.handle)
        wiring.disarm()
        throw new EndpointExecutionError('the Windows endpoint executor was disposed while its process started', 'ENDPOINT_CLOSED')
      }
      const process = this.startProcess(connection, answer.handle, spec, wiring)
      onStarted?.(process, false)
      return process
    }
    wiring.disarm()
    const settled = settledExecution(spec, {
      kind: 'spawn-failed',
      error: answer.error,
      note: `spawn failed: ${answer.error.message}`,
    })
    onStarted?.(settled, true)
    return settled
  }

  /**
   * The pwsh invocation argv for one resolved spec — the argv-level seam a confining subclass
   * replaces through `ctx.sandbox.confine` before the command line is joined (the remote twin of
   * `dsh-pwsh-local`'s `argv` hook).
   * @param spec - the resolved execution settings.
   * @returns the argv the helper's command line is joined from.
   */
  protected argv(spec: ShellExecSpec): string[] {
    const configured = this.config.pwshPath.get()
    const executable = configured === undefined || configured.length === 0 ? 'pwsh' : configured
    return pwshArgv(executable, spec.command)
  }

  /**
   * Settlement hook for subclasses that attach execution facts to a published process, mirrored
   * from `dsh-pwsh-local`'s `onProcessDone`. The base implementation is intentionally empty.
   * @param _process - the settled process handle.
   * @param _stderr - the process's retained stderr text used for settlement classification.
   * @param _lost - whether the connection ended before the helper reported an outcome; a lost
   *   process has no exit evidence, so it is neither a denial nor a runner failure.
   */
  protected onProcessSettled(_process: ShellProcess, _stderr: string, _lost: boolean): void {}

  /**
   * Build the deadline wiring one execution runs under.
   * @param spec - the resolved execution settings.
   * @returns the signal to observe, its first-cause classification, and the timer cleanup.
   */
  private wiring(spec: ShellExecSpec): ExecutionWiring {
    if (spec.onExpiry === 'kill') {
      const fused = deadline(spec.signal, spec.timeoutMs, 'PWSH_TIMEOUT')
      return {
        signal: fused.signal,
        classify: () => {
          const timedOut = timeoutOf(fused.signal, 'PWSH_TIMEOUT') !== undefined
          return { timedOut, aborted: fused.signal.aborted && !timedOut }
        },
        cancelled: () => fused.signal.aborted,
        disarm: () => { fused[Symbol.dispose]() },
      }
    }
    // No deadline: the caller stops the process through kill() or its own signal.
    return {
      // A run with neither deadline nor caller signal observes its own never-aborting signal, so
      // concurrent background commands never share one listener list.
      signal: spec.signal ?? new AbortController().signal,
      classify: () => ({ timedOut: false, aborted: spec.signal?.aborted === true }),
      cancelled: () => spec.signal?.aborted === true,
      disarm: () => {},
    }
  }

  /**
   * Compose the remote invocation of one spec under a finished argv.
   * @param spec - the resolved execution settings.
   * @param argv - the argv to join into the command line the helper executes.
   * @returns the spawn fields the helper executes.
   * @throws EndpointExecutionError with code `ENDPOINT_WORKDIR` when the working directory is not a
   *   path the remote machine can resolve on its own.
   */
  private compose(spec: ShellExecSpec, argv: readonly string[]): SpawnFields {
    if (!WINDOWS_ABSOLUTE_PATH.test(spec.workdir)) {
      throw new EndpointExecutionError(
        `the Windows endpoint cannot resolve the working directory ${JSON.stringify(spec.workdir)}; `
        + 'pass an absolute Windows path such as C:\\work, or configure cwd',
        'ENDPOINT_WORKDIR',
      )
    }
    return {
      commandLine: windowsCommandLine(argv),
      cwd: spec.workdir,
      env: { ...ENV_OVERRIDES, ...spec.env, ...spec.dshEnv },
      stdin: spec.stdin === undefined ? null : Buffer.from(spec.stdin, 'utf8').toString('base64'),
    }
  }

  /**
   * Publish one accepted process and register it for teardown.
   * @param session - the connection the process belongs to.
   * @param handle - wire handle the helper assigned.
   * @param spec - the resolved execution settings.
   * @param wiring - the execution's deadline wiring.
   * @returns the live process handle.
   */
  private startProcess(
    session: EndpointSessionApi,
    handle: EndpointHandle,
    spec: ShellExecSpec,
    wiring: ExecutionWiring,
  ): EndpointProcess {
    const spill = { maxBytes: this.config.maxSpillBytes.get(), dir: this.spillDir, onFailure: this.reportSpillFailure }
    const process = new EndpointProcess({
      session,
      handle,
      spec,
      stdout: new OutputCollector(spec.stdoutMaxBytes, 'stdout', spill),
      stderr: new OutputCollector(this.config.maxOutputBytes.get(), 'stderr', spill),
      graceMs: this.config.graceMs.get(),
      signal: wiring.signal,
      classify: wiring.classify,
      cancelled: wiring.cancelled,
      disarm: wiring.disarm,
      release: (settled) => { this.live.delete(settled) },
      onSettled: (settled, stderr, lost) => { this.onProcessSettled(settled, stderr, lost) },
    })
    this.live.add(process)
    return process
  }

  /**
   * The shared connection commands run over.
   * @returns a promise of the connection to use.
   * @throws EndpointExecutionError when the executor was disposed.
   */
  private connect(): Promise<EndpointSessionApi> {
    if (this.disposed) {
      return Promise.reject(new EndpointExecutionError('the Windows endpoint executor was disposed', 'ENDPOINT_CLOSED'))
    }
    return this.ctx.endpoint.connect()
  }

  /**
   * Request termination of every live process.
   *
   * Closing a shared connection is the connection service's job, so this provider never closes it:
   * a kill request reaches the helper when it can, and the service's own disposal closes the channel
   * afterwards, which terminates anything the requests did not reach.
   */
  private dispose(): void {
    this.disposed = true
    for (const process of [...this.live]) process.kill()
  }

  /**
   * Whether this provider stopped accepting new work.
   * @returns true after disposal began.
   */
  private isDisposed(): boolean {
    return this.disposed
  }
}

export default PwshEndpointExecutor
