/**
 * One published endpoint execution.
 *
 * A published process pulls both output streams continuously into bounded, spill-backed collectors,
 * which mirrors the local executor's collection: bytes keep accumulating while the caller is not
 * reading, memory stays at the configured cap, and the spill file keeps the complete stream until
 * its own cap. Termination, settlement, and first-cause classification stay host-owned: the helper
 * reports only what the operating system said.
 * @module @deepseek-ai/dsh-pwsh-endpoint/process
 */
import type { CollectedOutput, ShellExecSpec, ShellExecution, ShellProcess, ShellProcessRead, ShellProcessStatus, ShellRunResult } from '@deepseek-ai/dsh-shell'
import type { SubprocessOutputReader } from '@deepseek-ai/dsh-subprocess'
import type { OutputCollector } from '@deepseek-ai/dsh-subprocess-local/output'
import {
  MAX_STREAM_PAYLOAD_BYTES,
  OUTPUT_STREAM_STDERR,
  OUTPUT_STREAM_STDOUT,
  type EndpointSessionApi,
  type EndpointClose,
  type EndpointHandle,
  type ExitResult,
  type OutputStream,
} from '@deepseek-ai/dsh-windows-endpoint'

/** The outcome a published process settles with. */
type ExitOutcome =
  | { readonly kind: 'settled'; readonly exitCode: number | null; readonly signal: NodeJS.Signals | null }
  | { readonly kind: 'lost' }

/** Settings for one published process. */
export interface EndpointProcessOptions {
  /** Session that started the process and carries its frames. */
  readonly session: EndpointSessionApi
  /** Wire handle the helper assigned. */
  readonly handle: EndpointHandle
  /** Resolved execution settings, used for the result's echoed timeout. */
  readonly spec: ShellExecSpec
  /** Bounded collector for standard output. */
  readonly stdout: OutputCollector
  /** Bounded collector for standard error; provider notes are appended here. */
  readonly stderr: OutputCollector
  /** Bound on draining output still buffered remotely after the process settles. */
  readonly graceMs: number
  /** Execution signal whose abort terminates the process. */
  readonly signal: AbortSignal
  /** First-cause classification owned by the executor's deadline wiring. */
  readonly classify: () => { readonly timedOut: boolean; readonly aborted: boolean }
  /** Whether the executor's deadline or the caller's signal aborted. */
  readonly cancelled: () => boolean
  /** Clears the executor's deadline timer once this process settles. */
  readonly disarm: () => void
  /** Releases this process from the executor's live set. */
  readonly release: (process: EndpointProcess) => void
  /** Reports the settled process to the executor before `done` continues, for subclasses that attach execution facts. */
  readonly onSettled?: (process: ShellProcess, stderr: string, lost: boolean) => void
}

/**
 * One live endpoint execution.
 *
 * `done` settles after the helper reports the outcome and the buffered output was drained, and never
 * rejects: a lost connection settles the process as killed with a stage-neutral note on standard
 * error. `result()` rejects only when the process never started, which the executor reports through
 * {@link settledExecution} instead of this class.
 */
export class EndpointProcess implements ShellExecution {
  status: ShellProcessStatus = 'running'
  exitCode: number | null = null
  signal: NodeJS.Signals | null = null
  readonly observed: { readonly stdout: SubprocessOutputReader; readonly stderr: SubprocessOutputReader }
  readonly done: Promise<void>
  private readonly options: EndpointProcessOptions
  private readonly exit = Promise.withResolvers<ExitOutcome>()
  private readonly unsubscribeExit: () => void
  private readonly onAbort: () => void
  private readonly pump: Promise<void>
  private resultPromise: Promise<ShellRunResult> | undefined
  private stdoutOffset = 0
  private stderrOffset = 0
  private exitSettled = false
  private stoppedDraining = false
  private drained = false

  /**
   * @param options - the published handle and the budgets its execution runs under.
   */
  constructor(options: EndpointProcessOptions) {
    this.options = options
    this.observed = {
      stdout: { readFrom: fromByte => options.stdout.readFrom(fromByte) },
      stderr: { readFrom: fromByte => options.stderr.readFrom(fromByte) },
    }
    this.unsubscribeExit = options.session.register(options.handle, (result) => { this.receiveExit(result) })
    this.onAbort = (): void => { this.requestTermination() }
    options.signal.addEventListener('abort', this.onAbort, { once: true })
    void options.session.closed.then((close) => { this.connectionLost(close) })
    this.pump = this.runPump()
    this.done = this.finish()
  }

  /**
   * Terminate the process on the caller's behalf.
   * @returns false when the process had already finished, true when termination was requested.
   */
  kill(): boolean {
    if (this.status !== 'running') return false
    this.status = 'killed'
    this.requestTermination()
    return true
  }

  /**
   * Read the output produced since the previous read.
   * @returns the consuming delta, its lossiness, and any available spill paths.
   */
  readOutput(): ShellProcessRead {
    const out = this.options.stdout.readFrom(this.stdoutOffset)
    const err = this.options.stderr.readFrom(this.stderrOffset)
    this.stdoutOffset = out.nextOffset
    this.stderrOffset = err.nextOffset
    // A single newline between sections: stdout chunks usually end with one already.
    const separator = out.text.length > 0 && !out.text.endsWith('\n') ? '\n' : ''
    return {
      delta: out.text + (err.text.length > 0 ? `${separator}[stderr]\n${err.text}` : ''),
      lossy: out.lossy || err.lossy,
      ...out.spillPath !== undefined ? { stdoutSpillPath: out.spillPath } : {},
      ...err.spillPath !== undefined ? { stderrSpillPath: err.spillPath } : {},
    }
  }

  /**
   * The settled foreground result, with split streams and first-cause classification.
   * @returns the result, which resolves for every outcome the process itself produced.
   */
  result(): Promise<ShellRunResult> {
    this.resultPromise ??= this.done.then(() => ({
      exitCode: this.exitCode,
      signal: this.signal,
      ...this.options.classify(),
      timeoutMs: this.options.spec.timeoutMs,
      stdout: this.options.stdout.finalize(),
      stderr: this.options.stderr.finalize(),
    }))
    return this.resultPromise
  }

  /**
   * Send the termination request for this handle.
   */
  private requestTermination(): void {
    if (this.exitSettled) return
    void this.options.session.kill(this.options.handle).then((answer) => {
      if (answer.kind === 'refused') {
        this.abandon(`the Windows endpoint no longer knew the process when asked to terminate it: ${answer.error.message}`)
      }
    })
  }

  /**
   * Record the exit the helper reported.
   * @param result - the helper's settled outcome.
   */
  private receiveExit(result: ExitResult): void {
    /* v8 ignore next -- the session delivers at most one exit per handle, and a lost connection settles the outcome first. */
    if (this.exitSettled) return
    this.exitSettled = true
    this.exit.resolve({
      kind: 'settled',
      exitCode: result.code ?? null,
      signal: result.signal === undefined ? null : result.signal as NodeJS.Signals,
    })
  }

  /**
   * Settle this process as killed because the connection carrying it ended.
   * @param close - reason the channel stopped carrying frames.
   */
  private connectionLost(close: EndpointClose): void {
    this.abandon(close.kind === 'failed'
      ? `the Windows endpoint connection failed before the process reported an outcome: ${close.error.message}`
      : 'the Windows endpoint connection closed before the process reported an outcome')
  }

  /**
   * Settle this process with a stage-neutral note the recording path can carry.
   * @param note - note appended to standard error as its final text.
   */
  private abandon(note: string): void {
    if (this.exitSettled) return
    this.exitSettled = true
    const snapshot = this.options.stderr.snapshot()
    const last = snapshot.bytes[snapshot.bytes.length - 1]
    const separator = snapshot.totalBytes > 0 && last !== 0x0a ? '\n' : ''
    this.options.stderr.push(Buffer.from(`${separator}${note}`, 'utf8'))
    this.exit.resolve({ kind: 'lost' })
  }

  /**
   * Pump both output streams to their end.
   * @returns a promise that resolves once neither stream can deliver more output.
   */
  private async runPump(): Promise<void> {
    await Promise.all([
      this.drain(OUTPUT_STREAM_STDOUT, this.options.stdout),
      this.drain(OUTPUT_STREAM_STDERR, this.options.stderr),
    ])
    this.drained = true
  }

  /**
   * Pull one output stream until its end, a failed pull, or the drain bound.
   * @param stream - output stream to pull.
   * @param collector - collector receiving each payload.
   */
  private async drain(stream: OutputStream, collector: OutputCollector): Promise<void> {
    while (!this.stoppedDraining) {
      const answer = await this.options.session.read(this.options.handle, stream, MAX_STREAM_PAYLOAD_BYTES)
      // The drain bound can expire while this pull is in flight, and `finalize` seals the collectors
      // at that point: a payload that arrives afterwards has no collector left to append to.
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- settlement can set the flag while this pull awaits.
      if (this.stoppedDraining || answer.kind === 'failed') return
      if (answer.payload.length > 0) collector.push(answer.payload)
      if (answer.eof) return
    }
  }

  /**
   * Await the buffered output without letting a pipe that never closes hold settlement open.
   */
  private async drainRemaining(): Promise<void> {
    if (this.drained) return
    const grace = Promise.withResolvers<void>()
    const timer = setTimeout(() => { grace.resolve() }, this.options.graceMs)
    await Promise.race([this.pump, grace.promise])
    clearTimeout(timer)
    this.stoppedDraining = true
  }

  /**
   * Settle the handle and release everything the execution held.
   * @param outcome - the recorded exit outcome.
   */
  private finalize(outcome: ExitOutcome): void {
    this.unsubscribeExit()
    this.options.signal.removeEventListener('abort', this.onAbort)
    this.options.disarm()
    if (outcome.kind === 'lost') {
      this.status = 'killed'
      this.exitCode = null
      this.signal = null
    } else {
      this.exitCode = outcome.exitCode
      this.signal = outcome.signal
      // Any signal termination is killed, including a command signaling itself.
      if (this.status === 'running') {
        this.status = this.options.cancelled() || outcome.signal !== null ? 'killed' : 'completed'
      }
    }
    this.options.stdout.seal()
    this.options.stderr.seal()
    // Facts land before `done` continues, so a consumer awaiting `done` can read them; the sealed
    // stderr still holds its retained tail plus any stage-neutral note.
    this.options.onSettled?.(this, this.options.stderr.snapshot().bytes.toString('utf8'), outcome.kind === 'lost')
    this.options.release(this)
  }

  /** Settle the handle once the outcome and its buffered output are known. */
  private async finish(): Promise<void> {
    const outcome = await this.exit.promise
    await this.drainRemaining()
    this.finalize(outcome)
  }
}

/** Why an execution never published a process. */
export type SettledExecutionReason =
  | { readonly kind: 'expired' }
  | { readonly kind: 'spawn-failed'; readonly error: Error; readonly note: string }

/**
 * Build the handle of an execution that has no live process: a deadline that fired before the
 * spawn round trip returned, or a spawn the helper refused.
 *
 * The handle settles immediately. `done` never rejects; `result()` rejects only for the refused
 * spawn, which is the seam's infrastructure-failure case, while an expiry resolves as `timedOut`
 * with empty output. A refused spawn leaves its note on standard error for both the consuming read
 * and the offset readers, exactly as the local executor reports a provider failure.
 * @param spec - the resolved execution settings.
 * @param reason - why the execution never published a process.
 * @returns the settled handle.
 */
export function settledExecution(spec: ShellExecSpec, reason: SettledExecutionReason): ShellExecution {
  const note = reason.kind === 'spawn-failed' ? reason.note : ''
  const noteBytes = Buffer.from(note, 'utf8')
  const empty: SubprocessOutputReader = { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) }
  const noteReader: SubprocessOutputReader = {
    readFrom: fromByte => ({
      text: noteBytes.subarray(Math.min(fromByte, noteBytes.length)).toString('utf8'),
      nextOffset: noteBytes.length,
      lossy: false,
    }),
  }
  const stdout: CollectedOutput = { text: '', truncated: false }
  let noteRead = false
  let resultPromise: Promise<ShellRunResult> | undefined
  return {
    status: 'killed',
    exitCode: null,
    signal: null,
    observed: { stdout: empty, stderr: noteReader },
    done: Promise.resolve(),
    readOutput: () => {
      const delta = noteRead ? '' : note
      noteRead = true
      return { delta, lossy: false }
    },
    kill: () => false,
    result: () => {
      resultPromise ??= reason.kind === 'expired'
        ? Promise.resolve({
          exitCode: null,
          signal: null,
          timedOut: true,
          aborted: false,
          timeoutMs: spec.timeoutMs,
          stdout,
          stderr: { text: '', truncated: false },
        })
        // The spawn failure is this execution's infrastructure failure; callers that never ask for
        // the result observe the note on the read path instead.
        : Promise.reject(reason.error)
      return resultPromise
    },
  }
}
