/**
 * Packaged ripgrep discovery for the helper's execution world.
 *
 * The helper runs where the files are, so the ripgrep installed beside it is the executable a remote
 * search can use. A deployment that installs the optional dependency gets the platform binary that
 * `@vscode/ripgrep` selects at install time; one that does not keeps every other primitive and must
 * name an executable through `ripgrepPath`.
 * @module @deepseek-ai/dsh-endpoint-helper/ripgrep
 */
import { createRequire } from 'node:module'
import { delimiter, dirname } from 'node:path'

/** The shape this module reads from the optional dependency. */
interface RipgrepModule {
  readonly rgPath?: unknown
}

/**
 * Directory of the packaged ripgrep executable installed beside the helper.
 * @param base - module URL or path the lookup resolves from; defaults to this module.
 * @returns the executable's directory, or `undefined` when the dependency is absent or malformed.
 */
export function resolveRipgrepDirectory(base: string | URL = import.meta.url): string | undefined {
  let loaded: unknown
  try {
    loaded = createRequire(base)('@vscode/ripgrep')
  } catch {
    // The dependency is optional at runtime: without it the helper still serves every primitive.
    return undefined
  }
  if (typeof loaded !== 'object' || loaded === null) return undefined
  const { rgPath } = loaded as RipgrepModule
  return typeof rgPath === 'string' ? dirname(rgPath) : undefined
}

/**
 * Prepend one directory to the `PATH` entry a spawned process inherits.
 *
 * Windows environment names are case-insensitive, so the existing entry keeps its own spelling; a
 * helper started without `PATH` gains one rather than dropping the directory.
 * @param env - environment to copy.
 * @param directory - directory that holds the executable a bare name should resolve to.
 * @returns a new environment whose `PATH` starts with the directory.
 */
export function environmentWithRipgrep(env: Readonly<NodeJS.ProcessEnv>, directory: string): NodeJS.ProcessEnv {
  const key = Object.keys(env).find(name => name.toUpperCase() === 'PATH') ?? 'PATH'
  const current = env[key]
  return {
    ...env,
    [key]: current === undefined || current === '' ? directory : `${directory}${delimiter}${current}`,
  }
}
