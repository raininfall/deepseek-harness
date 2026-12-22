/**
 * Scheduled-task supervision for the endpoint helper.
 *
 * The helper registers itself as a scheduled task of the installing account, so a crashed helper
 * comes back without an operator. The task repeats every five minutes with `IgnoreNew`, runs as the
 * same account through an interactive token, and carries no stored credentials. That repetition is
 * the whole recovery mechanism: Task Scheduler's restart-on-failure policy did not retry a killed or
 * non-zero-exit action within a minute on the acceptance host, while a repetition trigger started
 * the helper again on the next tick. A repetition trigger instead of a logon trigger is also what
 * keeps registration unelevated: Windows refuses a logon trigger to a medium-integrity caller, while
 * a time trigger repeats indefinitely and catches up a missed start through `StartWhenAvailable`. It
 * is not a Windows service: its first start after logon waits for the next repetition, and it stops
 * when the account logs off. Registration writes the task XML to a temporary file and calls
 * `schtasks`, so a failure names either the file or the command output that produced it.
 * @module @deepseek-ai/dsh-endpoint-helper/service
 */
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { errorMessage, HarnessError } from '@deepseek-ai/dsh-error'
import { windowsCommandLine } from '@deepseek-ai/dsh-windows-endpoint'
import type { ReverseSshTunnelOptions } from './reverse-ssh.ts'

/** Task name used when `--service-task-name` is absent. */
export const DEFAULT_SERVICE_TASK_NAME = 'dsh-endpoint-helper'

/** Repetition interval of the trigger that starts the helper again after it exits. */
export const SERVICE_REPETITION_INTERVAL = 'PT5M'

/** Delay between registration and the first scheduled start. */
const SERVICE_START_DELAY_MS = 60_000

/** The one activity description the registered task carries, shown by Task Scheduler. */
const TASK_DESCRIPTION = 'Serve the DeepSeek Harness Windows execution endpoint for this account.'

/** Task names Task Scheduler accepts here: no XML metacharacters, no command-line syntax. */
const TASK_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._\\-]*$/

/** Byte-order mark every Task Scheduler XML file starts with. */
const XML_BYTE_ORDER_MARK = '\uFEFF'

/** Failure classes service registration reports. */
export type HelperServiceErrorCode =
  | 'SERVICE_UNSUPPORTED'
  | 'SERVICE_TASK_NAME_INVALID'
  | 'SERVICE_TASK_FAILED'
  | 'SERVICE_TASK_FILE_FAILED'

/** A supervision failure that names the task, the file, or the command that produced it. */
export class HelperServiceError extends HarnessError {
  /** Stable failure class callers route on rather than parsing the message. */
  declare readonly code: HelperServiceErrorCode
}

/**
 * Runs one `schtasks` argument vector to completion.
 *
 * A runner may throw; the error propagates to the caller unchanged. The default runner converts a
 * spawn failure and a non-zero exit into `HelperServiceError`.
 */
export type HelperTaskRunner = (args: readonly string[]) => void

/** The listener settings the registered task reproduces on every start. */
export interface HelperServiceEndpoint {
  /** TCP port the supervised helper listens on. */
  readonly port: number
  /** Interface the supervised helper binds. */
  readonly bind: string
  /** Secret file the supervised helper reads; already absolute. */
  readonly secretFile: string
  /** Reverse SSH tunnel settings the supervised helper starts; omitted starts no tunnel. */
  readonly reverseSsh?: ReverseSshTunnelOptions
}

/** Settings one supervised start needs. */
export interface HelperServiceTaskOptions {
  /** Scheduled-task name to create or delete. */
  readonly taskName: string
  /** Helper executable entry the task starts, absolute. */
  readonly binPath: string
  /** Node executable the task runs; defaults to the one installing the task. */
  readonly execPath?: string
  /** Registration time the first scheduled start is counted from. */
  readonly now: Date
}

/** One scheduled-task definition, before it becomes XML. */
export interface HelperServiceTask {
  /** Task name to create. */
  readonly taskName: string
  /** Executable the action starts. */
  readonly command: string
  /** Arguments after the executable, helper entry first. */
  readonly args: readonly string[]
  /** Directory relative paths in `args` resolve in. */
  readonly workingDirectory: string
  /** First scheduled start, as local `YYYY-MM-DDTHH:MM:SS`. */
  readonly startBoundary: string
}

/** Test seams and platform override for registration. */
export interface HelperServiceDeps {
  /** Platform whose task support applies; defaults to the running one, and tests override it. */
  readonly platform?: NodeJS.Platform
  /** Replaces the `schtasks` call; tests record the argument vector instead. */
  readonly run?: HelperTaskRunner
  /** Replaces the temporary-file writer; returns the path handed to `schtasks`. */
  readonly writeTaskFile?: (xml: string) => string
  /** Replaces the temporary-file cleanup for the path the writer returned. */
  readonly removeTaskFile?: (path: string) => void
}

/**
 * Describe why a task name is unusable.
 * @param name - candidate task name, possibly containing `\` folder separators.
 * @returns the problem, or undefined when Task Scheduler accepts the name here.
 */
export function taskNameProblem(name: string): string | undefined {
  if (name.length === 0) return 'the task name must not be empty'
  if (!TASK_NAME_PATTERN.test(name)) {
    return `the task name ${JSON.stringify(name)} may contain letters, digits, spaces, ".", "_", "-", and ` +
      '"\\" folder separators, and must start with a letter or a digit'
  }
  if (/[\\ ]$/.test(name)) return `the task name ${JSON.stringify(name)} must not end with a backslash or a space`
  return undefined
}

/**
 * Build the task that reproduces one helper invocation.
 * @param endpoint - listener settings the supervised helper applies.
 * @param options - task name, helper entry, and Node executable.
 * @returns the task definition to render or register.
 */
export function serviceTaskFromEndpoint(
  endpoint: HelperServiceEndpoint,
  options: HelperServiceTaskOptions,
): HelperServiceTask {
  const command = options.execPath ?? process.execPath
  const args = [
    options.binPath,
    '--port', String(endpoint.port),
    '--bind', endpoint.bind,
    '--secret-file', endpoint.secretFile,
  ]
  const ssh = endpoint.reverseSsh
  if (ssh !== undefined) {
    args.push(
      '--reverse-ssh-program', ssh.program,
      '--reverse-ssh-host', ssh.host,
    )
    if (ssh.port !== undefined) args.push('--reverse-ssh-port', String(ssh.port))
    if (ssh.user !== undefined) args.push('--reverse-ssh-user', ssh.user)
    if (ssh.identityFile !== undefined) args.push('--reverse-ssh-identity-file', ssh.identityFile)
    args.push(
      '--reverse-ssh-remote-bind', ssh.remoteBind,
      '--reverse-ssh-remote-port', String(ssh.remotePort),
      '--reverse-ssh-retry-ms', String(ssh.retryDelayMs),
    )
  }
  return {
    taskName: options.taskName,
    command,
    args,
    workingDirectory: dirname(options.binPath),
    startBoundary: formatStartBoundary(new Date(options.now.getTime() + SERVICE_START_DELAY_MS)),
  }
}

/**
 * Render one start time the task XML accepts.
 * @param time - local time the trigger starts at.
 * @returns the local wall-clock form `YYYY-MM-DDTHH:MM:SS`, which Task Scheduler reads as local time.
 */
function formatStartBoundary(time: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${String(time.getFullYear())}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}` +
    `T${pad(time.getHours())}:${pad(time.getMinutes())}:${pad(time.getSeconds())}`
}

/**
 * Render the Task Scheduler XML for one supervised helper.
 *
 * The action's argument line is quoted with the platform's `CommandLineToArgvW` rules, so a path
 * containing spaces reaches the started process as one argument. The task has no execution time
 * limit, ignores a start while it is already running, and repeats every five minutes, which is how
 * a helper that exited comes back.
 * @param task - task definition to render.
 * @returns the XML document, without a byte-order mark.
 * @throws HelperServiceError when the task name is unusable.
 */
export function renderServiceTaskXml(task: HelperServiceTask): string {
  rejectTaskName(task.taskName)
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>${escapeXml(TASK_DESCRIPTION)}</Description>
  </RegistrationInfo>
  <Triggers>
    <TimeTrigger>
      <Repetition>
        <Interval>${SERVICE_REPETITION_INTERVAL}</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <StartBoundary>${escapeXml(task.startBoundary)}</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <StartWhenAvailable>true</StartWhenAvailable>
    <Hidden>false</Hidden>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${escapeXml(task.command)}</Command>
      <Arguments>${escapeXml(windowsCommandLine(task.args))}</Arguments>
      <WorkingDirectory>${escapeXml(task.workingDirectory)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`
}

/**
 * Register one supervised helper and report a failed registration.
 * @param task - task definition to register.
 * @param deps - platform override and test seams.
 * @throws HelperServiceError when the platform has no Task Scheduler, the task name is unusable, the
 *   temporary file cannot be written, or `schtasks` rejects the registration.
 */
export function installHelperService(task: HelperServiceTask, deps: HelperServiceDeps = {}): void {
  rejectTaskName(task.taskName)
  assertServiceSupported(deps)
  const writeTaskFile = deps.writeTaskFile ?? writeTaskFileToTemporaryDirectory
  const removeTaskFile = deps.removeTaskFile ?? removeTemporaryTaskFile
  const path = writeTaskFile(renderServiceTaskXml(task))
  try {
    runSchtasks(['/Create', '/TN', task.taskName, '/XML', path, '/F'], deps)
  } finally {
    discardTaskFile(path, removeTaskFile)
  }
}

/**
 * Delete one supervised helper.
 * @param taskName - task the helper registered.
 * @param deps - platform override and test seams.
 * @throws HelperServiceError when the platform has no Task Scheduler, the task name is unusable, or
 *   `schtasks` cannot delete the task.
 */
export function uninstallHelperService(taskName: string, deps: HelperServiceDeps = {}): void {
  rejectTaskName(taskName)
  assertServiceSupported(deps)
  runSchtasks(['/Delete', '/TN', taskName, '/F'], deps)
}

/**
 * Reject a task name Task Scheduler cannot store.
 * @param name - candidate task name.
 * @throws HelperServiceError when the name is empty or holds a character outside the accepted set.
 */
function rejectTaskName(name: string): void {
  const problem = taskNameProblem(name)
  if (problem !== undefined) throw new HelperServiceError(problem, 'SERVICE_TASK_NAME_INVALID')
}

/**
 * Reject a platform without Task Scheduler before any other work.
 * @param deps - platform override and test seams.
 * @throws HelperServiceError when the platform is not Windows.
 */
export function assertServiceSupported(deps: HelperServiceDeps = {}): void {
  const platform = deps.platform ?? process.platform
  if (platform !== 'win32') {
    throw new HelperServiceError(
      `service registration needs Windows Task Scheduler; this host is ${platform}`,
      'SERVICE_UNSUPPORTED',
    )
  }
}

/**
 * Run one `schtasks` argument vector.
 * @param args - arguments after the executable.
 * @param deps - runner override.
 * @throws HelperServiceError when `schtasks` cannot run or exits non-zero.
 */
function runSchtasks(args: readonly [string, ...string[]], deps: HelperServiceDeps): void {
  const run = deps.run
  if (run !== undefined) {
    run(args)
    return
  }
  const result = spawnSync('schtasks', [...args], { encoding: 'utf8', windowsHide: true })
  if (result.error !== undefined) {
    throw new HelperServiceError(
      `could not run schtasks: ${result.error.message}`,
      'SERVICE_TASK_FAILED',
      { cause: result.error },
    )
  }
  if (result.status !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${String(result.status)}`
    throw new HelperServiceError(`schtasks ${args[0]} failed: ${detail}`, 'SERVICE_TASK_FAILED')
  }
}

/**
 * Write task XML where Task Scheduler can read it.
 * @param xml - XML document without a byte-order mark.
 * @returns the path of the written file.
 * @throws HelperServiceError when the file cannot be written.
 */
function writeTaskFileToTemporaryDirectory(xml: string): string {
  const path = join(tmpdir(), `dsh-endpoint-helper-${randomUUID()}.xml`)
  try {
    // Task Scheduler reads its XML as Unicode; a UTF-8 file with this declaration fails to parse.
    writeFileSync(path, `${XML_BYTE_ORDER_MARK}${xml}`, 'utf16le')
  } catch (error) {
    throw new HelperServiceError(
      `could not write the task XML to ${path}: ${errorMessage(error)}`,
      'SERVICE_TASK_FILE_FAILED',
      { cause: error },
    )
  }
  return path
}

/**
 * Remove one written task file.
 * @param path - file path the writer returned.
 */
function removeTemporaryTaskFile(path: string): void {
  rmSync(path, { force: true })
}

/**
 * Discard the written task file without masking the registration outcome.
 * @param path - file path the writer returned.
 * @param remove - cleanup seam; the default removes the temporary file.
 */
function discardTaskFile(path: string, remove: (path: string) => void): void {
  try {
    remove(path)
  } catch (_cleanupError) {
    // A leftover task file holds no state anything reads, and the caller has to hear the
    // registration outcome rather than a cleanup failure.
  }
}

/**
 * Escape text for an XML element body.
 * @param text - text that may contain XML metacharacters.
 * @returns the same text with `&`, `<`, and `>` escaped.
 */
function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}
