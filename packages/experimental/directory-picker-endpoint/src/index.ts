/**
 * Browse backend of the directory-picker seam that serves configured remote roots over a Windows
 * execution endpoint.
 *
 * A deployment that runs sessions in a Windows workspace also needs the in-app directory browser
 * to reach that machine: the operator adds a workspace by browsing, and a host-only browser would
 * never show the remote directories. This provider answers the same `browse` capability for both
 * worlds — paths under a configured remote root are listed through the endpoint's filesystem family
 * on the shared connection, and every other path is listed on this host by the built-in browse
 * primitives. One provider serves the whole service: the seam mounts one `ctx.directoryPicker`.
 *
 * The endpoint filesystem family has no create-directory operation, so child creation under a
 * remote root is refused with the seam's typed failure; the browser's new-folder affordance reports
 * it as an operator-visible error.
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
  createLocalDirectory, fullyQualified, listLocalDirectory,
} from '@deepseek-ai/dsh-host-directory-picker-browse'
import type {} from '@deepseek-ai/dsh-endpoint'
import {
  FS_OP_LIST, FS_OP_RESOLVE, listResponseSchema, resolveResponseSchema,
} from '@deepseek-ai/dsh-fs-endpoint/wire'
import type {
  EndpointCallAnswer, EndpointCallRequest, EndpointSessionApi,
} from '@deepseek-ai/dsh-windows-endpoint'

/** Validated plugin configuration. */
export interface Config {
  /** Fully qualified Windows directories served over the endpoint; every listed remote path must stay under one. */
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
    if (isRemotePath(path, this.roots)) {
      throw new DirectoryPickerError(
        'directory-create-failed',
        win32.join(path, name),
        `cannot create a directory under '${path}': the endpoint filesystem family has no create-directory operation`,
      )
    }
    return await createLocalDirectory(path, name)
  }

  /**
   * List one remote directory: resolve the path on the endpoint, refuse a resolution that leaves
   * the configured roots, then bound the name-sorted child directories.
   * @param path - fully qualified Windows directory inside a configured root.
   * @param signal - caller lifetime; an abort surfaces as its own reason rather than a listing failure.
   * @returns the level's listing with its Windows ancestry.
   */
  private async listRemote(path: string, signal?: AbortSignal): Promise<DirectoryListing> {
    const resolved = await this.call({ op: FS_OP_RESOLVE, path }, path, signal)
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
    const listed = await this.call({ op: FS_OP_LIST, target }, path, signal)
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
      void loading.catch(() => {
        /* v8 ignore next -- only one load is in flight, so this comparison guards a replaced cache. */
        if (this.canonicalRootsPromise === loading) this.canonicalRootsPromise = undefined
      })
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
      const resolved = await this.call({ op: FS_OP_RESOLVE, path: root }, root, undefined)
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
   * @param path - the operator-supplied path the failure message is about.
   * @param signal - caller lifetime.
   * @returns the endpoint answer, checked by the caller.
   * @throws {DirectoryPickerError} `directory-unreadable` when the connection cannot be opened or
   * the request cannot be sent; an abort throws its own reason instead.
   */
  private async call(request: EndpointCallRequest, path: string, signal?: AbortSignal): Promise<EndpointCallAnswer> {
    let session: EndpointSessionApi
    try {
      session = await this.ctx.endpoint.connect()
    } catch (error: unknown) {
      signal?.throwIfAborted()
      throw new DirectoryPickerError('directory-unreadable', path, `cannot list '${path}': ${messageOf(error)}`)
    }
    try {
      return await session.call(request, signal)
    } catch (error: unknown) {
      signal?.throwIfAborted()
      throw new DirectoryPickerError('directory-unreadable', path, `cannot list '${path}': ${messageOf(error)}`)
    }
  }
}
