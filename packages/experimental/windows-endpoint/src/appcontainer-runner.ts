/**
 * AppContainer confinement runner launched on the Windows endpoint machine.
 *
 * The host returns an argv that starts `dsh-endpoint-helper --appcontainer-runner` with the
 * profile, policy mode, workspace, and scratch directory. This module grants the profile SID the
 * policy's file access, publishes a container-scoped scratch environment, and starts the wrapped
 * argv through the supported process-attribute path: CreateProcessW with
 * EXTENDED_STARTUPINFO_PRESENT and PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES. A runner-side
 * failure prints {@link APP_CONTAINER_RUNNER_SIGNATURE} and exits
 * {@link APP_CONTAINER_RUNNER_FAILURE_EXIT}; the child is never started unrestricted.
 * @module @deepseek-ai/dsh-windows-endpoint/appcontainer-runner
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  allocPtrSlot,
  closeHandleChecked,
  decodePtr,
  extendWin32ProcessBindings,
  spawnAppContainerJobProcess,
  throwLastError,
  waitForProcessExit,
  type NativePtr,
} from '@deepseek-ai/dsh-win32-process'

/** Command-line flag that selects the runner entry inside the endpoint helper bundle. */
export const APP_CONTAINER_RUNNER_FLAG = '--appcontainer-runner'

/** Stderr prefix for every runner-side failure. */
export const APP_CONTAINER_RUNNER_SIGNATURE = 'dsh-appcontainer-run'

/** Exit code for a runner failure; the child did not run. */
export const APP_CONTAINER_RUNNER_FAILURE_EXIT = 127

/** Confined file-effect modes the runner translates. */
export type AppContainerRunnerMode = 'read-only' | 'workspace-write'

/** One parsed runner invocation. */
export interface AppContainerRunnerArguments {
  /** Windows profile name that owns the SID. */
  readonly profileName: string
  /** AppContainer SID string the child runs under. */
  readonly profileSid: string
  /** Existing directory confined writes or reads are rooted at. */
  readonly workspace: string
  /** Requested file-effect mode. */
  readonly mode: AppContainerRunnerMode
  /** Per-profile scratch directory granted alongside the workspace. */
  readonly scratch: string
  /** The wrapped program. */
  readonly command: string
  /** Arguments after the wrapped program. */
  readonly args: readonly string[]
}

/** One child launch request handed to the native layer. */
export interface AppContainerLaunchRequest {
  /** Program name or path from the wrapped argv. */
  readonly command: string
  /** Arguments after the program entry. */
  readonly args: readonly string[]
  /** Child working directory. */
  readonly cwd: string
  /** Complete child environment. */
  readonly env: Readonly<Record<string, string>>
  /** AppContainer profile SID. */
  readonly sid: NativePtr
}

/** One launched confined process. */
export interface AppContainerLaunchedProcess {
  /** Child process id. */
  readonly pid: number
  /** Wait for the direct child and return its exit code. */
  wait(): number
  /** Release the launch's Job handle. */
  close(): void
}

/** Native operations the runner needs; tests inject a stand-in. */
export interface AppContainerRunnerNative {
  /**
   * Parse one SID string into a binary SID.
   * @param sid - SID in string form.
   * @returns the allocated binary SID.
   */
  parseSid(sid: string): NativePtr
  /**
   * Release a binary SID returned by {@link parseSid}.
   * @param sid - allocated binary SID.
   */
  releaseSid(sid: NativePtr): void
  /**
   * Launch one AppContainer child.
   * @param request - program, arguments, cwd, environment, and SID.
   * @returns the launched process.
   */
  launch(request: AppContainerLaunchRequest): AppContainerLaunchedProcess
}

/** One icacls invocation result consumed by the grant helper. */
export type IcaclsRunner = (executable: string, args: readonly string[]) => {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

/** Settings and test seams for one runner invocation. */
export interface AppContainerRunnerOptions {
  /** Platform override; defaults to the running host. */
  readonly platform?: NodeJS.Platform
  /** Base environment, already scrubbed by the helper; defaults to the runner's own. */
  readonly env?: NodeJS.ProcessEnv
  /** Native layer; defaults to the Koffi bindings. */
  readonly native?: AppContainerRunnerNative
  /** ACL grant operation; defaults to icacls on Windows. */
  readonly grant?: (path: string, sid: string, permission: string) => void
  /** Whether one directory's DACL already shows the SID; defaults to an icacls read-back. */
  readonly isGranted?: (path: string, sid: string) => boolean
  /** Writes one failure or cleanup line; defaults to standard error. */
  readonly writeError?: (line: string) => void
}

/**
 * Parse the arguments after the runner flag.
 * @param argv - arguments after {@link APP_CONTAINER_RUNNER_FLAG}.
 * @returns the validated invocation.
 * @throws when a flag is missing, unknown, duplicated, or the wrapped argv is empty.
 */
export function parseAppContainerRunnerArguments(argv: readonly string[]): AppContainerRunnerArguments {
  const values = new Map<string, string>()
  let index = 0
  for (; index < argv.length; index += 1) {
    const token = argv[index]
    /* v8 ignore next -- the loop bound guarantees a token */
    if (token === undefined) continue
    if (token === '--') {
      index += 1
      break
    }
    if (!['--profile-name', '--profile-sid', '--workspace', '--mode', '--scratch'].includes(token)) {
      throw new Error(`unknown runner argument: ${token}`)
    }
    if (values.has(token)) throw new Error(`runner argument was given more than once: ${token}`)
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`runner argument ${token} requires a value`)
    values.set(token, value)
    index += 1
  }
  const required = (flag: string): string => {
    const value = values.get(flag)
    if (value === undefined) throw new Error(`missing runner argument ${flag}`)
    return value
  }
  const mode = required('--mode')
  if (mode !== 'read-only' && mode !== 'workspace-write') {
    throw new Error(`unknown confinement mode: ${mode}`)
  }
  const profileName = required('--profile-name')
  if (!/^[A-Za-z0-9._-]+$/u.test(profileName)) {
    throw new Error(`invalid AppContainer profile name: ${profileName}`)
  }
  const command = argv[index]
  if (command === undefined) throw new Error('missing wrapped command after --')
  return {
    profileName,
    profileSid: required('--profile-sid'),
    workspace: required('--workspace'),
    mode,
    scratch: required('--scratch'),
    command,
    args: argv.slice(index + 1),
  }
}

/**
 * Translate one mode into the icacls permission spelling for a granted directory.
 * @param mode - requested file-effect mode.
 * @returns the permission clause appended after `*SID:`.
 */
export function aclPermission(mode: AppContainerRunnerMode): string {
  return mode === 'workspace-write' ? '(OI)(CI)(M)' : '(OI)(CI)(RX)'
}

/**
 * Merge mode-specific overrides into the scrubbed helper environment, matching Windows names
 * case-insensitively and keeping the override's spelling.
 * @param base - environment inherited from the helper.
 * @param scratch - per-profile scratch root.
 * @param profileName - profile name used by the container's LOCALAPPDATA redirect.
 * @returns the complete environment for the confined child.
 */
export function buildAppContainerEnvironment(
  base: Readonly<NodeJS.ProcessEnv>,
  scratch: string,
  profileName: string,
): Record<string, string> {
  const home = join(scratch, 'home')
  const entries = new Map<string, [string, string]>()
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue
    entries.set(key.toUpperCase(), [key, value])
  }
  const overrides: Record<string, string> = {
    LOCALAPPDATA: home,
    USERPROFILE: home,
    HOME: home,
    APPDATA: join(home, 'AppData'),
    TEMP: join(scratch, 'temp'),
    TMP: join(scratch, 'temp'),
    DSH_SCRATCH: scratch,
  }
  for (const [key, value] of Object.entries(overrides)) entries.set(key.toUpperCase(), [key, value])
  // The profile name only contributes to the redirect path the shell creates under LOCALAPPDATA.
  const redirect = join(home, 'Packages', profileName, 'AC', 'Temp')
  mkdirSync(redirect, { recursive: true })
  return Object.fromEntries([...entries.values()])
}

/**
 * Run one icacls grant and verify the SID appears in the resulting DACL.
 * @param path - file or directory whose DACL is edited.
 * @param sid - AppContainer SID string.
 * @param permission - icacls permission clause.
 * @param runner - icacls process runner.
 * @throws when either icacls call fails or the read-back lacks the SID.
 */
export function applyIcaclsGrant(
  path: string,
  sid: string,
  permission: string,
  runner: IcaclsRunner,
): void {
  const executable = 'icacls'
  const granted = runner(executable, [path, '/grant', `*${sid}:${permission}`])
  if (granted.status !== 0) {
    throw new Error(`icacls grant failed for ${path} (exit ${String(granted.status)}): ${granted.stderr.trim()}`)
  }
  const readBack = runner(executable, [path])
  if (readBack.status !== 0) {
    throw new Error(`icacls read-back failed for ${path} (exit ${String(readBack.status)}): ${readBack.stderr.trim()}`)
  }
  if (!readBack.stdout.toUpperCase().includes(sid.toUpperCase())) {
    throw new Error(`icacls read-back did not show ${sid} on ${path}`)
  }
}

/** One verified workspace grant remembered in the profile's scratch directory. */
interface WorkspaceGrantMarker {
  /** Absolute workspace path whose DACL was verified. */
  readonly workspace: string
  /** Profile SID the grant was applied for. */
  readonly sid: string
  /** icacls permission clause the grant carried. */
  readonly permission: string
}

/** File name of the verified workspace grant marker inside the profile scratch directory. */
const WORKSPACE_GRANT_MARKER = 'workspace-grant.json'

/**
 * Read the verified workspace grant marker.
 * @param scratch - per-profile scratch directory.
 * @returns the marker when it is readable and well formed, otherwise undefined.
 */
function readWorkspaceGrantMarker(scratch: string): WorkspaceGrantMarker | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(scratch, WORKSPACE_GRANT_MARKER), 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const record = parsed as { workspace?: unknown; sid?: unknown; permission?: unknown }
    if (typeof record.workspace !== 'string' || typeof record.sid !== 'string' || typeof record.permission !== 'string') {
      return undefined
    }
    return { workspace: record.workspace, sid: record.sid, permission: record.permission }
  } catch (_readError) {
    return undefined
  }
}

/**
 * Remember one verified workspace grant in the profile scratch directory.
 * @param scratch - per-profile scratch directory.
 * @param marker - verified workspace grant to remember.
 */
function writeWorkspaceGrantMarker(scratch: string, marker: WorkspaceGrantMarker): void {
  try {
    writeFileSync(join(scratch, WORKSPACE_GRANT_MARKER), JSON.stringify(marker))
  } catch (_writeError) {
    // A marker write failure leaves the verified grant in place; the next run repeats the grant.
  }
}

/**
 * Default grant operation: invoke icacls through the host process.
 * @param path - file or directory whose DACL is edited.
 * @param sid - AppContainer SID string.
 * @param permission - icacls permission clause.
 */
/* v8 ignore start -- the real icacls process runs only on Windows; injected grant operations cover the decision logic. */
function defaultGrant(path: string, sid: string, permission: string): void {
  applyIcaclsGrant(path, sid, permission, (executable, args) => {
    const result = spawnSync(executable, args, { encoding: 'utf8' })
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
    }
  })
}

/**
 * Default grant check: read one directory's DACL with icacls.
 * @param path - directory whose DACL is read.
 * @param sid - AppContainer SID string to find.
 * @returns whether the read-back shows the SID.
 */
function defaultIsGranted(path: string, sid: string): boolean {
  const result = spawnSync('icacls', [path], { encoding: 'utf8' })
  return result.status === 0 && result.stdout.toUpperCase().includes(sid.toUpperCase())
}

/**
 * Load the real native runner over the shared Win32 process bindings.
 * @returns the AppContainer launch operations.
 */
/* v8 ignore start -- resolves Koffi Win32 libraries; only the Windows host can execute this path. */
function loadNative(): AppContainerRunnerNative {
  const api = extendWin32ProcessBindings<Record<string, never>>(() => ({}))
  const parseSid = (sid: string): NativePtr => {
    const slot = allocPtrSlot()
    if (api.convertStringSidToSidW(sid, slot) === 0) throwLastError(api, 'ConvertStringSidToSidW', sid)
    const parsed = decodePtr(slot)
    if (parsed === null) throw new Error(`ConvertStringSidToSidW returned a null SID for ${sid}`)
    return parsed
  }
  const launch = (request: AppContainerLaunchRequest): AppContainerLaunchedProcess => {
    const child = spawnAppContainerJobProcess(api, {
      command: request.command,
      applicationName: null,
      args: request.args,
      cwd: request.cwd,
      env: request.env,
      stdio: { stdin: 0, stdout: 1, stderr: 2 },
      appContainerSid: request.sid,
    })
    return {
      pid: child.pid,
      wait: () => waitForProcessExit(api, child.process),
      close: () => { closeHandleChecked(api, child.job, 'AppContainer child job') },
    }
  }
  return {
    parseSid,
    releaseSid: (sid) => { api.localFree(sid) },
    launch,
  }
}
/* v8 ignore stop */

/**
 * Create the directories the confined process's scratch and LOCALAPPDATA redirect need.
 * @param scratch - per-profile scratch root.
 */
function prepareScratchDirectories(scratch: string): void {
  mkdirSync(join(scratch, 'home', 'AppData'), { recursive: true })
  mkdirSync(join(scratch, 'temp'), { recursive: true })
}

/**
 * Check whether a path is an existing directory.
 * @param label - option name used in the failure text.
 * @param path - path to inspect.
 * @returns the resolved absolute path.
 */
function requireDirectory(label: string, path: string): string {
  const absolute = resolve(path)
  if (!existsSync(absolute) || !statSync(absolute).isDirectory()) {
    throw new Error(`${label} is not an existing directory: ${absolute}`)
  }
  return absolute
}

/**
 * Run one confined command.
 * @param argv - arguments after {@link APP_CONTAINER_RUNNER_FLAG}.
 * @param options - platform, environment, and test seams.
 * @returns the child's exit code, or {@link APP_CONTAINER_RUNNER_FAILURE_EXIT} when the runner failed.
 */
export function runAppContainerRunner(
  argv: readonly string[],
  options: AppContainerRunnerOptions = {},
): number {
  const writeError = options.writeError ?? ((line: string) => { process.stderr.write(`${line}\n`) })
  const reportedFailure = (error: unknown): number => {
    writeError(`${APP_CONTAINER_RUNNER_SIGNATURE}: ${error instanceof Error ? error.message : String(error)}`)
    return APP_CONTAINER_RUNNER_FAILURE_EXIT
  }
  try {
    const platform = options.platform ?? process.platform
    if (platform !== 'win32') throw new Error(`the AppContainer runner requires Windows, not ${platform}`)
    const parsed = parseAppContainerRunnerArguments(argv)
    const workspace = requireDirectory('--workspace', parsed.workspace)
    const scratch = resolve(parsed.scratch)
    prepareScratchDirectories(scratch)
    requireDirectory('--scratch', scratch)
    const envBase = options.env ?? process.env
    const env = buildAppContainerEnvironment(envBase, scratch, parsed.profileName)
    const grant = options.grant ?? defaultGrant
    const isGranted = options.isGranted ?? defaultIsGranted
    const permission = aclPermission(parsed.mode)
    const marker = readWorkspaceGrantMarker(scratch)
    const markerMatches = marker !== undefined
      && marker.workspace === workspace
      && marker.sid === parsed.profileSid
      && marker.permission === permission
    if (!markerMatches || !isGranted(workspace, parsed.profileSid)) {
      grant(workspace, parsed.profileSid, permission)
      writeWorkspaceGrantMarker(scratch, { workspace, sid: parsed.profileSid, permission })
    }
    grant(scratch, parsed.profileSid, permission)
    const native = options.native ?? loadNative()
    const sid = native.parseSid(parsed.profileSid)
    let launched: AppContainerLaunchedProcess | undefined
    let exitCode = APP_CONTAINER_RUNNER_FAILURE_EXIT
    try {
      launched = native.launch({
        command: parsed.command,
        args: parsed.args,
        cwd: workspace,
        env,
        sid,
      })
      exitCode = launched.wait()
    } finally {
      if (launched !== undefined) {
        try {
          launched.close()
        } catch (error) {
          writeError(`${APP_CONTAINER_RUNNER_SIGNATURE}: cleanup: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      try {
        native.releaseSid(sid)
      } catch (error) {
        writeError(`${APP_CONTAINER_RUNNER_SIGNATURE}: cleanup: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return exitCode
  } catch (error) {
    return reportedFailure(error)
  }
}
