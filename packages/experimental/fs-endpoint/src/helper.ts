/**
 * Helper-side filesystem primitives for the Windows execution endpoint.
 *
 * The extension serves the `fs.*` request family on one authenticated channel. It runs the
 * repository's local filesystem provider on the machine that owns the files, so target identity,
 * atomic publication, version guards, text decoding, and binary rejection are the same rules a
 * local run applies. The endpoint carries results as bounded base64 payloads; sizes that would
 * exceed the endpoint frame are the typed `FS_TOO_LARGE` failure.
 * @module @deepseek-ai/dsh-fs-endpoint/helper
 */
import { mkdir } from 'node:fs/promises'
import { Context } from '@deepseek-ai/cordis'
import { FsError, FsTargetKey, FsVersion, fsErrorFromErrno, type FsTarget, type FsWriteIntent } from '@deepseek-ai/dsh-fs'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { assertNever, type JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  MAX_CONTROL_BODY_BYTES,
  type EndpointPrimitiveExtension,
} from '@deepseek-ai/dsh-windows-endpoint'
import {
  base64Of,
  base64Text,
  bytesOfBase64,
  FS_OP_DELETE,
  FS_OP_EDIT,
  FS_OP_LIST,
  FS_OP_LSTAT,
  FS_OP_MKDIR,
  FS_OP_MOVE,
  FS_OP_PATCH,
  FS_OP_READ_BYTES,
  FS_OP_READ_RANGE,
  FS_OP_READ_TEXT,
  FS_OP_RESOLVE,
  FS_OP_STAT,
  FS_OP_STREAM_CLOSE,
  FS_OP_STREAM_NEXT,
  FS_OP_STREAM_OPEN,
  FS_OP_WRITE,
  FS_OP_WRITE_BYTES,
  FS_OPS,
  MAX_FS_BYTES,
  MAX_FS_LIST_BYTES,
  MAX_FS_MOVE_TEXT_BYTES,
  MAX_FS_TEXT_BYTES,
  MAX_FS_TEXT_STREAMS,
  parseFileSystemRequest,
  type FileSystemRequest,
  type WireHunk,
  type WireTarget,
  type WireWriteIntent,
} from './wire.ts'

/** Settings for one helper-side filesystem extension. */
export interface FileSystemHelperOptions {
  /** Directory a relative request resolves against when the host supplies none; defaults to the helper's directory. */
  readonly cwd?: string
}

/** One open pulled text stream. */
interface TextStream {
  /** Decoded chunks the caller pulls one at a time. */
  readonly iterator: AsyncIterator<string>
  /** Aborts the provider stream when the caller closes it or the helper disposes. */
  readonly controller: AbortController
}

/** The local provider and the fiber that owns its registration. */
interface LocalRuntime {
  /** Filesystem provider on the machine that owns the files. */
  readonly fs: LocalFileSystem
  /**
   * Release the provider registration.
   * @returns a promise that settles when the fiber is disposed.
   */
  dispose(): Promise<void>
}

/**
 * Create the helper-side filesystem extension for one endpoint channel.
 * @param options - default resolution directory for requests that carry none.
 * @returns the extension to pass to `attachEndpointHelper`.
 */
export function createFileSystemExtension(options: FileSystemHelperOptions = {}): EndpointPrimitiveExtension {
  return new FileSystemExtension(options)
}

/**
 * Filesystem request family served on one authenticated channel.
 *
 * State is per channel: the local provider's locks, the open text streams, and the runtime's
 * lifetime all end when the extension disposes.
 */
class FileSystemExtension implements EndpointPrimitiveExtension {
  private readonly options: FileSystemHelperOptions
  private readonly streams = new Map<number, TextStream>()
  private runtime: Promise<LocalRuntime> | undefined
  private nextStream = 1
  private disposed = false

  /**
   * @param options - default resolution directory for requests that carry none.
   */
  constructor(options: FileSystemHelperOptions) {
    this.options = options
  }

  /**
   * @param op - request op the helper received.
   * @returns whether this extension owns the request.
   */
  handles(op: string): boolean {
    return FS_OPS.has(op)
  }

  /**
   * Execute one filesystem request.
   * @param payload - JSON body of the request frame.
   * @param signal - aborts when the helper stops serving the channel.
   * @returns the complete response body, echoing the request id.
   */
  async execute(payload: JsonValue, signal: AbortSignal): Promise<JsonValue> {
    if (this.disposed) throw new FsError('the endpoint filesystem helper was disposed', 'FS_IO_ERROR')
    const request = parseFileSystemRequest(payload)
    const fs = (await this.runtimeOf()).fs
    return { id: request.id, ok: true, value: bounded(await this.dispatch(fs, request, signal)) }
  }

  /** Release every open stream and the local provider registration. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const [id, stream] of [...this.streams]) {
      this.closeStream(id, stream)
    }
    /* v8 ignore next -- the local provider's fiber disposal does not reject. */
    void this.runtime?.then(runtime => runtime.dispose()).catch(() => {})
  }

  /**
   * Run one request against the local provider.
   * @param fs - provider on the machine that owns the files.
   * @param request - validated request.
   * @param signal - aborts when the helper stops serving the channel.
   * @returns the response value.
   */
  private async dispatch(fs: LocalFileSystem, request: FileSystemRequest, signal: AbortSignal): Promise<JsonValue> {
    switch (request.op) {
      case FS_OP_RESOLVE: {
        const target = await fs.resolve(request.path, { ...request.cwd === undefined ? {} : { cwd: request.cwd }, signal })
        return { target: wireTarget(target) }
      }
      case FS_OP_LSTAT: {
        const info = await fs.lstat(request.path, { ...request.cwd === undefined ? {} : { cwd: request.cwd } }, signal)
        return { info: info === undefined ? null : wirePathInfo(info) }
      }
      case FS_OP_STAT: {
        const info = await fs.stat(targetOf(request.target), signal)
        return { info: info === undefined ? null : wireInfo(info) }
      }
      case FS_OP_LIST: {
        const entries = await fs.listDir(targetOf(request.target), signal)
        /* v8 ignore next 3 -- an 8 MiB listing needs tens of thousands of entries; the frame envelope below is the last bound. */
        if (Buffer.byteLength(JSON.stringify(entries), 'utf8') > MAX_FS_LIST_BYTES) {
          throw tooLarge('list', request.target.displayPath)
        }
        return { entries: entries.map(entry => ({ ...entry, target: wireTarget(entry.target) })) }
      }
      case FS_OP_READ_TEXT: {
        const target = targetOf(request.target)
        await assertTextFile(fs, target, signal)
        const text = await fs.readText(target, signal)
        assertText(text, 'read', target.displayPath)
        return { text: base64Text(text) }
      }
      case FS_OP_STREAM_OPEN: {
        if (this.streams.size >= MAX_FS_TEXT_STREAMS) {
          throw new FsError('the endpoint reached its concurrent text-stream limit', 'FS_TOO_LARGE')
        }
        const controller = new AbortController()
        const target = targetOf(request.target)
        const stream = await fs.streamText(target, AbortSignal.any([signal, controller.signal]))
        const iterator = stream[Symbol.asyncIterator]()
        const id = this.nextStream
        this.nextStream += 1
        this.streams.set(id, { iterator, controller })
        return { stream: id }
      }
      case FS_OP_STREAM_NEXT: {
        const stream = this.streams.get(request.stream)
        if (stream === undefined) throw new FsError('the endpoint text stream is not open', 'FS_IO_ERROR')
        const next = await stream.iterator.next()
        if (next.done === true) this.streams.delete(request.stream)
        return { done: next.done === true, data: base64Text(next.done === true ? '' : next.value) }
      }
      case FS_OP_STREAM_CLOSE: {
        const stream = this.streams.get(request.stream)
        if (stream === undefined) return {}
        this.closeStream(request.stream, stream)
        return {}
      }
      case FS_OP_READ_BYTES: {
        if (request.maxBytes > MAX_FS_BYTES) throw tooLarge('read', request.target.displayPath)
        const bytes = await fs.readBytes(targetOf(request.target), signal, request.maxBytes)
        return { data: base64Of(bytes) }
      }
      case FS_OP_READ_RANGE: {
        if (request.length > MAX_FS_BYTES) throw tooLarge('read', request.target.displayPath)
        const bytes = await fs.readByteRange(targetOf(request.target), { offset: request.offset, length: request.length }, signal)
        return { data: base64Of(bytes) }
      }
      case FS_OP_WRITE: {
        const target = targetOf(request.target)
        const content = textOf(request.content)
        assertText(content, 'write', target.displayPath)
        const outcome = await fs.writeText(target, content, intentOf(request.expected), signal)
        return {
          operation: outcome.operation,
          version: String(outcome.version),
          before: outcome.before === null ? null : base64Text(outcome.before),
        }
      }
      case FS_OP_WRITE_BYTES: {
        const data = bytesOfBase64(request.data)
        if (data.byteLength > MAX_FS_BYTES) throw tooLarge('write', request.target.displayPath)
        const outcome = await fs.writeBytes(targetOf(request.target), data, intentOf(request.expected), signal)
        return { operation: outcome.operation, version: String(outcome.version) }
      }
      case FS_OP_EDIT: {
        const target = targetOf(request.target)
        const oldString = textOf(request.oldString)
        const newString = textOf(request.newString)
        await assertEditable(fs, target, Buffer.byteLength(newString, 'utf8'), signal)
        const outcome = await fs.editText(
          target,
          { oldString, newString, replaceAll: request.replaceAll },
          guardOf(request.expected),
          signal,
        )
        assertText(outcome.before, 'edit', target.displayPath)
        assertText(outcome.after, 'edit', target.displayPath)
        return { version: String(outcome.version), before: base64Text(outcome.before), after: base64Text(outcome.after) }
      }
      case FS_OP_PATCH: {
        const target = targetOf(request.target)
        const hunks = request.hunks
        await assertEditable(fs, target, addedBytes(hunks), signal)
        const outcome = await fs.patchText(target, hunks, guardOf(request.expected), signal)
        assertText(outcome.before, 'patch', target.displayPath)
        assertText(outcome.after, 'patch', target.displayPath)
        return { version: String(outcome.version), before: base64Text(outcome.before), after: base64Text(outcome.after) }
      }
      case FS_OP_DELETE: {
        const outcome = await fs.deleteFile(targetOf(request.target), guardOf(request.expected), signal)
        return { before: outcome.before === null ? null : base64Text(outcome.before) }
      }
      case FS_OP_MOVE: {
        const source = targetOf(request.source)
        const destination = targetOf(request.destination)
        const hunks = request.options.hunks
        await assertMovable(fs, source, destination, addedBytes(hunks), signal)
        const expectedSource = request.options.expectedSource === undefined
          ? undefined
          : guardOf(request.options.expectedSource)
        const expectedDestination = request.options.expectedDestination === undefined
          ? undefined
          : intentOf(request.options.expectedDestination)
        const outcome = await fs.moveFile(source, destination, {
          ...hunks === undefined ? {} : { hunks },
          ...expectedSource === undefined ? {} : { expectedSource },
          ...expectedDestination === undefined ? {} : { expectedDestination },
        }, signal)
        const value = {
          /* v8 ignore next -- the move bound is below the diff-basis bound, so a movable source always has a basis. */
          sourceBefore: outcome.sourceBefore === null ? null : base64Text(outcome.sourceBefore),
          destination: {
            operation: outcome.destination.operation,
            version: String(outcome.destination.version),
            before: outcome.destination.before === null ? null : base64Text(outcome.destination.before),
            after: base64Text(outcome.destination.after),
          },
        }
        return outcome.sourceDeleted
          ? { ...value, sourceDeleted: true }
          : {
            ...value,
            sourceDeleted: false,
            sourceFailure: { code: outcome.sourceFailure.code, message: outcome.sourceFailure.message },
          }
      }
      case FS_OP_MKDIR: {
        await createDirectory(fs, targetOf(request.target), signal)
        return {}
      }
      /* v8 ignore next -- the request schema admits only the operations this switch maps. */
      default: return assertNever(request)
    }
  }

  /**
   * Open the local provider on first use.
   * @returns the provider and its registration owner.
   */
  private runtimeOf(): Promise<LocalRuntime> {
    if (this.runtime === undefined) {
      const runtime = (async () => {
        const ctx = new Context()
        const fiber = await ctx.plugin(LocalFileSystem, {
          cwd: this.options.cwd ?? process.cwd(),
          diffBasisMaxBytes: MAX_FS_TEXT_BYTES,
        })
        return { fs: ctx.fs as LocalFileSystem, dispose: async () => { await fiber.dispose() } }
      })()
      this.runtime = runtime
      /* v8 ignore next 3 -- a local provider that cannot register is a defect; the retry keeps the error visible. */
      void runtime.catch(() => {
        if (this.runtime === runtime) this.runtime = undefined
      })
    }
    return this.runtime
  }

  /**
   * Close one open text stream.
   * @param id - stream id assigned when it opened.
   * @param stream - the open stream record.
   */
  private closeStream(id: number, stream: TextStream): void {
    this.streams.delete(id)
    stream.controller.abort(new Error('endpoint text stream closed'))
    const closing = stream.iterator.return?.()
    /* v8 ignore next -- an async iterator over a file stream always exposes return(). */
    void closing?.catch(() => {})
  }
}

/**
 * Convert one wire target into a provider target.
 * @param wire - target as carried by the wire.
 * @returns the provider target.
 */
function targetOf(wire: WireTarget): FsTarget {
  return { targetKey: FsTargetKey(wire.targetKey), displayPath: wire.displayPath }
}

/**
 * Convert one provider target into its wire form.
 * @param target - provider target.
 * @returns the wire target.
 */
function wireTarget(target: FsTarget): WireTarget {
  return { targetKey: String(target.targetKey), displayPath: target.displayPath }
}

/**
 * Convert one provider path probe into its wire form.
 * @param info - provider path metadata.
 * @returns the wire metadata.
 */
function wirePathInfo(info: { readonly version: FsVersion; readonly type: 'file' | 'directory' | 'symlink' | 'other'; readonly size?: number }): JsonValue {
  /* v8 ignore next -- the local provider always reports a size; the wire field stays optional for other helpers. */
  return { version: String(info.version), type: info.type, ...info.size === undefined ? {} : { size: info.size } }
}

/**
 * Convert one provider target probe into its wire form.
 * @param info - provider target metadata.
 * @returns the wire metadata.
 */
function wireInfo(info: { readonly version: FsVersion; readonly type: 'file' | 'directory' | 'other'; readonly size?: number }): JsonValue {
  /* v8 ignore next -- the local provider always reports a size; the wire field stays optional for other helpers. */
  return { version: String(info.version), type: info.type, ...info.size === undefined ? {} : { size: info.size } }
}

/**
 * Convert a wire write intent into the provider's intent.
 * @param expected - wire intent, or undefined for an unconditional write.
 * @returns the provider intent.
 */
function intentOf(expected: WireWriteIntent | undefined): FsWriteIntent | undefined {
  if (expected === undefined) return undefined
  return expected.kind === 'createIfAbsent'
    ? { kind: 'createIfAbsent' }
    : { kind: 'replaceIfVersion', version: FsVersion(expected.version) }
}

/**
 * Convert a wire version guard into the provider's guard.
 * @param expected - wire guard, or undefined for an unconditional mutation.
 * @returns the provider guard.
 */
function guardOf(expected: { readonly version: string } | undefined): { version: FsVersion } | undefined {
  return expected === undefined ? undefined : { version: FsVersion(expected.version) }
}

/**
 * Decode one base64 text value.
 * @param value - base64 text.
 * @returns the decoded text.
 */
function textOf(value: string): string {
  return Buffer.from(value, 'base64').toString('utf8')
}

/**
 * Create one directory at its resolved target.
 *
 * The caller resolved the target first, so it can name a target that does not exist yet. The
 * parent must already be a directory; creation is non-recursive. An abort is observed before the
 * creation, and a creation past that point may still complete remotely, like every sent mutation.
 * An existing target is `FS_ALREADY_EXISTS` whether it existed before the request or won a race
 * with another creation.
 * @param fs - provider on the machine that owns the files.
 * @param target - resolved directory to create.
 * @param signal - aborts the request.
 * @throws FsError with code `FS_ALREADY_EXISTS` when the target exists, and the errno
 *   classification of the failed creation otherwise.
 */
async function createDirectory(fs: LocalFileSystem, target: FsTarget, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  try {
    await mkdir(fs.processPath(target), { recursive: false })
  } catch (error) {
    if (codeOf(error) === 'EEXIST') {
      throw new FsError(`cannot create "${target.displayPath}": it already exists`, 'FS_ALREADY_EXISTS', { cause: error })
    }
    throw fsErrorFromErrno('create', target.displayPath, error)
  }
}

/**
 * Read the errno code of one caught filesystem failure.
 * @param error - caught value.
 * @returns its `code` field, or undefined when it carries none.
 */
function codeOf(error: unknown): unknown {
  return (error as { code?: unknown } | null)?.code
}

/**
 * Assert that one resolved path is a text file within the whole-file bound.
 * @param fs - provider on the machine that owns the files.
 * @param target - target to inspect.
 * @param signal - aborts the metadata read.
 * @throws FsError with code `FS_TOO_LARGE` when the file exceeds the whole-text bound.
 */
async function assertTextFile(fs: LocalFileSystem, target: FsTarget, signal: AbortSignal): Promise<void> {
  const info = await fs.stat(target, signal)
  if (info !== undefined && info.size !== undefined && info.size > MAX_FS_TEXT_BYTES) {
    throw tooLarge('read', target.displayPath)
  }
}

/**
 * Assert that one text mutation stays inside the whole-text bound.
 * @param fs - provider on the machine that owns the files.
 * @param target - target to mutate.
 * @param addedBytes - bytes the mutation adds beyond the current content.
 * @param signal - aborts the metadata read.
 * @throws FsError with code `FS_TOO_LARGE` when the result would exceed the whole-text bound.
 */
async function assertEditable(
  fs: LocalFileSystem,
  target: FsTarget,
  addedBytes: number,
  signal: AbortSignal,
): Promise<void> {
  const info = await fs.stat(target, signal)
  if (info === undefined || info.size === undefined) return
  if (info.size > MAX_FS_TEXT_BYTES || info.size + addedBytes > MAX_FS_TEXT_BYTES) {
    throw tooLarge('edit', target.displayPath)
  }
}

/**
 * Assert that one move keeps both texts inside the move bound.
 * @param fs - provider on the machine that owns the files.
 * @param source - source target.
 * @param destination - destination target.
 * @param addedBytes - bytes hunks add beyond the source content.
 * @param signal - aborts the metadata reads.
 * @throws FsError with code `FS_TOO_LARGE` when the move would exceed the bound.
 */
async function assertMovable(
  fs: LocalFileSystem,
  source: FsTarget,
  destination: FsTarget,
  addedBytes: number,
  signal: AbortSignal,
): Promise<void> {
  const from = await fs.stat(source, signal)
  const to = await fs.stat(destination, signal)
  if (from?.size !== undefined && (from.size > MAX_FS_MOVE_TEXT_BYTES || from.size + addedBytes > MAX_FS_MOVE_TEXT_BYTES)) {
    throw tooLarge('move', source.displayPath)
  }
  if (to?.size !== undefined && to.size > MAX_FS_MOVE_TEXT_BYTES) throw tooLarge('move', destination.displayPath)
}

/**
 * Bytes the added lines of a patch contribute beyond the original text.
 * @param hunks - parsed hunks, or undefined for a move without a patch.
 * @returns the added-line byte count.
 */
function addedBytes(hunks: readonly WireHunk[] | undefined): number {
  if (hunks === undefined) return 0
  let bytes = 0
  for (const hunk of hunks) {
    for (const line of hunk.newLines) bytes += Buffer.byteLength(line, 'utf8') + 1
  }
  return bytes
}

/**
 * Assert that one text value fits the whole-file transfer bound.
 * @param text - value that a whole-file read, edit, or patch returns.
 * @param verb - mutation or read named by the failure.
 * @param display - path shown by the failure.
 * @throws FsError with code `FS_TOO_LARGE` when the encoded value exceeds the bound.
 */
function assertText(text: string, verb: string, display: string): void {
  if (Buffer.byteLength(text, 'utf8') > MAX_FS_TEXT_BYTES) throw tooLarge(verb, display)
}

/**
 * Wrap one success value in its response body and check the encoded frame budget.
 * @param value - response value.
 * @returns the value unchanged.
 * @throws FsError with code `FS_TOO_LARGE` when the encoded body would exceed the control frame.
 */
function bounded(value: JsonValue): JsonValue {
  const bytes = Buffer.byteLength(JSON.stringify(value), 'utf8')
  /* v8 ignore next 3 -- every operation bounds its own value below this envelope; the check is the last guard. */
  if (bytes > MAX_CONTROL_BODY_BYTES - 1024) {
    throw new FsError('the filesystem result exceeds the endpoint frame budget', 'FS_TOO_LARGE')
  }
  return value
}

/**
 * Build the too-large failure for one whole-file operation.
 * @param verb - operation named by the failure.
 * @param display - path shown by the failure.
 * @returns the failure to throw.
 */
function tooLarge(verb: string, display: string): FsError {
  return new FsError(`cannot ${verb} "${display}": larger than the endpoint carries`, 'FS_TOO_LARGE')
}
