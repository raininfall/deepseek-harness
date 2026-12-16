/**
 * Sandbox-consuming PowerShell executor for a Windows execution endpoint — the remote twin of
 * `@deepseek-ai/dsh-pwsh-sandbox`. It wraps the exact endpoint pwsh argv through `ctx.sandbox`
 * before the command line is joined, inherits the plain endpoint executor's deadline, cancellation,
 * and settlement semantics, and reports the same `sandbox` facts (`mode`, `denied`, `enforcement`,
 * `runnerFailed`) on the tool report and the background handle, so a confined remote command and a
 * confined local command differ only in where the process ran.
 *
 * Runner failure has one evidence channel here: the confined spawn is refused on the REMOTE machine,
 * so the local attribution (`isRunnerSpawnFailure` against this host's filesystem) cannot exist. The
 * provider's wrap reports its own failure through its `runnerFailureRules` exit gate and fatal
 * stderr line, and that settled evidence is what a foreground call throws
 * `SANDBOX_UNAVAILABLE` for and what a background handle marks `runnerFailed`. A refusal the helper
 * reports (a spawn the wire carries back as `ENDPOINT_SPAWN_FAILED`) is never attributed to the
 * runner: on Windows a missing working directory and a missing runner program both surface as
 * `spawn <program> ENOENT`, so no local evidence separates them. Such a spawn keeps the plain
 * executor's settlement — the handle carries the refusal's note, `result()` rejects, and the report
 * says only that the confined mode was requested.
 * @module @deepseek-ai/dsh-pwsh-endpoint/sandbox
 */

import { Context } from '@deepseek-ai/cordis'
import type { ShellExecRequest, ShellExecSpec, ShellExecution, ShellProcess, ShellRunResult } from '@deepseek-ai/dsh-shell'
import { SandboxUnavailableError } from '@deepseek-ai/dsh-sandbox'
import type {
  ConfinedArgv,
  ConfinedSandboxMode,
  RunnerFailureRule,
  SandboxEnforcement,
  SandboxExecutionPolicy,
  SandboxMode,
  SandboxPolicy,
} from '@deepseek-ai/dsh-sandbox'
import { classifyRunnerFailure, matchesSignature } from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { PwshEndpointExecutor } from './index.ts'
import type { Config as EndpointConfig } from './index.ts'

/** Plugin config: the endpoint executor's knobs, verbatim. */
export type Config = EndpointConfig

/**
 * Registers as `ctx.shell` in place of the plain endpoint executor and requires a `ctx.sandbox`
 * provider (for a Windows endpoint, `@deepseek-ai/dsh-windows-endpoint/sandbox`) plus
 * `ctx.sandboxPolicy`; the tool layer owns escalation approval and denial rendering exactly as it
 * does for the local confining executor.
 */
/* jscpd:ignore-start -- deliberate call-for-call mirror of dsh-pwsh-sandbox's executor; the two
   differ only where remote execution forbids host-local evidence (see the module header). */
export class SandboxPwshEndpointExecutor extends PwshEndpointExecutor {
  static override inject = ['endpoint', 'sandbox', 'sandboxPolicy']

  private readonly mode: SandboxMode
  /**
   * Per-process confinement facts retained until settlement. Providers may vary enforcement and
   * diagnostic dialect between overlapping calls, so a shared latest-wrap value would classify a
   * process against the wrong facts. Unconfined processes have no entry.
   */
  private readonly processFacts = new Map<ShellProcess, {
    mode: ConfinedSandboxMode
    enforcement: SandboxEnforcement
    denialSignatures: readonly string[]
    runnerFailureRules: readonly RunnerFailureRule[]
  }>()

  /**
   * @param ctx - the context this service registers as `ctx.shell` in.
   * @param config - validated plugin configuration.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx, config)
    // The default mode is the capability fact used for schema advertisement;
    // actual tool executions carry their resolved per-call policy.
    this.mode = ctx.sandboxPolicy.defaultMode
  }

  /** The configured default mode — the capability fact the tool layer reads. */
  override get sandboxMode(): SandboxMode {
    return this.mode
  }

  /**
   * Stamp a complete per-call policy onto the spec. Tool calls supply the calling session's
   * resolved mode and root; lower-level callers fall back to the deployment policy.
   * @param request - the caller's request.
   * @returns the fully-specified spec with its sandbox policy defaulted.
   */
  override resolve(request: ShellExecRequest): ShellExecSpec {
    return { ...super.resolve(request), sandboxPolicy: request.sandboxPolicy ?? this.ctx.sandboxPolicy.resolve() }
  }

  /**
   * Start the command under its policy: `danger-full-access` runs the plain unwrapped invocation,
   * a confined mode wraps the argv through `ctx.sandbox` inside the deadline wiring, and every
   * projection carries the resulting facts.
   * @param spec - a resolved spec from {@link resolve}, never a raw request.
   * @returns the published or settled handle with its decorated `result()` projection.
   * @throws the parent's preparation and cancellation failures, and `SandboxUnavailableError` from
   *   a confined foreground run whose runner failed before the command could start.
   */
  override async execute(spec: ShellExecSpec): Promise<ShellExecution> {
    const policy = spec.sandboxPolicy as SandboxExecutionPolicy
    const { mode } = policy
    if (mode === 'danger-full-access') {
      return SandboxPwshEndpointExecutor.decorateResult(
        await super.execute(spec),
        result => ({ ...result, sandbox: { mode, denied: false } }),
      )
    }
    let confined: ConfinedArgv | undefined
    const ex = await this.executeArgv(spec, async (signal) => {
      const prepared = await this.confine(spec, policy, mode, signal)
      signal.throwIfAborted()
      confined = prepared
      return prepared.argv
    }, (process, spawnRefused) => {
      const facts = confined as ConfinedArgv
      this.processFacts.set(process, {
        mode,
        enforcement: facts.enforcement,
        denialSignatures: facts.denialSignatures,
        runnerFailureRules: facts.runnerFailureRules,
      })
      // A refused spawn never reaches the published process's settlement hook,
      // so its facts are stamped here: nothing ran, and the note carries no
      // denial or runner evidence to classify.
      if (spawnRefused) this.stamp(process, '', true)
    })
    return SandboxPwshEndpointExecutor.decorateResult(ex, (result) => {
      if (confined === undefined) return { ...result, sandbox: { mode, denied: false } }
      const { enforcement, denialSignatures, runnerFailureRules } = confined
      // Runner failure outranks denial because the command did not run. Carry
      // the matched fatal line, not an informational line that preceded it.
      const runnerFailure = classifyRunnerFailure(result.exitCode, result.stderr.text, runnerFailureRules)
      if (runnerFailure !== undefined) {
        throw new SandboxUnavailableError(mode, runnerFailure.detail)
      }
      return { ...result, sandbox: { mode, denied: matchesSignature(result.exitCode, result.stderr.text, denialSignatures), enforcement } }
    }, (error) => {
      // An upstream abort remains cancellation even when it prevents spawn.
      if (spec.signal?.aborted === true) spec.signal.throwIfAborted()
      throw error
    })
  }

  /**
   * Decorate the handle's foreground projection in place, memoized once. The handle keeps its
   * identity (never wrapped in a second object) because the per-process facts and the settlement
   * hook key on the exact instance.
   * @param ex - the published or settled handle.
   * @param map - the projection applied once to the settled result.
   * @param mapError - the rejection handler applied once to a failed projection.
   * @returns the same handle with its `result()` replaced.
   */
  private static decorateResult(
    ex: ShellExecution,
    map: (result: ShellRunResult) => ShellRunResult,
    mapError?: (error: unknown) => never,
  ): ShellExecution {
    const base = ex.result.bind(ex)
    let decorated: Promise<ShellRunResult> | undefined
    ex.result = () => {
      decorated ??= base().then(map, mapError)
      return decorated
    }
    return ex
  }

  /**
   * Stamp per-process sandbox facts before `done` settles. Full-access processes have no facts;
   * a lost connection and signal deaths are not denials.
   * @param process - the settled process handle.
   * @param stderr - the settled stderr text used for classification.
   */
  protected override onProcessSettled(process: ShellProcess, stderr: string, lost: boolean): void {
    this.stamp(process, stderr, lost)
  }

  /**
   * Classify one settled process against its wrap's facts and record the result on the handle.
   * @param process - the settled process handle.
   * @param stderr - the settled stderr text used for classification.
   * @param unproven - whether the process settled without exit evidence from the remote machine —
   *   a refused spawn or a connection that ended before an outcome — leaving nothing to classify.
   */
  private stamp(process: ShellProcess, stderr: string, unproven: boolean): void {
    const facts = this.processFacts.get(process)
    if (facts === undefined) return
    this.processFacts.delete(process)
    // A settlement with no exit evidence has no exit code and no runner report, so the only honest
    // facts are that the confined mode was requested and the command's outcome is unknown: not a
    // denial, not a runner failure.
    const runnerFailed = !unproven && classifyRunnerFailure(process.exitCode, stderr, facts.runnerFailureRules) !== undefined
    process.sandbox = {
      mode: facts.mode,
      denied: !runnerFailed && matchesSignature(process.exitCode, stderr, facts.denialSignatures),
      enforcement: facts.enforcement,
      ...(runnerFailed ? { runnerFailed } : {}),
    }
  }

  /**
   * Wrap one endpoint pwsh invocation via the `ctx.sandbox` provider. Provider errors propagate
   * unchanged; the returned argv is joined into the command line the helper spawns.
   * @param spec - resolved execution settings whose pwsh argv is confined.
   * @param policy - the resolved per-call execution policy.
   * @param mode - the confined mode this execution runs under.
   * @param signal - cancellation of confinement preparation.
   * @returns the provider's exact argv and settlement-classification facts.
   */
  private confine(
    spec: ShellExecSpec,
    policy: SandboxExecutionPolicy,
    mode: ConfinedSandboxMode,
    signal: AbortSignal,
  ): Promise<ConfinedArgv> {
    // Every path the target compares is a path there: the workspace root becomes the call's
    // directory on the Windows machine, the same derivation `remoteSandboxPolicy` makes for other
    // remote runs. Host-side `additionalWritableRoots` name no remote directory and are dropped;
    // the session identity travels because the provider keys the remote profile per calling session.
    const remote: SandboxPolicy = {
      mode,
      workspaceRoot: spec.workdir,
      ...policy.sessionId !== undefined ? { sessionId: policy.sessionId } : {},
    }
    return this.ctx.sandbox.confine(this.argv(spec), remote, signal)
  }
}
/* jscpd:ignore-end */

export default SandboxPwshEndpointExecutor
