/**
 * Browse backend of the directory-picker seam that serves configured remote roots over a Windows
 * execution endpoint.
 *
 * A deployment that runs sessions in a Windows workspace also needs the in-app directory browser
 * to reach that machine: the operator adds a workspace by browsing, and a host-only browser would
 * never show the remote directories. This provider answers the same `browse` capability for both
 * worlds — paths under a configured remote root are listed and created through the endpoint's
 * filesystem family on the shared connection, and every other path is served on this host by the
 * built-in browse primitives. One provider serves the whole service: the seam mounts one
 * `ctx.directoryPicker`.
 *
 * Remote creation follows the built-in backend's rules: the parent is the directory the browser
 * shows, the child is one path segment, and an existing child is reported as `directory-exists`.
 * The created target is resolved on the machine that owns the files and must stay under a
 * configured root, so a junction cannot redirect creation outside the roots.
 * @module @deepseek-ai/dsh-directory-picker-endpoint
 */

import { win32 } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  DirectoryPicker, DirectoryPickerError,
} from '@deepseek-ai/dsh-host-directory-picker'
import type {
  DirectoryEntry, DirectoryListing, DirectoryPickerCapability,
} from '@deepseek-ai/dsh-host-directory-picker'
import {
  createLocalDirectory, fullyQualified, isSinglePathSegment, listLocalDirectory,
} from '@deepseek-ai/dsh-host-directory-picker-browse'
import type {} from '@deepseek-ai/dsh-endpoint'
import {
  FS_OP_LIST, FS_OP_MKDIR, FS_OP_RESOLVE, listResponseSchema, mkdirResponseSchema, resolveResponseSchema,
} from '@deepseek-ai/dsh-fs-endpoint/wire'
import type {
  EndpointCallAnswer, EndpointCallRequest, EndpointSessionApi,
} from '@deepseek-ai/dsh-windows-endpoint'

/** Validated plugin configuration. */
export interface Config {
  /** Fully qualified Windows directories served over the endpoint; every listed or created remote target must stay under one. */
  readonly remoteRoots: string[]
  /** Complete-result bound of one listing level, applied to remote and local listings alike. */
  readonly maxEntries: number
}

/** Message text of an unknown thrown value. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** One path spelling in the comparison form: forward slashes, no trailing separator, case-folded. */
function comparisonForm(path: string): string {
  return path.replace(/\\/gu, '/').replace(/\/+$/u, '').toLowerCase()
}

/** Whether a path names one of the configured remote roots or a directory below one. */
function underRemoteRoot(path: string, roots: readonly string[]): boolean {
  const target = comparisonForm(path)
  return roots.some((root) => {
    const candidate = comparisonForm(root)
    return target === candidate || target.startsWith(`${candidate}/`)
  })
}

/**
 * Whether this provider serves the path remotely: a fully qualified Windows path inside a
 * configured root. A Windows spelling outside every root falls through to the local provider, whose
 * fully-qualified fence refuses it on a POSIX host.
 */
function isRemotePath(path: string, roots: readonly string[]): boolean {
  return fullyQualified(path, 'win32') && underRemoteRoot(path, roots)
}

/** How one request's connection and send failures are reported to the browse seam. */
interface CallFailure {
  /** Seam code every failure this request can raise carries. */
  readonly code: 'directory-unreadable' | 'directory-create-failed'
  /** Path named by the failure. */
  readonly path: string
  /** Message for a failure before the request was sent, built from the cause. */
  readonly message: (cause: string) => string
  /** Message for a send failure whose effect may already have been applied; defaults to `message`. */
  readonly afterSend?: (cause: string) => string
}

/** Failure wording of one listing request. */
function listFailure(path: string): CallFailure {
  return { code: 'directory-unreadable', path, message: cause => `cannot list '${path}': ${cause}` }
}

/** Failure wording of one remote-root resolution. */
function readFailure(path: string): CallFailure {
  return { code: 'directory-unreadable', path, message: cause => `cannot read '${path}': ${cause}` }
}

/** Failure wording of one creation request before its answer; the send site adds the unconfirmed form. */
function createFailure(path: string): CallFailure {
  return { code: 'directory-create-failed', path, message: cause => `cannot create '${path}': ${cause}` }
}

/**
 * Ancestor chain from the Windows root to `target` inclusive, the breadcrumb rows of a remote
 * listing. The root crumb carries its full spelling because `win32.basename('C:\\')` is empty.
 * @param target - canonical Windows directory being listed.
 * @returns the crumbs from the root inclusive to the target inclusive.
 */
function remoteCrumbs(target: string): DirectoryEntry[] {
  const crumbs: DirectoryEntry[] = []
  let current = target
  for (;;) {
    const parent = win32.dirname(current)
    crumbs.unshift({ name: parent === current ? current : win32.basename(current), path: current, hidden: false })
    if (parent === current) return crumbs
    current = parent
  }
}

/** The `ctx.directoryPicker` browse implementation (stable capability object per service life). */
export default class EndpointDirectoryPicker extends DirectoryPicker {
  static inject = ['endpoint']

  /** Both fields are required deployment policy; invalid values fail at load, not at the first listing. */
  static Config: z<Config> = z.object({
    remoteRoots: z.array(z.string().min(1)).default([]).description('Fully qualified Windows directories served over the endpoint.'),
    maxEntries: z.natural().min(1).default(1000).description('Complete-result bound of one listing level.'),
  })

  private readonly roots: readonly string[]
  private readonly maxEntries: number
  private readonly firstRoot: string
  /** Canonical allowed roots, resolved once through the machine that owns the files. */
  private canonicalRootsPromise: Promise<readonly string[]> | undefined
  private readonly browseCapability: DirectoryPickerCapability = {
    kind: 'browse',
    list: (path, signal) => this.list(path, signal),
    createDirectory: (path, name) => this.createDirectory(path, name),
  }

  /**
   * @param ctx - context carrying `endpoint`; the service registers as `ctx.directoryPicker`.
   * @param config - validated remote roots and listing bound.
   * @throws Error when no root is configured or a root is not a fully qualified Windows directory.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx)
    const firstRoot = config.remoteRoots[0]
    if (firstRoot === undefined) {
      throw new Error('directory-picker-endpoint: remoteRoots must name at least one directory')
    }
    for (const root of config.remoteRoots) {
      if (!fullyQualified(root, 'win32')) {
        throw new Error(`directory-picker-endpoint: remote root '${root}' is not a fully qualified Windows directory`)
      }
    }
    this.roots = config.remoteRoots
    this.maxEntries = config.maxEntries
    this.firstRoot = firstRoot
  }

  /**
   * The browse interaction capability.
   * @returns the stable `browse` capability object.
   */
  capability(): DirectoryPickerCapability {
    return this.browseCapability
  }

  private async list(path?: string, signal?: AbortSignal): Promise<DirectoryListing> {
    if (path !== undefined && isRemotePath(path, this.roots)) {
      return await this.listRemote(path, signal)
    }
    return await listLocalDirectory(path, { maxEntries: this.maxEntries, signal })
  }

  private async createDirectory(path: string, name: string): Promise<string> {
    if (!isRemotePath(path, this.roots)) return await createLocalDirectory(path, name)
    return await this.createRemoteDirectory(path, name)
  }

  /**
   * Create one directory under a remote parent.
   * @param path - fully qualified existing parent inside a configured root.
   * @param name - single path segment, validated by the same rules as local creation.
   * @returns the created directory's canonical display path.
   * @throws {DirectoryPickerError} `directory-exists` when the child already exists, and
   *   `directory-create-failed` for an invalid name, an unresolvable root, a target outside every
   *   root, or a failed remote creation.
   */
  private async createRemoteDirectory(path: string, name: string): Promise<string> {
    if (!isSinglePathSegment(name)) {
      throw new DirectoryPickerError(
        'directory-create-failed',
        win32.join(path, name),
        `"${name}" is not a single path segment`,
      )
    }
    const requested = win32.join(path, name)
    const resolved = await this.call({ op: FS_OP_RESOLVE, path: requested }, createFailure(requested))
    if (!resolved.ok) {
      throw new DirectoryPickerError(
        'directory-create-failed',
        requested,
        `cannot create "${requested}": ${resolved.message}`,
      )
    }
    const target = resolveResponseSchema.parse(resolved.value).target
    let roots: readonly string[]
    try {
      roots = await this.canonicalRoots()
    } catch (error: unknown) {
      throw new DirectoryPickerError(
        'directory-create-failed',
        target.displayPath,
        `cannot create '${target.displayPath}': ${messageOf(error)}`,
      )
    }
    if (!underRemoteRoot(target.targetKey, roots)) {
      throw new DirectoryPickerError(
        'directory-create-failed',
        target.displayPath,
        `cannot create '${target.displayPath}': it resolves outside every configured remote root`,
      )
    }
    const created = await this.call({ op: FS_OP_MKDIR, target }, {
      ...createFailure(target.displayPath),
      afterSend: cause => `cannot confirm creation of '${target.displayPath}': ${cause}`,
    })
    if (!created.ok) {
      throw created.code === 'FS_ALREADY_EXISTS'
        ? new DirectoryPickerError('directory-exists', target.displayPath, `${target.displayPath} already exists`)
        : new DirectoryPickerError('directory-create-failed', target.displayPath, created.message)
    }
    try {
      mkdirResponseSchema.parse(created.value)
    } catch (error: unknown) {
      throw new DirectoryPickerError(
        'directory-create-failed',
        target.displayPath,
        `cannot confirm creation of '${target.displayPath}': the helper returned a malformed answer: ${messageOf(error)}`,
      )
    }
    return target.displayPath
  }

  /**
   * List one remote directory: resolve the path on the endpoint, refuse a resolution that leaves
   * the configured roots, then bound the name-sorted child directories.
   * @param path - fully qualified Windows directory inside a configured root.
   * @param signal - caller lifetime; an abort surfaces as its own reason rather than a listing failure.
   * @returns the level's listing with its Windows ancestry.
   */
  private async listRemote(path: string, signal?: AbortSignal): Promise<DirectoryListing> {
    const resolved = await this.call({ op: FS_OP_RESOLVE, path }, listFailure(path), signal)
    if (!resolved.ok) {
      throw new DirectoryPickerError('directory-unreadable', path, `cannot list '${path}': ${resolved.message}`)
    }
    const target = resolveResponseSchema.parse(resolved.value).target
    const roots = await this.canonicalRoots()
    if (!underRemoteRoot(target.targetKey, roots)) {
      throw new DirectoryPickerError(
        'directory-unreadable',
        path,
        `cannot list '${path}': it resolves outside every configured remote root`,
      )
    }
    const listed = await this.call({ op: FS_OP_LIST, target }, listFailure(path), signal)
    if (!listed.ok) {
      throw new DirectoryPickerError('directory-unreadable', path, `cannot list '${path}': ${listed.message}`)
    }
    const directories = listResponseSchema.parse(listed.value).entries
      .filter(entry => entry.type === 'directory')
      .sort((left, right) => left.name.localeCompare(right.name))
    const kept = directories.slice(0, this.maxEntries)
    return {
      path: target.displayPath,
      home: this.firstRoot,
      crumbs: remoteCrumbs(target.displayPath),
      entries: kept.map(entry => ({
        name: entry.name,
        path: entry.target.displayPath,
        hidden: entry.name.startsWith('.'),
      })),
      truncated: directories.length > this.maxEntries,
    }
  }

  /**
   * Canonical allowed roots, resolved once through the machine that owns the files.
   * @returns the canonical roots.
   */
  private canonicalRoots(): Promise<readonly string[]> {
    if (this.canonicalRootsPromise === undefined) {
      const loading = this.loadCanonicalRoots()
      this.canonicalRootsPromise = loading
      // A failed resolution is retried by the next operation; the load is single-flight while it
      // is in flight, so no newer entry can replace this one before its settlement.
      void loading.catch(() => { this.canonicalRootsPromise = undefined })
    }
    return this.canonicalRootsPromise
  }

  /**
   * Resolve every configured root on the remote machine.
   * @returns the canonical roots.
   */
  private async loadCanonicalRoots(): Promise<readonly string[]> {
    const roots: string[] = []
    for (const root of this.roots) {
      const resolved = await this.call({ op: FS_OP_RESOLVE, path: root }, readFailure(root))
      if (!resolved.ok) {
        throw new DirectoryPickerError('directory-unreadable', root, `cannot resolve remote root '${root}': ${resolved.message}`)
      }
      roots.push(resolveResponseSchema.parse(resolved.value).target.targetKey)
    }
    return roots
  }

  /**
   * Send one request on the shared endpoint connection.
   * @param request - the filesystem-family request.
   * @param failure - how this request's connection and send failures are reported; a request whose
   *   effect is unknown after a send supplies its own `afterSend` message.
   * @param signal - caller lifetime.
   * @returns the endpoint answer, checked by the caller.
   * @throws {DirectoryPickerError} the failure's seam code when the connection cannot be opened or
   *   the request cannot be sent; an abort throws its own reason instead.
   */
  private async call(
    request: EndpointCallRequest,
    failure: CallFailure,
    signal?: AbortSignal,
  ): Promise<EndpointCallAnswer> {
    let session: EndpointSessionApi
    try {
      session = await this.ctx.endpoint.connect()
    } catch (error: unknown) {
      signal?.throwIfAborted()
      throw new DirectoryPickerError(failure.code, failure.path, failure.message(messageOf(error)))
    }
    try {
      return await session.call(request, signal)
    } catch (error: unknown) {
      signal?.throwIfAborted()
      const describe = failure.afterSend ?? failure.message
      throw new DirectoryPickerError(failure.code, failure.path, describe(messageOf(error)))
    }
  }
}
