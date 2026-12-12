/**
 * Filesystem Service Provider for the `ctx.fs` seam over the Windows execution endpoint.
 *
 * Reads, writes, edits, patches, deletions, and moves run on the machine that owns the files, so
 * the model-facing file tools work unchanged against a remote Windows workspace. Target identity,
 * atomic publication, version guards, text decoding, and binary rejection belong to the local
 * provider running on that machine; this package forwards the seam's operations and converts every
 * failure into the filesystem error taxonomy.
 *
 * A deployment names the roots this provider may touch. Every resolved canonical target must stay
 * under one of them, so a model-supplied path cannot reach the rest of the remote account even
 * though the helper runs with the connecting user's authority. The check runs in the provider, the
 * operation that authorizes the target, and again before every target-taking operation.
 * @module @deepseek-ai/dsh-fs-endpoint
 */
import { win32 } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  FS_ERROR_CODES,
  FileSystem,
  FsError,
  FsTargetKey,
  FsVersion,
  type FsDeleteOutcome,
  type FsDirEntry,
  type FsEditOutcome,
  type FsEditRequest,
  type FsErrorCode,
  type FsInfo,
  type FsMoveOutcome,
  type FsPathInfo,
  type FsTarget,
  type FsWriteBytesOutcome,
  type FsWriteIntent,
  type FsWriteOutcome,
} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-endpoint'
import {
  EndpointExecutionError,
  MAX_CONTROL_BODY_BYTES,
  type EndpointCallAnswer,
  type EndpointCallRequest,
  type EndpointSessionApi,
} from '@deepseek-ai/dsh-windows-endpoint'
import {
  base64Of,
  base64Text,
  bytesOfBase64,
  deleteResponseSchema,
  editResponseSchema,
  FS_OP_DELETE,
  FS_OP_EDIT,
  FS_OP_LIST,
  FS_OP_LSTAT,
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
  listResponseSchema,
  lstatResponseSchema,
  MAX_FS_BYTES,
  MAX_FS_TEXT_BYTES,
  moveResponseSchema,
  readBytesResponseSchema,
  readTextResponseSchema,
  resolveResponseSchema,
  statResponseSchema,
  streamNextResponseSchema,
  streamOpenResponseSchema,
  textOfBase64,
  writeBytesResponseSchema,
  writeResponseSchema,
  type WireTarget,
  type WireWriteIntent,
} from './wire.ts'

/** Absolute Windows path forms: a drive-qualified path or a UNC share. */
const WINDOWS_ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/])/

/** Stable filesystem codes a helper may report, for mapping a wire failure without parsing it. */
const FAILURE_CODES: ReadonlySet<string> = new Set(FS_ERROR_CODES)

/** Deployment geometry for one endpoint filesystem. */
export interface Config {
  /**
   * Absolute Windows directories this provider may expose. A resolved target must be one of them or
   * descend from one; everything else is denied before any remote operation runs.
   */
  allowedRoots: string[]
  /**
   * Default directory relative paths resolve against. Defaults to the first allowed root, and must
   * itself stay under an allowed root.
   */
  cwd?: string
}

/**
 * Filesystem provider registered as `ctx.fs` for one remote Windows workspace.
 *
 * The authenticated channel belongs to `ctx.endpoint` and is shared with the PowerShell executor;
 * this provider never opens or closes it. Its own state is the open text streams, closed when the
 * provider unloads.
 */
export class EndpointFileSystem extends FileSystem {
  static inject = ['endpoint']

  static Config = z.object({
    allowedRoots: z.array(z.string().min(1)).min(1).required(),
    cwd: z.string(),
  })

  private readonly rootPaths: readonly string[]
  private readonly defaultCwd: string
  private rootsPromise: Promise<readonly string[]> | undefined
  /** Open pulled text streams and the connection that owns each id. */
  private readonly streams = new Map<number, EndpointSessionApi>()

  /**
   * @param ctx - the context this service registers as `ctx.fs` in.
   * @param config - validated plugin configuration.
   * @throws Error when a root is not an absolute Windows path or `cwd` leaves the allowed roots.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx)
    /* v8 ignore next 3 -- the schema rejects an empty list; this guard covers direct construction. */
    if (!Array.isArray(config.allowedRoots) || config.allowedRoots.length === 0) {
      throw new Error('fs-endpoint: allowedRoots must name at least one directory')
    }
    const roots: string[] = []
    for (const root of config.allowedRoots) roots.push(normalizeRoot(root))
    this.rootPaths = [...new Set(roots)]
    const [firstRoot] = this.rootPaths
    /* v8 ignore next -- the non-empty list above makes the first element unreachable. */
    if (firstRoot === undefined) throw new Error('fs-endpoint: allowedRoots must name at least one directory')
    this.defaultCwd = config.cwd === undefined ? firstRoot : normalizeRoot(config.cwd)
    if (!this.rootPaths.some(root => containsPath(root, this.defaultCwd))) {
      throw new Error(`fs-endpoint: cwd ${JSON.stringify(config.cwd)} is not under an allowed root`)
    }
    ctx.effect(() => () => { this.dispose() })
  }

  /**
   * Resolve a path into this execution world's stable target identity.
   * @param path - path to resolve; relative paths resolve against `opts.cwd`.
   * @param opts - optional working-directory override and cancellation.
   * @returns the canonical target.
   * @throws FsError when the path leaves the allowed roots or the remote operation fails.
   */
  override async resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> {
    const cwd = opts?.cwd ?? this.defaultCwd
    const answer = await this.call(
      { op: FS_OP_RESOLVE, path, cwd },
      resolveResponseSchema,
      opts?.signal,
    )
    const target = targetOf(answer.target)
    await this.assertAllowed(target)
    return target
  }

  /**
   * The canonical remote path a subprocess can open.
   * @param target - resolved target.
   * @returns its canonical Windows path.
   */
  override processPath(target: FsTarget): string {
    return String(target.targetKey)
  }

  /**
   * The canonical file URI for one target.
   * @param target - resolved target.
   * @returns a `file:` URI encoded with Windows path rules, whatever the host platform is.
   */
  override fileUrl(target: FsTarget): string {
    return pathToFileURL(this.processPath(target), { windows: true }).href
  }

  /**
   * Test canonical containment in this execution world, comparing case-insensitively as Windows does.
   * @param parent - canonical parent target.
   * @param child - canonical candidate target.
   * @returns true when `child` is `parent` or a descendant of it.
   */
  override contains(parent: FsTarget, child: FsTarget): boolean {
    return containsPath(this.processPath(parent), this.processPath(child))
  }

  /**
   * Read target metadata.
   * @param target - resolved target.
   * @param signal - aborts the remote probe.
   * @returns metadata, or undefined for an absent target.
   */
  override async stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    await this.assertAllowed(target)
    const answer = await this.call({ op: FS_OP_STAT, target: wireTarget(target) }, statResponseSchema, signal)
    const info = answer.info
    if (info === null) return undefined
    return { version: FsVersion(info.version), type: info.type, ...info.size === undefined ? {} : { size: info.size } }
  }

  /**
   * Read path metadata without following the final component.
   * @param path - path to inspect; relative paths resolve against `opts.cwd`.
   * @param opts - cwd override for relative paths.
   * @param signal - aborts the remote probe.
   * @returns metadata, or undefined for an absent path.
   */
  override async lstat(path: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<FsPathInfo | undefined> {
    const cwd = opts?.cwd ?? this.defaultCwd
    // Resolving first is what authorizes the path; the probe itself must not follow its final link.
    await this.resolve(path, {
      cwd,
      ...signal === undefined ? {} : { signal },
    })
    const answer = await this.call(
      { op: FS_OP_LSTAT, path, cwd },
      lstatResponseSchema,
      signal,
    )
    const info = answer.info
    if (info === null) return undefined
    return { version: FsVersion(info.version), type: info.type, ...info.size === undefined ? {} : { size: info.size } }
  }

  /**
   * Read one whole regular text file.
   * @param target - resolved target.
   * @param signal - aborts the remote read.
   * @returns the decoded text.
   */
  override async readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    await this.assertAllowed(target)
    const answer = await this.call({ op: FS_OP_READ_TEXT, target: wireTarget(target) }, readTextResponseSchema, signal)
    return textOfBase64(answer.text)
  }

  /**
   * Stream one whole regular text file.
   * @param target - resolved target.
   * @param signal - aborts the stream and closes it remotely.
   * @returns the decoded chunk iterable.
   */
  override async streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    await this.assertAllowed(target)
    const session = await this.ctx.endpoint.connect()
    const opened = await this.call({ op: FS_OP_STREAM_OPEN, target: wireTarget(target) }, streamOpenResponseSchema, signal, session)
    const id = opened.stream
    this.streams.set(id, session)
    return this.pullText(session, id, signal)
  }

  /**
   * Pull one remote text stream to its end.
   * @param session - connection that opened the stream.
   * @param id - helper-assigned stream id.
   * @param signal - aborts the pulls and closes the remote stream.
   * @returns the decoded chunks.
   */
  private async *pullText(session: EndpointSessionApi, id: number, signal: AbortSignal | undefined): AsyncGenerator<string> {
    let done = false
    try {
      for (;;) {
        if (signal?.aborted === true) throw new FsError('read aborted', 'FS_ABORTED')
        const next = await this.call(
          { op: FS_OP_STREAM_NEXT, stream: id },
          streamNextResponseSchema,
          signal,
          session,
        )
        if (next.done) {
          done = true
          return
        }
        const text = textOfBase64(next.data)
        if (text.length > 0) yield text
      }
    } finally {
      this.streams.delete(id)
      if (!done) this.closeStream(session, id)
    }
  }

  /**
   * Read one whole regular file as raw bytes.
   * @param target - resolved target.
   * @param signal - aborts the remote read.
   * @param maxBytes - inclusive byte cap on the content.
   * @returns the exact bytes.
   */
  override async readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    await this.assertAllowed(target)
    // The caller's bound is an upper bound: the endpoint's own cap narrows it, so a small file
    // remains readable under a larger request bound.
    const answer = await this.call(
      { op: FS_OP_READ_BYTES, target: wireTarget(target), maxBytes: Math.min(maxBytes, MAX_FS_BYTES) },
      readBytesResponseSchema,
      signal,
    )
    return bytesOfBase64(answer.data)
  }

  /**
   * Read one byte window of a regular file.
   * @param target - resolved target.
   * @param range - offset and length of the window.
   * @param signal - aborts the remote read.
   * @returns the window bytes.
   */
  override async readByteRange(target: FsTarget, range: { offset: number; length: number }, signal?: AbortSignal): Promise<Uint8Array> {
    await this.assertAllowed(target)
    if (range.length > MAX_FS_BYTES) throw tooLarge('read', target.displayPath)
    const answer = await this.call(
      { op: FS_OP_READ_RANGE, target: wireTarget(target), offset: range.offset, length: range.length },
      readBytesResponseSchema,
      signal,
    )
    return bytesOfBase64(answer.data)
  }

  /**
   * List one resolved directory.
   * @param target - resolved directory target.
   * @param signal - aborts the remote listing.
   * @returns the direct entries in stable name order.
   */
  override async listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
    await this.assertAllowed(target)
    const answer = await this.call({ op: FS_OP_LIST, target: wireTarget(target) }, listResponseSchema, signal)
    return answer.entries.map(entry => ({
      name: entry.name,
      type: entry.type,
      target: targetOf(entry.target),
      ...entry.version === undefined ? {} : { version: FsVersion(entry.version) },
      ...entry.size === undefined ? {} : { size: entry.size },
    }))
  }

  /**
   * Atomically create or replace one text file.
   * @param target - resolved target.
   * @param content - the full new content.
   * @param expected - the write intent; omit for an unconditional write.
   * @param signal - stops waiting; a sent mutation may still complete remotely.
   * @returns the outcome with the caller-derived normalized new content.
   */
  override async writeText(
    target: FsTarget,
    content: string,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
  ): Promise<FsWriteOutcome> {
    await this.assertAllowed(target)
    if (Buffer.byteLength(content, 'utf8') > MAX_FS_TEXT_BYTES) throw tooLarge('write', target.displayPath)
    const answer = await this.call(
      {
        op: FS_OP_WRITE,
        target: wireTarget(target),
        content: base64Text(content),
        ...expected === undefined ? {} : { expected: wireIntent(expected) },
      },
      writeResponseSchema,
      signal,
    )
    return {
      operation: answer.operation,
      version: FsVersion(answer.version),
      before: answer.before === null ? null : textOfBase64(answer.before),
      // The new content is the caller's own text; normalization shares the read text's LF diff basis.
      after: content.replaceAll('\r\n', '\n'),
    }
  }

  /**
   * Atomically create or replace one file from exact bytes.
   * @param target - resolved target.
   * @param data - exact bytes to store.
   * @param expected - the write intent; omit for an unconditional write.
   * @param signal - stops waiting; a sent mutation may still complete remotely.
   * @returns the outcome.
   */
  override async writeBytes(
    target: FsTarget,
    data: Uint8Array,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
  ): Promise<FsWriteBytesOutcome> {
    await this.assertAllowed(target)
    if (data.byteLength > MAX_FS_BYTES) throw tooLarge('write', target.displayPath)
    const answer = await this.call(
      {
        op: FS_OP_WRITE_BYTES,
        target: wireTarget(target),
        data: base64Of(data),
        ...expected === undefined ? {} : { expected: wireIntent(expected) },
      },
      writeBytesResponseSchema,
      signal,
    )
    return { operation: answer.operation, version: FsVersion(answer.version) }
  }

  /**
   * Atomically edit one text file.
   * @param target - resolved target.
   * @param edit - literal search and replacement.
   * @param expected - version guard; omit for an unconditional edit.
   * @param signal - stops waiting; a sent mutation may still complete remotely.
   * @returns the outcome with both texts.
   */
  override async editText(
    target: FsTarget,
    edit: FsEditRequest,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
  ): Promise<FsEditOutcome> {
    await this.assertAllowed(target)
    if (Buffer.byteLength(edit.oldString, 'utf8') > MAX_FS_TEXT_BYTES
      || Buffer.byteLength(edit.newString, 'utf8') > MAX_FS_TEXT_BYTES) {
      throw tooLarge('edit', target.displayPath)
    }
    const answer = await this.call(
      {
        op: FS_OP_EDIT,
        target: wireTarget(target),
        oldString: base64Text(edit.oldString),
        newString: base64Text(edit.newString),
        replaceAll: edit.replaceAll,
        ...expected === undefined ? {} : { expected: { version: String(expected.version) } },
      },
      editResponseSchema,
      signal,
    )
    return editOutcomeOf(answer)
  }

  /**
   * Atomically apply parsed hunks.
   * @param target - resolved regular file.
   * @param hunks - ordered hunks from `parsePatch`.
   * @param expected - version guard; omit for an unconditional patch.
   * @param signal - stops waiting; a sent mutation may still complete remotely.
   * @returns the outcome with both texts.
   */
  override async patchText(
    target: FsTarget,
    hunks: Parameters<FileSystem['patchText']>[1],
    expected?: { version: FsVersion },
    signal?: AbortSignal,
  ): Promise<FsEditOutcome> {
    await this.assertAllowed(target)
    const answer = await this.call(
      {
        op: FS_OP_PATCH,
        target: wireTarget(target),
        hunks: wireHunks(hunks),
        ...expected === undefined ? {} : { expected: { version: String(expected.version) } },
      },
      editResponseSchema,
      signal,
    )
    return editOutcomeOf(answer)
  }

  /**
   * Remove one regular file.
   * @param target - resolved regular file.
   * @param expected - version guard; omit for an unconditional removal.
   * @param signal - stops waiting; a sent mutation may still complete remotely.
   * @returns the bounded removed text, or null.
   */
  override async deleteFile(
    target: FsTarget,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
  ): Promise<FsDeleteOutcome> {
    await this.assertAllowed(target)
    const answer = await this.call(
      {
        op: FS_OP_DELETE,
        target: wireTarget(target),
        ...expected === undefined ? {} : { expected: { version: String(expected.version) } },
      },
      deleteResponseSchema,
      signal,
    )
    return { before: answer.before === null ? null : textOfBase64(answer.before) }
  }

  /**
   * Publish a source at a destination and remove the source.
   * @param source - resolved source target.
   * @param destination - resolved destination target.
   * @param options - optional hunks and independent guards.
   * @param signal - checked before the request; a sent move may still complete remotely.
   * @returns the destination outcome and the source-removal status.
   */
  override async moveFile(
    source: FsTarget,
    destination: FsTarget,
    options: Parameters<FileSystem['moveFile']>[2],
    signal?: AbortSignal,
  ): Promise<FsMoveOutcome> {
    await this.assertAllowed(source)
    await this.assertAllowed(destination)
    if (source.targetKey === destination.targetKey) {
      throw new FsError(`cannot move "${source.displayPath}" to itself`, 'FS_SAME_TARGET')
    }
    const answer = await this.call(
      {
        op: FS_OP_MOVE,
        source: wireTarget(source),
        destination: wireTarget(destination),
        options: {
          ...options.hunks === undefined ? {} : { hunks: wireHunks(options.hunks) },
          ...options.expectedSource === undefined ? {} : { expectedSource: { version: String(options.expectedSource.version) } },
          ...options.expectedDestination === undefined ? {} : { expectedDestination: wireIntent(options.expectedDestination) },
        },
      },
      moveResponseSchema,
      signal,
    )
    const destinationOutcome: FsWriteOutcome = {
      operation: answer.destination.operation,
      version: FsVersion(answer.destination.version),
      before: answer.destination.before === null ? null : textOfBase64(answer.destination.before),
      after: textOfBase64(answer.destination.after),
    }
    const sourceBefore = answer.sourceBefore === null ? null : textOfBase64(answer.sourceBefore)
    if (answer.sourceDeleted) return { sourceBefore, destination: destinationOutcome, sourceDeleted: true }
    const failureCode: FsErrorCode = FAILURE_CODES.has(answer.sourceFailure.code)
      ? answer.sourceFailure.code as FsErrorCode
      : 'FS_IO_ERROR'
    return {
      sourceBefore,
      destination: destinationOutcome,
      sourceDeleted: false,
      sourceFailure: { code: failureCode, message: answer.sourceFailure.message },
    }
  }

  /** Close every pulled text stream this provider still owns. */
  private dispose(): void {
    for (const [id, session] of [...this.streams]) {
      this.streams.delete(id)
      this.closeStream(session, id)
    }
  }

  /**
   * Ask the helper to close one pulled text stream; a connection that already ended owns no stream.
   * @param session - connection that opened the stream.
   * @param id - stream id.
   */
  private closeStream(session: EndpointSessionApi, id: number): void {
    void session.call({ op: FS_OP_STREAM_CLOSE, stream: id }).catch(() => {})
  }

  /**
   * Reject a target that resolves outside every allowed root.
   * @param target - target about to be used.
   * @throws FsError with code `FS_SANDBOX_DENIED` when the target leaves the allowed roots.
   */
  private async assertAllowed(target: FsTarget): Promise<void> {
    const roots = await this.canonicalRoots()
    if (!roots.some(root => containsPath(root, target.targetKey))) {
      throw new FsError(
        `"${target.displayPath}" is outside the endpoint's allowed roots`,
        'FS_SANDBOX_DENIED',
      )
    }
  }

  /**
   * Canonical allowed roots, resolved once through the machine that owns the files.
   * @returns the canonical roots.
   */
  private canonicalRoots(): Promise<readonly string[]> {
    if (this.rootsPromise === undefined) {
      const loading = this.loadCanonicalRoots()
      this.rootsPromise = loading
      void loading.catch(() => {
        // The connection may be unavailable now; the next operation retries the resolution.
        /* v8 ignore next -- only one load is in flight, so this comparison guards a replaced cache. */
        if (this.rootsPromise === loading) this.rootsPromise = undefined
      })
    }
    return this.rootsPromise
  }

  /**
   * Resolve every configured root on the remote machine.
   * @returns the canonical roots.
   * @throws FsError when no connection or resolution is available.
   */
  private async loadCanonicalRoots(): Promise<readonly string[]> {
    const roots: string[] = []
    for (const root of this.rootPaths) {
      const answer = await this.call({ op: FS_OP_RESOLVE, path: root }, resolveResponseSchema)
      roots.push(answer.target.targetKey)
    }
    return roots
  }

  /**
   * Send one filesystem request and validate its answer.
   * @param request - request body without the session-assigned id.
   * @param schema - validator for the success value.
   * @param signal - stops waiting; a response that arrives afterwards is discarded.
   * @param session - connection to use; defaults to the shared one.
   * @returns the validated success value.
   * @throws FsError for every remote or transport failure.
   */
  private async call<T>(
    request: EndpointCallRequest,
    schema: { parse(value: unknown): T },
    signal?: AbortSignal,
    session?: EndpointSessionApi,
  ): Promise<T> {
    const body = Buffer.byteLength(JSON.stringify({ ...request, id: 1 }), 'utf8')
    if (body > MAX_CONTROL_BODY_BYTES - 1024) {
      throw new FsError('the filesystem request exceeds the endpoint frame budget', 'FS_TOO_LARGE')
    }
    let connection: EndpointSessionApi
    try {
      connection = session ?? await this.ctx.endpoint.connect()
    } catch (error) {
      throw transportFailure(error, signal)
    }
    let answer: EndpointCallAnswer
    try {
      answer = await connection.call(request, signal)
    } catch (error) {
      throw transportFailure(error, signal)
    }
    if (!answer.ok) {
      throw answer.code !== undefined && FAILURE_CODES.has(answer.code)
        ? new FsError(answer.message, answer.code as FsErrorCode)
        : new FsError(answer.message, 'FS_IO_ERROR')
    }
    try {
      return schema.parse(answer.value)
    } catch (error) {
      throw new FsError('the Windows helper returned a malformed filesystem answer', 'FS_IO_ERROR', { cause: error })
    }
  }
}

/**
 * Project the texts one edit response returns into the seam's edit outcome.
 * @param answer - validated edit response.
 * @returns the new version and the text before and after the mutation.
 */
function editOutcomeOf(answer: { readonly version: string; readonly before: string; readonly after: string }): FsEditOutcome {
  return {
    version: FsVersion(answer.version),
    before: textOfBase64(answer.before),
    after: textOfBase64(answer.after),
  }
}

/**
 * Normalize one configured root.
 * @param root - configured root.
 * @returns its absolute Windows spelling.
 * @throws Error when the root is not an absolute Windows path.
 */
function normalizeRoot(root: string): string {
  if (!WINDOWS_ABSOLUTE_PATH.test(root)) {
    throw new Error(`fs-endpoint: allowed root ${JSON.stringify(root)} must be an absolute Windows path`)
  }
  return win32.resolve(root)
}

/**
 * Test whether one Windows path is a root or lies under it, comparing case-insensitively.
 * @param root - canonical root.
 * @param path - canonical candidate path.
 * @returns true when `path` is inside `root`.
 */
function containsPath(root: string, path: string): boolean {
  const relative = win32.relative(root.toLowerCase(), path.toLowerCase())
  return relative === '' || (relative !== '..' && !relative.startsWith('..\\') && !win32.isAbsolute(relative))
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
 * Convert parsed hunks into their wire form.
 * @param hunks - parsed hunks.
 * @returns the hunks as plain JSON values.
 */
function wireHunks(hunks: readonly {
  readonly lineNumber: number
  readonly context?: string
  readonly oldLines: readonly string[]
  readonly newLines: readonly string[]
  readonly isEndOfFile: boolean
}[]): JsonValue[] {
  return hunks.map(hunk => ({
    lineNumber: hunk.lineNumber,
    ...hunk.context === undefined ? {} : { context: hunk.context },
    oldLines: [...hunk.oldLines],
    newLines: [...hunk.newLines],
    isEndOfFile: hunk.isEndOfFile,
  }))
}

/**
 * Convert a provider write intent into its wire form.
 * @param expected - provider write intent.
 * @returns the wire intent.
 */
function wireIntent(expected: FsWriteIntent): WireWriteIntent {
  return expected.kind === 'createIfAbsent'
    ? { kind: 'createIfAbsent' }
    : { kind: 'replaceIfVersion', version: String(expected.version) }
}

/**
 * Map one connection failure into the filesystem taxonomy.
 * @param error - failure thrown while opening or using the shared connection.
 * @param signal - caller cancellation signal.
 * @returns the filesystem failure to throw.
 */
function transportFailure(error: unknown, signal: AbortSignal | undefined): FsError {
  if (signal?.aborted === true) {
    return new FsError('filesystem operation aborted', 'FS_ABORTED', { cause: error })
  }
  if (error instanceof EndpointExecutionError) {
    return new FsError(error.message, error.code === 'ENDPOINT_CANCELLED' ? 'FS_ABORTED' : 'FS_IO_ERROR', { cause: error })
  }
  return new FsError(error instanceof Error ? error.message : String(error), 'FS_IO_ERROR', { cause: error })
}

/**
 * Build the too-large failure for one operation.
 * @param verb - operation named by the failure.
 * @param display - path shown by the failure.
 * @returns the failure to throw.
 */
function tooLarge(verb: string, display: string): FsError {
  return new FsError(`cannot ${verb} "${display}": larger than the endpoint carries`, 'FS_TOO_LARGE')
}

export default EndpointFileSystem
