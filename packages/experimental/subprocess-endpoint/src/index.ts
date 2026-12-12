/**
 * Subprocess Service Provider for the `ctx.subprocess` seam over a Windows execution endpoint.
 *
 * Every process starts on the machine that owns it, through the wire's `spawn`, `read-stream`, and
 * `kill` primitives, and its executable lookup and shell-selection facts come from that machine
 * through the `subprocess.*` request family. Batch consumers — the filesystem search tools, a
 * formatter, a repository operation — therefore run beside the files they touch while the harness
 * keeps the model, the Session, and the model-facing tools.
 *
 * The authenticated channel belongs to `ctx.endpoint` and is shared with every other provider in
 * this execution world. Losing it rejects the `done` of every process it carried: the helper's
 * kill-on-close Job already terminated those trees, and a replayed spawn would run the command twice.
 *
 * The endpoint carries batch standard input only. It writes the spec's `{ data }` once at spawn and
 * closes it, so an interactive protocol that writes to a running process (an LSP server, a
 * persistent shell) is rejected instead of hanging: those need the deferred terminal primitive.
 * @module @deepseek-ai/dsh-subprocess-endpoint
 */
import type { Volatile } from '@deepseek-ai/cordis'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  SubprocessError,
  SubprocessExecutableNotFoundError,
  SubprocessRuntime,
} from '@deepseek-ai/dsh-subprocess'
import type {
  SubprocessHandle,
  SubprocessSpawnSpec,
  SubprocessTerminalEnvironment,
  SubprocessTerminalHandle,
  SubprocessTerminalSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import { logSpillFailure, prepareManagedProcessBinding } from '@deepseek-ai/dsh-subprocess-local/output'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import type {} from '@deepseek-ai/dsh-endpoint'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  EndpointExecutionError,
  windowsCommandLine,
  type EndpointCallAnswer,
  type EndpointSessionApi,
  type SpawnFields,
} from '@deepseek-ai/dsh-windows-endpoint'
import { EndpointSubprocess, type SpillStorage } from './process.ts'
import {
  environmentFactsSchema,
  resolvedExecutableSchema,
  SUBPROCESS_OP_ENVIRONMENT,
  SUBPROCESS_OP_RESOLVE_EXECUTABLE,
} from './wire.ts'

/** Default bound on draining output the helper still buffers after a process settles. */
const DEFAULT_GRACE_MS = 3_000

/** Validated plugin configuration. */
export interface Config {
  /** Bound on draining output the helper still buffers after a process settles; at most `MAX_TIMER_DELAY_MS`. */
  graceMs: Volatile<number>
}

/**
 * Subprocess provider that starts processes on the Windows machine behind an execution endpoint.
 *
 * One authenticated channel is reused for every spawn and reopened through the service after it
 * ends. This provider never opens or closes that channel; its own state is the live process set and
 * the host-side spill directory its collectors write to.
 */
export class EndpointSubprocessRuntime extends SubprocessRuntime {
  static inject = ['endpoint']

  static Config = z.object({
    graceMs: z.number().default(DEFAULT_GRACE_MS).volatile(),
  })

  private readonly spill: SpillStorage
  private readonly live = new Set<EndpointSubprocess>()
  private disposed = false

  /**
   * @param ctx - the context this service registers as `ctx.subprocess` in.
   * @param config - validated plugin configuration.
   * @throws Error when the configured drain grace is unusable.
   */
  constructor(ctx: Context, readonly config: Config) {
    super(ctx)
    this.graceMs()
    const binding = prepareManagedProcessBinding({ onSpillFailure: logSpillFailure(ctx.logger, 'subprocess-endpoint') })
    this.spill = { dir: binding.spillDir, onFailure: binding.onSpillFailure }
    ctx.effect(() => async () => { await this.dispose() })
  }

  /**
   * Resolve one executable on the machine that owns the processes.
   * @param command - absolute path or bare `PATH` name in that machine's execution world.
   * @param env - explicit environment entries used for the lookup.
   * @param signal - aborts the remote lookup.
   * @returns the canonical executable path on that machine.
   * @throws SubprocessExecutableNotFoundError when the helper finds no executable file.
   * @throws EndpointExecutionError when the channel cannot answer.
   */
  override async resolveExecutable(
    command: string,
    env?: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<string> {
    const answer = await this.request(
      { op: SUBPROCESS_OP_RESOLVE_EXECUTABLE, command, ...env === undefined ? {} : { env } },
      signal,
    )
    if (!answer.ok) {
      if (answer.code === 'SUBPROCESS_EXECUTABLE_NOT_FOUND') {
        throw new SubprocessExecutableNotFoundError(answer.message)
      }
      if (answer.code === 'SUBPROCESS_INVALID_ARGV') throw new SubprocessError(answer.message, 'SUBPROCESS_INVALID_ARGV')
      throw new EndpointExecutionError(
        `the Windows helper could not resolve ${JSON.stringify(command)}: ${answer.message}`,
        'ENDPOINT_PROTOCOL',
      )
    }
    const parsed = resolvedExecutableSchema.safeParse(answer.value)
    if (!parsed.success) {
      throw new EndpointExecutionError('the Windows helper returned a malformed executable answer', 'ENDPOINT_PROTOCOL', { cause: parsed.error })
    }
    return parsed.data.path
  }

  /**
   * Read the shell-selection facts of the machine that owns the processes.
   * @param signal - aborts the remote inspection.
   * @returns the platform that interprets executable paths, and its default shell when known.
   * @throws EndpointExecutionError when the channel cannot answer.
   */
  override async terminalEnvironment(signal?: AbortSignal): Promise<SubprocessTerminalEnvironment> {
    const answer = await this.request({ op: SUBPROCESS_OP_ENVIRONMENT }, signal)
    if (!answer.ok) {
      throw new EndpointExecutionError(
        `the Windows helper could not report its environment: ${answer.message}`,
        'ENDPOINT_PROTOCOL',
      )
    }
    const parsed = environmentFactsSchema.safeParse(answer.value)
    if (!parsed.success) {
      throw new EndpointExecutionError('the Windows helper returned malformed environment facts', 'ENDPOINT_PROTOCOL', { cause: parsed.error })
    }
    return {
      platform: parsed.data.platform,
      ...parsed.data.defaultShell === undefined ? {} : { defaultShell: parsed.data.defaultShell },
    }
  }

  /**
   * Start one managed process on the endpoint machine.
   * @param spec - argv, directory, stdio dispositions, grace, cancellation, and environment.
   * @returns the live handle; its `done` settles on the helper's exit report.
   * @throws when this provider was disposed, the spec is invalid, the process is pre-aborted, or the
   *   stdio request needs a channel the endpoint does not carry.
   */
  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    if (this.disposed) {
      throw new EndpointExecutionError('the Windows endpoint subprocess provider was disposed', 'ENDPOINT_CLOSED')
    }
    validateSpec(spec)
    if (spec.stdio.stdin === 'pipe') {
      throw new SubprocessError(
        'the Windows endpoint writes standard input once at spawn and carries no interactive channel; '
        + 'pass { data } or ignore standard input',
        'SUBPROCESS_SPAWN_FAILED',
      )
    }
    if (spec.stdio.control === 'pipe') {
      throw new SubprocessError('the Windows endpoint carries no separate control channel', 'SUBPROCESS_SPAWN_FAILED')
    }
    const handle = new EndpointSubprocess({
      spec,
      fields: fieldsOf(spec),
      connect: () => this.connect(),
      graceMs: this.graceMs(),
      spill: this.spill,
      release: (settled) => { this.live.delete(settled) },
    })
    this.live.add(handle)
    return handle
  }

  /**
   * Reject terminal allocation: the endpoint carries no terminal primitive.
   * @param _spec - the terminal request this provider cannot serve.
   * @returns never; the returned promise always rejects.
   * @throws SubprocessError with code `SUBPROCESS_PTY_UNAVAILABLE`.
   */
  override spawnTerminal(_spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> {
    return Promise.reject(new SubprocessError(
      'the Windows endpoint carries no terminal primitive; mount a local terminal provider or wait for the endpoint '
      + 'terminal primitive',
      'SUBPROCESS_PTY_UNAVAILABLE',
    ))
  }

  /** The configured drain grace, validated on every use because the field is live. */
  private graceMs(): number {
    const graceMs = this.config.graceMs.get()
    if (!Number.isInteger(graceMs) || graceMs <= 0 || graceMs > MAX_TIMER_DELAY_MS) {
      throw new Error(`subprocess-endpoint: graceMs must be a positive integer no greater than ${MAX_TIMER_DELAY_MS}`)
    }
    return graceMs
  }

  /**
   * Send one subprocess fact request.
   * @param request - request body without the session-assigned id.
   * @param signal - stops waiting; a response that arrives afterwards is discarded.
   * @returns the extension's serialized answer.
   * @throws EndpointExecutionError when the channel is unavailable or the caller cancels.
   */
  private async request(
    request: { readonly op: string; readonly [field: string]: JsonValue },
    signal: AbortSignal | undefined,
  ): Promise<EndpointCallAnswer> {
    let session: EndpointSessionApi
    try {
      session = await this.connect()
    } catch (error) {
      throw transportFailure(error, signal)
    }
    try {
      return await session.call(request, signal)
    } catch (error) {
      throw transportFailure(error, signal)
    }
  }

  /**
   * The shared connection processes run over.
   * @returns a promise of the connection to use.
   * @throws EndpointExecutionError when this provider was disposed.
   */
  private connect(): Promise<EndpointSessionApi> {
    if (this.disposed) {
      return Promise.reject(new EndpointExecutionError('the Windows endpoint subprocess provider was disposed', 'ENDPOINT_CLOSED'))
    }
    return this.ctx.endpoint.connect()
  }

  /**
   * Terminate every live process and await its range.
   *
   * The channel is the connection service's to close, so this provider only sends the kill requests;
   * the service's later disposal closes the channel, whose remote Jobs terminate anything the
   * requests did not reach. A connection that already ended satisfies this the same way, so its
   * processes are treated as settled.
   */
  private async dispose(): Promise<void> {
    /* v8 ignore next -- activation runs this cleanup once; the guard keeps a direct second call safe. */
    if (this.disposed) return
    this.disposed = true
    const live = [...this.live]
    for (const handle of live) handle.terminate()
    await Promise.all(live.map(async (handle) => {
      try {
        await handle.waitForExit()
      } catch (error) {
        // waitForExit reports only this provider's own lost-range error, which means the helper's Job
        // already terminated the tree; any other failure is the connection service's to surface.
        /* v8 ignore next -- no other error class reaches this catch. */
        if (!(error instanceof EndpointExecutionError)) throw error
      }
    }))
    this.live.clear()
  }
}

/* jscpd:ignore-start -- the spec checks mirror `dsh-subprocess-local` by design so a caller hears the
   same failures from either provider; the seam's error vocabulary is the shared contract. */
/**
 * Validate one spawn spec the way the local provider does, so a caller hears the same failures.
 * @param spec - the spec to validate.
 * @throws Error for an unusable grace, a pre-aborted signal, or a missing program.
 */
function validateSpec(spec: SubprocessSpawnSpec): void {
  if (!Number.isFinite(spec.graceMs) || spec.graceMs <= 0 || spec.graceMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`subprocess graceMs must be a positive finite number no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  if (spec.signal?.aborted === true) {
    let reason = 'aborted'
    try {
      /* v8 ignore next -- an aborted signal always carries a reason; the fallback keeps the message stable. */
      reason = String(spec.signal.reason ?? reason)
    } catch (_reasonNotStringifiable) {
      // Arbitrary caller-owned reasons cannot escape the stable Error boundary.
    }
    const error = new Error(`aborted before spawn: ${reason}`)
    error.name = 'AbortError'
    throw error
  }
  const [program] = spec.argv
  if (program === undefined || program.length === 0) {
    throw new SubprocessError('invalid argv: expected a non-empty program name at argv[0]', 'SUBPROCESS_INVALID_ARGV')
  }
}
/* jscpd:ignore-end */

/**
 * Compose the spawn request the helper executes.
 * @param spec - the validated spec.
 * @returns the command line, directory, environment, and one-shot standard input.
 */
function fieldsOf(spec: SubprocessSpawnSpec): SpawnFields {
  // `'pipe'` standard input is refused before a handle is built, so only the batch shape reaches here.
  const stdin = typeof spec.stdio.stdin === 'object'
    ? Buffer.from(spec.stdio.stdin.data, 'utf8').toString('base64')
    : null
  return {
    commandLine: windowsCommandLine(spec.argv),
    cwd: spec.cwd,
    env: environmentOf(spec.env),
    stdin,
  }
}

/**
 * Convert one optional environment into wire entries, where `undefined` removes an inherited name.
 * @param env - explicit entries layered over the provider's base.
 * @returns the wire environment; an absent value becomes the removal marker.
 */
function environmentOf(env: NodeJS.ProcessEnv | undefined): Readonly<Record<string, string | null>> {
  const entries: Record<string, string | null> = {}
  for (const [key, value] of Object.entries(env ?? {})) entries[key] = value ?? null
  return entries
}

/**
 * Convert one transport failure into the stable error boundary.
 * @param error - failure from the connection or the request.
 * @param signal - the caller's signal, when it cancelled the wait.
 * @returns the error to throw.
 */
function transportFailure(error: unknown, signal: AbortSignal | undefined): Error {
  if (signal?.aborted === true) {
    const reason: unknown = signal.reason
    return reason instanceof Error ? reason : new Error('the endpoint request was aborted')
  }
  if (error instanceof Error) return error
  return new Error(String(error))
}

export default EndpointSubprocessRuntime
