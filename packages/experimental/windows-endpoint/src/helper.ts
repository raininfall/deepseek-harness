/**
 * Helper-side execution primitives of the Windows endpoint.
 *
 * One helper serves one authenticated channel. It answers `spawn`, `read-stream`, and `kill`,
 * owns the spawned process trees through kill-on-close Job Objects, and reports each settled
 * process as an exit frame. A spawn request carries a finished command line; the helper splits it
 * with the Windows command-line rules so the executable and its arguments reach the child exactly
 * as the host quoted them.
 *
 * Output is pulled, never pushed: each output stream has its own reader that fills a 1 MiB buffer
 * and stops reading the OS pipe when the buffer is full, so a process writing to stderr cannot
 * block a host that is waiting on stdout, and a host that stops pulling blocks the process instead
 * of growing helper memory. Two streams therefore never deadlock each other, and neither can
 * outgrow the protocol's stream payload limit.
 * @module @deepseek-ai/dsh-windows-endpoint/helper
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { assertNever, type JsonValue } from '@deepseek-ai/dsh-util-values'
import { brandNumber } from '@deepseek-ai/dsh-brand'
import {
  MAX_ENDPOINT_HANDLE,
  MAX_STREAM_PAYLOAD_BYTES,
  OUTPUT_STREAM_STDOUT,
  type EndpointFrame,
  type EndpointHandle,
  type OutputStream,
} from './protocol.ts'
import {
  EndpointPrimitiveError,
  parsePrimitiveRequest,
  primitiveErrorResponse,
  requestIdOf,
  requestOpOf,
  type KillRequest,
  type PrimitiveRequest,
  type ReadStreamRequest,
  type SpawnRequest,
} from './primitives.ts'
import type { EndpointClose } from './transport.ts'
import {
  loadWindowsJobHost,
  type EndpointJobHost,
  type JobHandle,
} from './win32-job.ts'

/** Exit code assigned to a process tree the host terminated. */
const TERMINATED_EXIT_CODE = 1

/** The channel surface a helper consumes; an {@link EndpointChannel} satisfies it. */
export interface EndpointHelperChannel {
  /**
   * Subscribe to decoded frames.
   * @param listener - receives each frame in wire order.
   * @returns the unsubscribe function for this subscription.
   */
  onFrame(listener: (frame: EndpointFrame) => void): () => void
  /**
   * Encode and write one frame after every earlier send on this channel.
   * @param frame - frame to serialize.
   * @returns a promise that settles once the bytes are handed to the socket.
   */
  send(frame: EndpointFrame): Promise<void>
  /** Settles once with the reason this channel stopped carrying frames. */
  readonly closed: Promise<EndpointClose>
}

/** Settings for one helper attached to one channel. */
export interface EndpointHelperOptions {
  /** Authenticated channel whose requests this helper executes. */
  readonly channel: EndpointHelperChannel
  /**
   * Request families beyond `spawn`, `read-stream`, and `kill`, dispatched by their `op` before the
   * process primitives. A request the extension owns is answered with the JSON body it returns.
   */
  readonly extensions?: readonly EndpointPrimitiveExtension[]
  /**
   * Base environment every spawned child inherits, scrubbed and overlaid with each request's
   * entries; defaults to the helper's own. The packaged helper passes the environment whose `PATH`
   * holds the installed ripgrep directory so a bare `rg` resolves in every shell it starts.
   */
  readonly env?: Readonly<NodeJS.ProcessEnv>
}

/**
 * One request family carried beside the process primitives.
 *
 * The extension owns its requests end to end: it validates the payload, performs the effect, and
 * returns the complete response body, which must echo the request id. A thrown failure is answered
 * with the extension's error code when the thrown value carries one.
 */
export interface EndpointPrimitiveExtension {
  /**
   * Whether this extension owns requests with that `op`.
   * @param op - request op the helper received.
   * @returns true when {@link execute} handles the request.
   */
  handles(op: string): boolean
  /**
   * Execute one request owned by this extension.
   * @param payload - JSON body of the request frame.
   * @param signal - aborts when the helper stops serving the channel.
   * @returns the complete response body, echoing the request id.
   */
  execute(payload: JsonValue, signal: AbortSignal): Promise<JsonValue>
  /** Release the extension's state; called once when the helper disposes. */
  dispose?(): void
}

/** Spawns one child process; Node's own `spawn` is wrapped in this narrower signature. */
export type SpawnChild = (
  program: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess

/** Test seams for the child-process factory, the Job host, and handle allocation. */
export interface EndpointHelperInternals {
  /** Replaces Node's child-process factory. */
  readonly spawn?: SpawnChild
  /** Replaces the Win32 Job host; required on a host without kernel32. */
  readonly loadJobHost?: () => EndpointJobHost
  /** First wire handle the helper allocates; defaults to 1. */
  readonly startHandle?: number
}

/** One spawned process and the helper state that outlives its output. */
interface HelperHandle {
  readonly handle: EndpointHandle
  readonly job: JobHandle
  readonly child: ChildProcess
  readonly stdout: OutputBuffer
  readonly stderr: OutputBuffer
  settled: boolean
  /** Whether the Job handle was already terminated and closed. */
  released: boolean
}

/** One pulled chunk of output. */
interface OutputChunk {
  readonly payload: Buffer
  /** Whether this chunk completes the stream. */
  readonly eof: boolean
}

/**
 * A helper that executes one channel's primitives.
 *
 * Construction subscribes to the channel and settles every process it owns when the channel
 * closes; `dispose` performs the same shutdown explicitly and is idempotent.
 */
export class EndpointHelper {
  private readonly channel: EndpointHelperChannel
  private readonly internals: EndpointHelperInternals
  private readonly extensions: readonly EndpointPrimitiveExtension[]
  private readonly env: Readonly<NodeJS.ProcessEnv>
  private readonly handles = new Map<number, HelperHandle>()
  private readonly unsubscribe: () => void
  private readonly lifetime = new AbortController()
  private jobHost: EndpointJobHost | undefined
  private nextHandle: number
  private disposed = false

  /**
   * @param options - the channel this helper serves, its extensions, and the spawn environment base.
   * @param internals - test seams; production receives the Node spawner and kernel32 Job host.
   */
  constructor(options: EndpointHelperOptions, internals: EndpointHelperInternals = {}) {
    this.channel = options.channel
    this.internals = internals
    this.extensions = options.extensions ?? []
    this.env = options.env ?? process.env
    this.nextHandle = internals.startHandle ?? 1
    this.unsubscribe = this.channel.onFrame((frame) => { this.receive(frame) })
    void this.channel.closed.then(() => { this.dispose() })
  }

  /**
   * Stop serving: terminate every process this helper owns and release its Job handles.
   * Idempotent; the channel close also calls it.
   */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.lifetime.abort()
    this.unsubscribe()
    for (const entry of this.handles.values()) {
      this.releaseJob(entry)
      entry.stdout.dispose()
      entry.stderr.dispose()
    }
    this.handles.clear()
    for (const extension of this.extensions) {
      try {
        extension.dispose?.()
      } catch (error) {
        // One extension's teardown failure must not leave the other families attached.
        void error
      }
    }
  }

  /**
   * Execute a request frame asynchronously; other frame types belong to the host and are ignored.
   * @param frame - decoded frame in wire order.
   */
  private receive(frame: EndpointFrame): void {
    if (frame.type !== 'request') return
    void this.dispatch(frame.payload)
  }

  /**
   * Route one request to its primitive and report every failure as an error response.
   * @param payload - JSON body of the request frame.
   */
  private async dispatch(payload: JsonValue): Promise<void> {
    const op = requestOpOf(payload)
    const extension = op === undefined ? undefined : this.extensions.find(candidate => candidate.handles(op))
    if (extension !== undefined) {
      await this.dispatchExtension(extension, payload)
      return
    }
    let request: PrimitiveRequest
    try {
      request = parsePrimitiveRequest(payload)
    } catch (error) {
      await this.send({
        type: 'response',
        payload: primitiveErrorResponse(requestIdOf(payload) ?? 0, error),
      })
      return
    }
    try {
      switch (request.op) {
        case 'spawn': await this.spawnProcess(request); return
        case 'read-stream': await this.readOutput(request); return
        case 'kill': await this.killProcess(request); return
        /* v8 ignore next -- parsePrimitiveRequest reports only the three ops this switch maps. */
        default: assertNever(request)
      }
    } catch (error) {
      await this.send({
        type: 'response',
        payload: primitiveErrorResponse(request.id, error),
      })
    }
  }

  /**
   * Execute one extension request and send the response body it returns.
   * @param extension - request family that owns the payload.
   * @param payload - JSON body of the request frame.
   */
  private async dispatchExtension(extension: EndpointPrimitiveExtension, payload: JsonValue): Promise<void> {
    try {
      await this.send({ type: 'response', payload: await extension.execute(payload, this.lifetime.signal) })
    } catch (error) {
      await this.send({ type: 'response', payload: extensionErrorResponse(requestIdOf(payload) ?? 0, error) })
    }
  }

  /**
   * Start one process, place it in a kill-on-close Job, and publish its handle.
   * @param request - validated spawn request.
   * @throws EndpointPrimitiveError with code `SPAWN_FAILED` when the process cannot start or enter its Job.
   */
  private async spawnProcess(request: SpawnRequest): Promise<void> {
    const { program, args } = splitCommandLine(request.commandLine)
    const handle = this.allocateHandle()
    const jobs = this.jobs
    const job = jobs.create()
    // A request without standard input keeps the child's descriptor absent, exactly like the local
    // provider's `ignore`; an empty pipe would make readers treat stdin as their input source.
    const carriesStdin = typeof request.stdin === 'string'
    let child: ChildProcess | undefined
    try {
      child = (this.internals.spawn ?? spawnChild)(program, args, {
        ...request.cwd === undefined ? {} : { cwd: request.cwd },
        env: endpointChildEnvironment(this.env, request.env),
        windowsHide: true,
        stdio: [carriesStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      })
      await waitForSpawn(child)
      if (this.disposed) {
        // The channel closed while the process was starting; it must not outlive the helper.
        child.kill()
        jobs.close(job)
        return
      }
      const pid = child.pid
      if (pid === undefined) {
        throw new EndpointPrimitiveError('the spawned process reported no process id', 'SPAWN_FAILED')
      }
      jobs.assign(job, pid)
    } catch (error) {
      child?.kill()
      jobs.close(job)
      throw new EndpointPrimitiveError(failureMessage(error), 'SPAWN_FAILED', { cause: error })
    }
    const { stdout, stderr, stdin } = child
    if (stdout === null || stderr === null) {
      child.kill()
      jobs.close(job)
      throw new EndpointPrimitiveError('the spawned process has no output pipes', 'INTERNAL')
    }
    const entry: HelperHandle = {
      handle,
      job,
      child,
      stdout: new OutputBuffer(stdout),
      stderr: new OutputBuffer(stderr),
      settled: false,
      released: false,
    }
    this.handles.set(handle, entry)
    child.on('exit', (code, signal) => { this.settle(entry, code, signal) })
    child.on('error', () => {
      // A post-spawn child error has no wire representation; the handle settles without an outcome.
      this.settle(entry, null, null)
    })
    if (typeof request.stdin === 'string' && stdin !== null) writeStandardInput(stdin, request.stdin)
    await this.send({ type: 'response', payload: { id: request.id, ok: true, handle } })
  }

  /**
   * Answer one pull with the next chunk, waiting until a chunk, the stream end, or disposal makes it available.
   * @param request - validated read request.
   * @throws EndpointPrimitiveError with code `HANDLE_UNKNOWN` when no process owns the handle.
   */
  private async readOutput(request: ReadStreamRequest): Promise<void> {
    const entry = this.handles.get(request.handle)
    if (entry === undefined) throw unknownHandle(request.handle)
    const chunk = await outputOf(entry, request.stream).pull(request.maxBytes)
    if (this.disposed) return
    await this.send({
      type: 'stream',
      handle: entry.handle,
      stream: request.stream,
      eof: chunk.eof,
      payload: chunk.payload,
    })
  }

  /**
   * Terminate one process tree and acknowledge; the exit frame follows once the process settles.
   * @param request - validated kill request.
   * @throws EndpointPrimitiveError with code `HANDLE_UNKNOWN` when no process owns the handle.
   */
  private async killProcess(request: KillRequest): Promise<void> {
    const entry = this.handles.get(request.handle)
    if (entry === undefined) throw unknownHandle(request.handle)
    this.releaseJob(entry)
    await this.send({ type: 'response', payload: { id: request.id, ok: true } })
  }

  /**
   * Record that a process settled and report it once.
   * @param entry - process that settled.
   * @param code - exit code, or null when a signal ended it.
   * @param signal - signal name, or null when the process exited on its own.
   */
  private settle(entry: HelperHandle, code: number | null, signal: NodeJS.Signals | null): void {
    if (entry.settled) return
    entry.settled = true
    // Whatever the command left running dies with the Job, which also lets the output pipes end.
    this.releaseJob(entry)
    void this.send({
      type: 'exit',
      result: {
        handle: entry.handle,
        ...(code === null ? {} : { code }),
        ...(signal === null ? {} : { signal }),
      },
    })
  }

  /**
   * Terminate and close one process's Job, tolerating a Job that is already released.
   * @param entry - process whose Job to release.
   */
  private releaseJob(entry: HelperHandle): void {
    if (entry.released) return
    entry.released = true
    try {
      this.jobs.terminate(entry.job, TERMINATED_EXIT_CODE)
    } catch (error) {
      // Termination failure cannot reach the host after the process settled; closing the Job
      // below still terminates every process that remains in it.
      void error
    }
    try {
      this.jobs.close(entry.job)
    } catch (error) {
      // A Job handle that cannot be closed is released by process exit; the tree still dies then.
      void error
    }
  }

  /**
   * Send one frame, treating a closed channel as the end of this helper.
   * @param frame - frame to write.
   */
  private async send(frame: EndpointFrame): Promise<void> {
    if (this.disposed) return
    try {
      await this.channel.send(frame)
    } catch (error) {
      // The channel is gone, so no reply can be delivered; settle every process it owned.
      void error
      this.dispose()
    }
  }

  /**
   * Claim the next wire handle.
   * @returns the freshly allocated handle.
   * @throws EndpointPrimitiveError with code `HANDLE_EXHAUSTED` when the connection used every 4-byte handle.
   */
  private allocateHandle(): EndpointHandle {
    if (this.nextHandle > MAX_ENDPOINT_HANDLE) {
      throw new EndpointPrimitiveError('the connection used every wire handle', 'HANDLE_EXHAUSTED')
    }
    const handle = brandNumber<EndpointHandle>(this.nextHandle)
    this.nextHandle += 1
    return handle
  }

  /** The Job host, loaded from kernel32 on first use. */
  private get jobs(): EndpointJobHost {
    if (this.jobHost === undefined) {
      this.jobHost = (this.internals.loadJobHost ?? loadWindowsJobHost)()
    }
    return this.jobHost
  }
}

/**
 * Attach the helper primitives to one authenticated channel.
 * @param options - the channel to serve.
 * @param internals - test seams; production needs none.
 * @returns the helper, whose `dispose` stops it explicitly.
 */
export function attachEndpointHelper(
  options: EndpointHelperOptions,
  internals: EndpointHelperInternals = {},
): EndpointHelper {
  return new EndpointHelper(options, internals)
}

/**
 * Start one child process through Node's factory.
 * @param program - executable token the command line named.
 * @param args - arguments the command line carried, passed for Node to quote.
 * @param options - immediate standard input, working directory, and environment.
 * @returns the creating child process.
 */
function spawnChild(program: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  return spawn(program, [...args], options)
}

/**
 * Split a finished Windows command line into the executable and its arguments.
 *
 * The rules are the ones `CommandLineToArgvW` applies to a process's command line, so the host's
 * quoting survives the round trip: runs of backslashes before a quote halve and decide whether
 * the quote is literal, and `""` inside a quoted argument is one literal quote. Splitting here
 * rather than passing the line through verbatim is required on Windows, where Node appends the
 * executable token unquoted and a program path containing spaces would then be split in two.
 * @param commandLine - finished command line sent by the host.
 * @returns the executable token and the argument list.
 * @throws EndpointPrimitiveError with code `INVALID_REQUEST` when the line holds no executable token.
 */
export function splitCommandLine(commandLine: string): { readonly program: string; readonly args: string[] } {
  const tokens: string[] = []
  let index = 0
  while (index < commandLine.length) {
    while (index < commandLine.length && isWhitespace(commandLine.charAt(index))) index += 1
    if (index === commandLine.length) break
    let token = ''
    let quoted = false
    while (index < commandLine.length) {
      const character = commandLine.charAt(index)
      if (character === '\\') {
        let backslashes = 0
        while (commandLine.charAt(index) === '\\') {
          backslashes += 1
          index += 1
        }
        if (commandLine.charAt(index) === '"') {
          token += '\\'.repeat(Math.floor(backslashes / 2))
          if (backslashes % 2 === 0) {
            quoted = !quoted
            index += 1
          } else {
            token += '"'
            index += 1
          }
        } else {
          token += '\\'.repeat(backslashes)
        }
      } else if (character === '"') {
        if (quoted && commandLine.charAt(index + 1) === '"') {
          token += '"'
          index += 2
        } else {
          quoted = !quoted
          index += 1
        }
      } else if (!quoted && isWhitespace(character)) {
        break
      } else {
        token += character
        index += 1
      }
    }
    tokens.push(token)
  }
  const [program, ...args] = tokens
  if (program === undefined || program.length === 0) {
    throw new EndpointPrimitiveError('spawn commandLine names no executable', 'INVALID_REQUEST')
  }
  return { program, args }
}

/**
 * Whether a character separates command-line tokens.
 * @param character - one command-line character.
 * @returns true for space and tab.
 */
function isWhitespace(character: string): boolean {
  return character === ' ' || character === '\t'
}

/**
 * Await the operating system's process creation.
 * @param child - process Node is creating.
 * @returns a promise that resolves on the `spawn` event.
 * @throws the child's `error` event value when creation failed.
 */
function waitForSpawn(child: ChildProcess): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onSpawn = (): void => {
      child.off('error', onError)
      resolve()
    }
    const onError = (error: Error): void => {
      child.off('spawn', onSpawn)
      reject(error)
    }
    child.once('spawn', onSpawn)
    child.once('error', onError)
  })
}

/**
 * Write the one-shot standard input and close it.
 * @param stdin - the child's standard input pipe.
 * @param data - base64 text to write.
 */
function writeStandardInput(stdin: Writable, data: string): void {
  // A command that exits without reading its input closes the pipe first; that write failure
  // must not surface as an unhandled stream error in the helper.
  stdin.on('error', () => {})
  stdin.write(Buffer.from(data, 'base64'))
  stdin.end()
}

/**
 * Names the helper withholds from every child it starts, mirroring the ambient scrub
 * `@deepseek-ai/dsh-subprocess` applies to local spawns.
 *
 * The definition is repeated instead of imported because `lib/bin.js` ships alone to the Windows
 * machine: importing that package would bundle the harness runtime (Cordis and the proxy service)
 * into the artifact. A test keeps this classification in step with the canonical constants.
 */
const SCRUBBED_ENV_PATTERN = /KEY|PASSWORD|SECRET|TOKEN/i
const SCRUBBED_ENV_PREFIX = 'DSH_'

/**
 * Build one child environment: the helper's own environment, scrubbed, with the request entries
 * overlaid.
 *
 * Windows environment names are case-insensitive while the block keeps the spelling last written,
 * so an override replaces every earlier spelling of the same name instead of adding a second entry.
 * The scrub drops credential-shaped and `DSH_*` names from the inherited side only: `PATH`, locale,
 * and proxy names survive so a child CLI runs normally, and a request entry is a deliberate opt-in
 * that merges after the scrub, letting a caller forward a credential it means to pass.
 * @param base - environment the helper inherited; the scrub applies to this side.
 * @param patch - entries the spawn request carries, or undefined for none; a `null` entry removes
 *   the inherited name instead of setting it.
 * @param platform - platform whose name comparison applies; defaults to the helper's platform.
 * @returns the complete environment for the child, with scrubbed and undefined base entries dropped.
 */
export function endpointChildEnvironment(
  base: Readonly<NodeJS.ProcessEnv>,
  patch: Readonly<Record<string, string | null>> | undefined,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const environment: Record<string, string> = {}
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue
    if (SCRUBBED_ENV_PATTERN.test(key)) continue
    if (key.toUpperCase().startsWith(SCRUBBED_ENV_PREFIX)) continue
    environment[key] = value
  }
  if (patch === undefined) return environment
  if (platform !== 'win32') {
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) Reflect.deleteProperty(environment, key)
      else environment[key] = value
    }
    return environment
  }
  // Windows compares names case-insensitively, so the map collapses two spellings onto one entry;
  // the patch's spelling is the one the child sees.
  const merged = new Map<string, [string, string]>()
  for (const [key, value] of Object.entries(environment)) merged.set(key.toUpperCase(), [key, value])
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) merged.delete(key.toUpperCase())
    else merged.set(key.toUpperCase(), [key, value])
  }
  return Object.fromEntries(merged.values())
}

/**
 * Select the buffer for one output stream.
 * @param entry - process whose output is read.
 * @param stream - wire stream selector.
 * @returns that stream's buffer.
 */
function outputOf(entry: HelperHandle, stream: OutputStream): OutputBuffer {
  return stream === OUTPUT_STREAM_STDOUT ? entry.stdout : entry.stderr
}

/**
 * Build the failure for a handle the connection does not know.
 * @param handle - unknown wire handle.
 * @returns the error to throw.
 */
function unknownHandle(handle: EndpointHandle): EndpointPrimitiveError {
  return new EndpointPrimitiveError(`handle ${handle} is not known on this connection`, 'HANDLE_UNKNOWN')
}

/**
 * Render a spawn failure for the wire.
 * @param error - thrown value from process creation or Job assignment.
 * @returns readable text.
 */
function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Build the response body for an extension request that failed.
 * @param id - request id the failure answers, or 0 when the frame carried none.
 * @param error - failure the extension threw.
 * @returns the error envelope, carrying the thrown code when it has one.
 */
function extensionErrorResponse(id: number, error: unknown): JsonValue {
  const code = errorCodeOf(error)
  return {
    id,
    ok: false,
    ...code === undefined ? {} : { code },
    message: failureMessage(error),
  }
}

/**
 * Read the stable failure code a thrown value carries.
 * @param error - thrown value.
 * @returns its `code` when that field is a string, otherwise undefined.
 */
function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  const code = error.code
  return typeof code === 'string' ? code : undefined
}

/**
 * One output stream's bounded pull buffer.
 *
 * Reads at most the free capacity from the source, so buffered bytes never exceed the protocol's
 * stream payload limit: when the buffer fills, the source stops being read and the operating
 * system pipe applies backpressure to the process. A pull frees capacity and resumes reading.
 */
class OutputBuffer {
  private readonly chunks: Buffer[] = []
  private readonly waiters: Array<() => void> = []
  private readonly onReadable: () => void
  private readonly onEnd: () => void
  private readonly onError: () => void
  private buffered = 0
  private ended = false
  private disposed = false

  /**
   * @param source - child output stream, which this buffer owns until `dispose`.
   */
  constructor(private readonly source: Readable) {
    this.onReadable = (): void => {
      this.fill()
      this.wake()
    }
    this.onEnd = (): void => {
      this.ended = true
      this.wake()
    }
    this.onError = (): void => {
      // A broken output pipe ends the stream; already buffered bytes stay readable.
      this.ended = true
      this.wake()
    }
    source.on('readable', this.onReadable)
    source.on('end', this.onEnd)
    source.on('error', this.onError)
  }

  /**
   * Take the next chunk, waiting until data, the stream end, or disposal makes one available.
   * @param maxBytes - largest payload to return.
   * @returns the payload, which may be empty only when the stream ended or the buffer was disposed.
   */
  async pull(maxBytes: number): Promise<OutputChunk> {
    this.fill()
    while (this.buffered === 0 && !this.ended && !this.disposed) {
      await new Promise<void>((resolve) => { this.waiters.push(resolve) })
    }
    const payload = this.take(maxBytes)
    this.fill()
    return { payload, eof: this.ended && this.buffered === 0 }
  }

  /** Release the source and wake every pending pull. */
  dispose(): void {
    this.disposed = true
    this.source.off('readable', this.onReadable)
    this.source.off('end', this.onEnd)
    this.source.off('error', this.onError)
    this.wake()
  }

  /** Move every byte the source can supply within the remaining capacity into the buffer. */
  private fill(): void {
    if (this.disposed) return
    while (this.buffered < MAX_STREAM_PAYLOAD_BYTES) {
      const available = this.source.readableLength
      if (available === 0) {
        // A read attempt is what lets a paused stream notice that it already reached its end.
        if (this.source.read() === null && this.source.readableEnded) {
          this.ended = true
          this.wake()
        }
        return
      }
      const space = MAX_STREAM_PAYLOAD_BYTES - this.buffered
      const chunk = this.source.read(Math.min(space, available)) as Buffer
      this.chunks.push(chunk)
      this.buffered += chunk.length
    }
  }

  /**
   * Remove up to `maxBytes` from the front of the buffer.
   * @param maxBytes - largest payload to remove.
   * @returns the removed bytes, empty when the buffer holds none.
   */
  private take(maxBytes: number): Buffer {
    const parts: Buffer[] = []
    let taken = 0
    for (;;) {
      const head = this.chunks[0]
      if (head === undefined || taken >= maxBytes) break
      const wanted = maxBytes - taken
      if (head.length <= wanted) {
        parts.push(head)
        this.chunks.shift()
        taken += head.length
      } else {
        parts.push(head.subarray(0, wanted))
        this.chunks[0] = head.subarray(wanted)
        taken += wanted
      }
    }
    this.buffered -= taken
    if (parts.length === 0) return Buffer.alloc(0)
    const [only] = parts
    if (parts.length === 1 && only !== undefined) return only
    return Buffer.concat(parts)
  }

  /** Resolve every pull waiting for data. */
  private wake(): void {
    const waiters = this.waiters.splice(0, this.waiters.length)
    for (const resolve of waiters) resolve()
  }
}
