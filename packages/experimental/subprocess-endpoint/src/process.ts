/**
 * One endpoint subprocess and its helper-side process tree.
 *
 * Every stream is pulled: collected streams are drained into bounded, spill-backed collectors so
 * output keeps arriving while the caller is not reading, and a piped stream is pulled by its consumer
 * on demand, so a consumer that stops reading blocks the process instead of growing host memory.
 * Termination, settlement, and provider-failure reporting stay host-owned; the helper reports only
 * what the operating system said.
 *
 * A process that never started rejects `done` and leaves nothing behind. A lost connection rejects
 * `done` as well: the helper's kill-on-close Job already terminated the tree, and a replayed spawn
 * would run the command twice.
 * @module @deepseek-ai/dsh-subprocess-endpoint/process
 */
import { Readable, type Duplex, type Writable } from 'node:stream'
import type {
  SubprocessCollectedOutputs,
  SubprocessHandle,
  SubprocessOutcome,
  SubprocessOutputReader,
  SubprocessSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import { OutputCollector, type SpillFailureReporter } from '@deepseek-ai/dsh-subprocess-local/output'
import {
  EndpointExecutionError,
  MAX_STREAM_PAYLOAD_BYTES,
  OUTPUT_STREAM_STDERR,
  OUTPUT_STREAM_STDOUT,
  type EndpointClose,
  type EndpointHandle,
  type EndpointSessionApi,
  type ExitResult,
  type OutputStream,
  type SpawnAnswer,
  type SpawnFields,
} from '@deepseek-ai/dsh-windows-endpoint'

/** The outcome one process settles with, before provider failures are converted into a rejection. */
type ExitOutcome =
  | { readonly kind: 'exit'; readonly exitCode: number | null; readonly signal: NodeJS.Signals | null }
  | { readonly kind: 'lost'; readonly error: Error }

/** The connection and helper handle once the spawn round trip completed. */
interface Launched {
  /** Connection carrying the process's frames. */
  readonly session: EndpointSessionApi
  /** Wire handle the helper assigned. */
  readonly handle: EndpointHandle
}

/** Host-side spill storage for collected streams. */
export interface SpillStorage {
  /** Private directory receiving spill files. */
  readonly dir: string
  /** Owner-side report of a spill open or write failure. */
  readonly onFailure: SpillFailureReporter
}

/** Settings for one endpoint subprocess. */
export interface EndpointSubprocessOptions {
  /** The fully-specified spec this process was spawned from. */
  readonly spec: SubprocessSpawnSpec
  /** The spawn request the helper executes. */
  readonly fields: SpawnFields
  /** Opens the shared channel this process uses. */
  readonly connect: () => Promise<EndpointSessionApi>
  /** Bound on draining output the helper still buffers after the process settles. */
  readonly graceMs: number
  /** Host-side spill storage, or undefined to keep collected output in memory only. */
  readonly spill: SpillStorage | undefined
  /** Releases this process from the provider's live set once it settled. */
  readonly release: (process: EndpointSubprocess) => void
}

/**
 * One live endpoint subprocess.
 *
 * `done` resolves once the helper reported the outcome and the collected output was drained, and
 * rejects when the process never started or the connection carrying it ended. `waitForExit` reports
 * the same managed range: the helper terminates the tree when the process settles, so a settled
 * process means an empty range.
 */
export class EndpointSubprocess implements SubprocessHandle {
  readonly stdin: Writable | undefined = undefined
  readonly stdout: Readable | undefined
  readonly stderr: Readable | undefined
  readonly control: Duplex | undefined = undefined
  readonly collected: SubprocessCollectedOutputs
  readonly done: Promise<SubprocessOutcome>
  /** Resolves once this process left the provider's live set, whether or not it succeeded. */
  readonly finished: Promise<void>
  private readonly options: EndpointSubprocessOptions
  private readonly collectors: { readonly stdout: OutputCollector | undefined; readonly stderr: OutputCollector | undefined }
  private readonly started: Promise<Launched>
  private readonly exit = Promise.withResolvers<ExitOutcome>()
  private readonly finishedSignal = Promise.withResolvers<void>()
  private readonly launch = new AbortController()
  private readonly onAbort: () => void
  private readonly pumps: Promise<void>[] = []
  private unsubscribeExit: () => void = () => {}
  private launched: Launched | undefined
  private lostError: Error | undefined
  private exitSeen = false
  private settled = false
  private stopPumping = false

  /**
   * @param options - the resolved spawn request and the budgets its execution runs under.
   */
  constructor(options: EndpointSubprocessOptions) {
    this.options = options
    this.collectors = {
      stdout: collectorFor(options.spec.stdio.stdout, 'stdout', options.spill),
      stderr: collectorFor(options.spec.stdio.stderr, 'stderr', options.spill),
    }
    this.collected = {
      ...this.collectors.stdout === undefined ? {} : { stdout: readerOf(this.collectors.stdout) },
      ...this.collectors.stderr === undefined ? {} : { stderr: readerOf(this.collectors.stderr) },
    }
    this.stdout = options.spec.stdio.stdout === 'pipe' ? Readable.from(this.pull(OUTPUT_STREAM_STDOUT), { objectMode: false }) : undefined
    this.stderr = options.spec.stdio.stderr === 'pipe' ? Readable.from(this.pull(OUTPUT_STREAM_STDERR), { objectMode: false }) : undefined
    this.onAbort = (): void => { this.terminate() }
    options.spec.signal?.addEventListener('abort', this.onAbort, { once: true })
    this.finished = this.finishedSignal.promise
    this.started = this.start()
    void this.started.catch(() => {})
    this.done = this.finish()
    void this.done.catch(() => {})
  }

  /**
   * Begin the provider's termination procedure on the process tree. Idempotent.
   *
   * A process whose spawn round trip is still in flight is cancelled at its next checkpoint; a
   * process already started receives a `kill` request, and the helper terminates the Job that holds
   * its tree.
   */
  terminate(): void {
    if (this.settled) return
    const launched = this.launched
    if (launched === undefined) {
      this.launch.abort(cancellation('the endpoint subprocess was terminated before it started'))
      return
    }
    void launched.session.kill(launched.handle).then((answer) => {
      if (answer.kind === 'refused') this.abandon(answer.error.message)
    })
  }

  /**
   * Wait until the helper-reported process and the tree its Job held are gone.
   * @param signal - optional bound for the wait.
   * @returns `true` when the range is empty, `false` when the signal aborted first.
   * @throws EndpointExecutionError when the connection ended before the helper reported an outcome,
   *   because this provider can no longer observe the range.
   */
  async waitForExit(signal?: AbortSignal): Promise<boolean> {
    if (this.settled) return this.reportedExit()
    if (signal?.aborted === true) return false
    const cancelled = Promise.withResolvers<boolean>()
    const abort = (): void => { cancelled.resolve(false) }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      const settledFirst = await Promise.race([this.finished.then(() => true), cancelled.promise])
      if (!settledFirst) return false
    } finally {
      signal?.removeEventListener('abort', abort)
    }
    return this.reportedExit()
  }

  /**
   * Report the settled range, converting an unobservable one into the seam's documented failure.
   * @returns true when the range is empty.
   * @throws the stored failure when the connection ended before the outcome was reported.
   */
  private reportedExit(): boolean {
    if (this.lostError !== undefined) throw this.lostError
    return true
  }

  /**
   * Open the channel and send the spawn request.
   * @returns the connection and handle once the helper accepted the process.
   * @throws the caller's cancellation, or the helper's refusal, before or during the round trip.
   */
  private async start(): Promise<Launched> {
    const session = await this.awaitLaunch(this.options.connect(), 'its connection opened')
    const spawning = session.spawn(this.options.fields)
    let answer: SpawnAnswer
    try {
      answer = await this.awaitLaunch(spawning, 'its process started')
    } catch (error) {
      // The request is already on the wire, so a process it starts afterwards must not run unreported.
      void spawning.then((late) => {
        if (late.kind === 'spawned') void session.kill(late.handle)
      })
      throw error
    }
    if (answer.kind !== 'spawned') throw answer.error
    const launched: Launched = { session, handle: answer.handle }
    this.launched = launched
    this.unsubscribeExit = session.register(launched.handle, (result) => { this.receiveExit(result) })
    void session.closed.then((close) => { this.connectionLost(close) })
    this.startPumps(launched)
    return launched
  }

  /**
   * Await one launch step under this process's cancellation checkpoint.
   * @param promise - step to await.
   * @param phase - phase named by the cancellation failure.
   * @returns the step's value.
   * @throws the cancellation reason when `terminate` fired first.
   */
  /* jscpd:ignore-start -- a launch checkpoint over this process's own cancellation error, not the
   commands bridge's abort wrapper: the phase text and rejection normalization belong here. */
  private awaitLaunch<T>(promise: Promise<T>, phase: string): Promise<T> {
    const signal = this.launch.signal
    /* v8 ignore next -- the first checkpoint registers the abort listener before any caller can fire. */
    if (signal.aborted) return Promise.reject(cancellation(`the endpoint subprocess was terminated before ${phase}`))
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => { reject(cancellation(`the endpoint subprocess was terminated before ${phase}`)) }
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then((value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      }, (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error instanceof Error ? error : new Error(String(error)))
      })
    })
  }
  /* jscpd:ignore-end */

  /**
   * Start the collectors and inherit streams that must be drained as the process runs.
   * @param launched - the accepted process.
   */
  private startPumps(launched: Launched): void {
    const stdoutMode = this.options.spec.stdio.stdout
    const stderrMode = this.options.spec.stdio.stderr
    if (stdoutMode === 'inherit') {
      this.pumps.push(this.drainInto(launched, OUTPUT_STREAM_STDOUT, (chunk) => { process.stdout.write(chunk) }))
    } else if (typeof stdoutMode === 'object') {
      const collector = this.collectors.stdout
      /* v8 ignore next -- a collect mode always built its collector in the constructor. */
      if (collector !== undefined) this.pumps.push(this.drainInto(launched, OUTPUT_STREAM_STDOUT, (chunk) => { collector.push(chunk) }))
    }
    if (stderrMode === 'inherit') {
      this.pumps.push(this.drainInto(launched, OUTPUT_STREAM_STDERR, (chunk) => { process.stderr.write(chunk) }))
    } else if (typeof stderrMode === 'object') {
      const collector = this.collectors.stderr
      /* v8 ignore next -- a collect mode always built its collector in the constructor. */
      if (collector !== undefined) this.pumps.push(this.drainInto(launched, OUTPUT_STREAM_STDERR, (chunk) => { collector.push(chunk) }))
    }
  }

  /**
   * Pull one collected or inherited stream to its end.
   * @param launched - the accepted process.
   * @param stream - output stream to pull.
   * @param accept - receives each payload in order.
   */
  private async drainInto(launched: Launched, stream: OutputStream, accept: (chunk: Buffer) => void): Promise<void> {
    while (!this.stopPumping) {
      const answer = await launched.session.read(launched.handle, stream, MAX_STREAM_PAYLOAD_BYTES)
      // Settlement stops pumping while a pull is still in flight, and `release` seals the collectors
      // at that point: a payload that arrives afterwards has no collector left to append to.
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- settlement can set the flag while this pull awaits.
      if (this.stopPumping || answer.kind === 'failed') return
      if (answer.payload.length > 0) accept(answer.payload)
      if (answer.eof) return
    }
  }

  /**
   * Pull one piped stream in delivery order, advancing only when its consumer asks for data.
   * @param stream - output stream to pull.
   * @returns the stream's payloads.
   */
  private async *pull(stream: OutputStream): AsyncGenerator<Buffer> {
    const launched = await this.started
    for (;;) {
      const answer = await launched.session.read(launched.handle, stream, MAX_STREAM_PAYLOAD_BYTES)
      if (answer.kind === 'failed') throw answer.error
      if (answer.payload.length > 0) yield answer.payload
      if (answer.eof) return
    }
  }

  /**
   * Record the exit the helper reported.
   * @param result - the helper's settled outcome.
   */
  private receiveExit(result: ExitResult): void {
    /* v8 ignore next -- the session delivers at most one exit per handle. */
    if (this.exitSeen) return
    this.exitSeen = true
    this.exit.resolve({
      kind: 'exit',
      exitCode: result.code ?? null,
      signal: result.signal === undefined ? null : result.signal as NodeJS.Signals,
    })
  }

  /**
   * Settle this process as unobservable because the connection carrying it ended.
   * @param close - reason the channel stopped carrying frames.
   */
  private connectionLost(close: EndpointClose): void {
    if (this.exitSeen) return
    this.exitSeen = true
    this.exit.resolve({
      kind: 'lost',
      error: new EndpointExecutionError(
        close.kind === 'failed'
          ? `the Windows endpoint connection failed before the process reported an outcome: ${close.error.message}`
          : 'the Windows endpoint connection closed before the process reported an outcome',
        'ENDPOINT_CLOSED',
      ),
    })
  }

  /**
   * Settle this process as unobservable because the helper no longer knew the handle.
   * @param message - the helper's refusal text.
   */
  private abandon(message: string): void {
    /* v8 ignore next -- a refused kill answers an unresolved exit; a settled process asks for none. */
    if (this.exitSeen) return
    this.exitSeen = true
    this.exit.resolve({
      kind: 'lost',
      error: new EndpointExecutionError(`the Windows helper refused the termination request: ${message}`, 'ENDPOINT_KILL_FAILED'),
    })
  }

  /**
   * Settle the outcome once the process and its buffered output are known.
   * @returns the process's exit facts.
   * @throws the launch failure, or the provider failure that ended the connection.
   */
  private async finish(): Promise<SubprocessOutcome> {
    try {
      await this.started
      const outcome = await this.exit.promise
      if (outcome.kind === 'exit') await this.awaitPumps()
      if (outcome.kind === 'lost') this.lostError = outcome.error
      this.release()
      if (outcome.kind === 'lost') throw outcome.error
      return { exitCode: outcome.exitCode, signal: outcome.signal }
    } catch (error) {
      this.release()
      throw error
    }
  }

  /**
   * Wait for the drain pumps, bounded by the configured grace so a pipe a survivor holds open cannot
   * keep settlement waiting.
   */
  private async awaitPumps(): Promise<void> {
    if (this.pumps.length === 0) return
    const grace = Promise.withResolvers<void>()
    const timer = setTimeout(() => { grace.resolve() }, this.options.graceMs)
    try {
      await Promise.race([Promise.all(this.pumps), grace.promise])
    } finally {
      clearTimeout(timer)
    }
  }

  /** Release the subscriptions, collectors, and live-set registration this process held. */
  private release(): void {
    if (this.settled) return
    this.settled = true
    this.stopPumping = true
    this.unsubscribeExit()
    this.options.spec.signal?.removeEventListener('abort', this.onAbort)
    this.collectors.stdout?.seal()
    this.collectors.stderr?.seal()
    this.options.release(this)
    this.finishedSignal.resolve()
  }
}

/**
 * Build the collector one stdio disposition asks for.
 * @param mode - stdout or stderr disposition.
 * @param label - stream label used by spill files and failure reports.
 * @param spill - host-side spill storage, or undefined to keep the tail in memory.
 * @returns the collector, or undefined for piped and inherited streams.
 */
function collectorFor(
  mode: SubprocessSpawnSpec['stdio']['stdout'],
  label: 'stdout' | 'stderr',
  spill: SpillStorage | undefined,
): OutputCollector | undefined {
  if (typeof mode !== 'object') return undefined
  return new OutputCollector(mode.maxBytes, label, mode.spill === undefined || spill === undefined
    ? undefined
    : { maxBytes: mode.spill.maxBytes, dir: spill.dir, onFailure: spill.onFailure })
}

/**
 * Wrap one collector in the seam's offset-based reader.
 * @param collector - collector backing the stream.
 * @returns the reader the seam exposes.
 */
function readerOf(collector: OutputCollector): SubprocessOutputReader {
  return { readFrom: fromByte => collector.readFrom(fromByte) }
}

/**
 * Build the cancellation error for one launch checkpoint.
 * @param message - failure text naming the phase.
 * @returns the error to reject with.
 */
function cancellation(message: string): Error {
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}
