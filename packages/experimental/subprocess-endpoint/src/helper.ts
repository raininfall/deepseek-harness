/**
 * Helper-side subprocess facts for the Windows execution endpoint.
 *
 * The extension serves the `subprocess.*` request family on one authenticated channel. Executable
 * lookup runs on the machine that owns the processes: a bare name is searched through that machine's
 * `PATH` and `PATHEXT`, and an absolute path is verified to be an executable file. The shell
 * selection facts are that machine's, so a consumer reads them from the execution world instead of
 * inferring them from the harness host.
 *
 * The local provider mirrors these rules (`dsh-subprocess-local`); this module does not import it
 * because the helper runs as a deployment-owned process with no plugin context.
 * @module @deepseek-ai/dsh-subprocess-endpoint/helper
 */
import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { posix, win32, type PlatformPath } from 'node:path'
import { SubprocessError } from '@deepseek-ai/dsh-subprocess'
import { assertNever, type JsonValue } from '@deepseek-ai/dsh-util-values'
import type { EndpointPrimitiveExtension } from '@deepseek-ai/dsh-windows-endpoint'
import {
  parseSubprocessRequest,
  SUBPROCESS_OP_ENVIRONMENT,
  SUBPROCESS_OP_RESOLVE_EXECUTABLE,
  SUBPROCESS_OPS,
} from './wire.ts'

/** Extensions a Windows lookup appends to a bare name without one. */
const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD'

/** Settings for one helper-side subprocess extension. */
export interface SubprocessHelperOptions {
  /** Environment consulted for `PATH` and `PATHEXT`; defaults to the helper's own. */
  readonly env?: Readonly<NodeJS.ProcessEnv>
  /** Platform whose path rules and shell facts apply; defaults to the helper's own. */
  readonly platform?: NodeJS.Platform
}

/**
 * Create the helper-side subprocess extension for one endpoint channel.
 * @param options - platform and environment the lookup uses; production passes neither.
 * @returns the extension to pass to `attachEndpointHelper`.
 */
export function createSubprocessExtension(options: SubprocessHelperOptions = {}): EndpointPrimitiveExtension {
  return new SubprocessExtension(options)
}

/**
 * Subprocess facts served on one authenticated channel.
 *
 * The extension holds no state between requests: every answer is a fact of the machine it runs on.
 */
class SubprocessExtension implements EndpointPrimitiveExtension {
  private readonly env: Readonly<NodeJS.ProcessEnv>
  private readonly platform: NodeJS.Platform

  /**
   * @param options - platform and environment the lookup uses.
   */
  constructor(options: SubprocessHelperOptions) {
    this.env = options.env ?? process.env
    this.platform = options.platform ?? process.platform
  }

  /**
   * @param op - request op the helper received.
   * @returns whether this extension owns the request.
   */
  handles(op: string): boolean {
    return SUBPROCESS_OPS.has(op)
  }

  /**
   * Execute one subprocess fact request.
   * @param payload - JSON body of the request frame.
   * @param signal - aborts when the helper stops serving the channel.
   * @returns the complete response body, echoing the request id.
   */
  async execute(payload: JsonValue, signal: AbortSignal): Promise<JsonValue> {
    const request = parseSubprocessRequest(payload)
    signal.throwIfAborted()
    switch (request.op) {
      case SUBPROCESS_OP_RESOLVE_EXECUTABLE:
        return {
          id: request.id,
          ok: true,
          value: { path: await resolveExecutable(request.command, request.env, this.env, this.platform) },
        }
      case SUBPROCESS_OP_ENVIRONMENT:
        return {
          id: request.id,
          ok: true,
          value: { platform: this.platform === 'win32' ? 'windows' as const : 'posix' as const },
        }
      /* v8 ignore next -- the request schema admits only the operations this switch maps. */
      default: return assertNever(request)
    }
  }
}

/**
 * Resolve one executable on the machine that owns the processes.
 * @param command - absolute path or bare program name.
 * @param overrides - explicit environment entries layered over the helper's own for the lookup.
 * @param base - the helper's environment.
 * @param platform - platform whose path rules apply.
 * @returns the canonical executable path.
 * @throws SubprocessError with code `SUBPROCESS_EXECUTABLE_NOT_FOUND` when no candidate is an executable file.
 * @throws SubprocessError with code `SUBPROCESS_INVALID_ARGV` when the command is a relative path.
 */
async function resolveExecutable(
  command: string,
  overrides: Readonly<Record<string, string>> | undefined,
  base: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): Promise<string> {
  const paths = platform === 'win32' ? win32 : posix
  const environment: Record<string, string> = {}
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined) environment[key] = value
  }
  for (const [key, value] of Object.entries(overrides ?? {})) environment[key] = value
  if (!paths.isAbsolute(command) && (command.includes('/') || (platform === 'win32' && command.includes('\\')))) {
    throw new SubprocessError(
      `cannot resolve ${JSON.stringify(command)}: a relative path has no resolution base; `
      + 'use an absolute path or a bare PATH name',
      'SUBPROCESS_INVALID_ARGV',
    )
  }
  const candidates = paths.isAbsolute(command)
    ? [command]
    : executableCandidates(command, environment, platform, paths)
  for (const candidate of candidates) {
    if (await isExecutableFile(candidate)) return candidate
  }
  throw new SubprocessError(
    paths.isAbsolute(command)
      ? `cannot resolve ${JSON.stringify(command)}: it is not an executable file on the endpoint machine`
      : `cannot resolve ${JSON.stringify(command)}: it is not on the endpoint machine's PATH`,
    'SUBPROCESS_EXECUTABLE_NOT_FOUND',
  )
}

/**
 * Build every path a bare command name may name on the platform.
 * @param command - bare program name.
 * @param env - merged environment holding `PATH` and `PATHEXT`.
 * @param platform - platform whose separator and extension rules apply.
 * @param paths - that platform's path rules.
 * @returns the candidate paths in lookup order.
 */
function executableCandidates(
  command: string,
  env: Readonly<Record<string, string>>,
  platform: NodeJS.Platform,
  paths: PlatformPath,
): string[] {
  const pathValue = environmentValue(env, 'PATH', platform) ?? ''
  const extensions = platform === 'win32' && paths.extname(command) === ''
    ? (environmentValue(env, 'PATHEXT', platform) ?? DEFAULT_PATHEXT).split(';')
    : ['']
  const delimiter = platform === 'win32' ? ';' : ':'
  return pathValue.split(delimiter).flatMap(directory =>
    extensions.map(extension => paths.resolve(process.cwd(), directory, `${command}${extension}`)))
}

/**
 * Read one environment name using the platform's case rules.
 * @param env - environment to read.
 * @param name - name to read.
 * @param platform - platform whose comparison applies.
 * @returns the value, or undefined when the environment holds none.
 */
function environmentValue(env: Readonly<Record<string, string>>, name: 'PATH' | 'PATHEXT', platform: NodeJS.Platform): string | undefined {
  const exact = env[name]
  if (exact !== undefined || platform !== 'win32') return exact
  const normalized = name.toUpperCase()
  return Object.entries(env).find(([key]) => key.toUpperCase() === normalized)?.[1]
}

/**
 * Test whether one path names an executable file.
 * @param candidate - path to test.
 * @returns true when the path is a file the endpoint account may execute.
 */
async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    if (!(await stat(candidate)).isFile()) return false
    await access(candidate, constants.X_OK)
    return true
  } catch (_unusableCandidate) {
    // A missing or inaccessible candidate is one failed lookup, not a helper failure.
    return false
  }
}
