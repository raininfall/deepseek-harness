/**
 * Live acceptance driver for the Windows remote execution endpoint.
 *
 * Boots an in-process Cordis composition with the real endpoint connection service, the PowerShell,
 * filesystem, and subprocess endpoint providers, the directory-picker browse backend, the native
 * tool registry, and the model-facing `pwsh` and filesystem tools, then drives every scenario
 * through `ctx.tools.execute`, the browse capability, or the subprocess seam itself and asserts on
 * the model-visible text or the collected output. The driver runs on a host that is not the Windows
 * machine: the peer address and pre-shared key select the machine, and the writable root selects
 * the workspace there.
 *
 * The base run includes `shell-path-ripgrep`: the helper's packaged ripgrep directory must sit on the `PATH` a
 * remote shell resolves through, not only in the subprocess extension's resolve answer.
 *
 * With `--runner-command`, a second composition replaces the plain executor with the confining one
 * (`dsh-pwsh-endpoint/sandbox` over `dsh-windows-endpoint/sandbox` and `dsh-sandbox-policy`) and the
 * AppContainer scenarios run against it: a confined write inside the workspace succeeds with full
 * enforcement facts, a confined write outside it surfaces the model-visible denial marker, a
 * confined command whose spawned child writes outside is denied through the inherited token, the
 * absolute-path workflow of a `write` tool, a confined script run, and a `read` tool closes without
 * a denial, and the `appcontainer-profile` wire operations create, release, and adopt profiles,
 * with the profile's registry mapping appearing while live and disappearing after release, and a confined shell
 * resolves `rg` through `PATH` and starts it, which needs the container read-and-execute grant on the packaged
 * ripgrep directory rather than a folder-only grant. That last scenario reports SKIP, naming the ancestor grant,
 * when the workspace sits below an ungranted intermediate ancestor. Without the flag every confined scenario
 * reports SKIP.
 *
 * The two comparison compositions used by the schema-invariance scenarios mount the local
 * providers (`dsh-pwsh-local`, `dsh-fs-local`) with registration only; no local command runs and no
 * repository file is written. `WorkingDirectory` is mounted as the real plugin with a host-local
 * default directory, because no tool call in this driver carries an Agent or Session: endpoint
 * providers supply every working directory from the deployment `--root`, so the host default is
 * never resolved against the Windows filesystem.
 *
 * Usage:
 *   pnpm exec tsx scripts/verify-windows-endpoint.ts \
 *     --host 127.0.0.1 --port 3082 \
 *     --secret-file /path/to/secret \
 *     --root 'C:\projects\_tmp_endpoint_accept' \
 *     [--runner-command 'C:\Program Files\nodejs\node.exe;C:\dsh-endpoint\lib\bin.js'] \
 *     [--scratch-root 'C:\projects\_tmp_endpoint_accept\_scratch'] [--json]
 *
 * Exit codes: 0 all scenarios passed, 1 a scenario failed or the endpoint was unreachable, 2 a
 * usage problem before any connection. Skipped confinement scenarios do not fail the run when
 * `--runner-command` is absent. The secret value is never printed.
 * @module
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { win32 } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import EndpointDirectoryPicker from '@deepseek-ai/dsh-directory-picker-endpoint'
import EndpointConnection from '@deepseek-ai/dsh-endpoint'
import EndpointFileSystem from '@deepseek-ai/dsh-fs-endpoint'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { DirectoryPickerError } from '@deepseek-ai/dsh-host-directory-picker'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import PwshEndpointExecutor from '@deepseek-ai/dsh-pwsh-endpoint'
import SandboxPwshEndpointExecutor from '@deepseek-ai/dsh-pwsh-endpoint/sandbox'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import PwshLocalExecutor from '@deepseek-ai/dsh-pwsh-local'
import EndpointSubprocessRuntime from '@deepseek-ai/dsh-subprocess-endpoint'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as ShellEnvPlugin from '@deepseek-ai/dsh-shell-env'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime, { projectToolSchema, type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import * as ToolPwsh from '@deepseek-ai/dsh-tool-pwsh'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  APP_CONTAINER_PROFILE_ENSURE,
  APP_CONTAINER_PROFILE_RELEASE,
  appContainerProfileName,
  connectEndpointChannel,
  EndpointTransportError,
  EndpointSession,
} from '@deepseek-ai/dsh-windows-endpoint'
import AppContainerFileSystemSandbox from '@deepseek-ai/dsh-windows-endpoint/sandbox'
import type {
  AppContainerProfileHandle,
  EndpointSessionApi,
} from '@deepseek-ai/dsh-windows-endpoint'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'

/** Exit status for a run whose scenarios all passed. */
const EXIT_PASS = 0

/** Exit status for a failed scenario, an unreachable endpoint, or a composition that could not load. */
const EXIT_SCENARIO_FAILURE = 1

/** Exit status for a usage problem; no connection is attempted. */
const EXIT_USAGE = 2

/** Deadline for the TLS handshake, which also bounds an unreachable peer; it bounds no work after it. */
const CONNECT_TIMEOUT_MS = 10_000

/** Deadline for one scenario's awaited work, so a stuck remote process or browse call cannot hang the driver. */
const SCENARIO_TIMEOUT_MS = 60_000

/** Absolute Windows path forms: a drive-qualified path or a UNC share. */
const WINDOWS_ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/])/

/** Exactly the 64 hexadecimal characters of the endpoint secret. */
const ENDPOINT_SECRET = /^[0-9a-f]{64}$/i

/** Largest detail the driver prints for one scenario, keeping exact observed text where it matters. */
const MAX_DETAIL_LENGTH = 8_000

/** Base scenario names in execution order, run against the unconfined composition. */
const SCENARIO_NAMES = [
  'pwsh-output',
  'pwsh-exit-code',
  'fs-write',
  'fs-read',
  'pwsh-read-file',
  'pwsh-directory-listing',
  'fs-mkdir',
  'fs-sandbox-denied',
  'subprocess-spawn',
  'subprocess-resolve',
  'shell-path-ripgrep',
  'wrong-secret-handshake',
  'schema-invariance-pwsh',
  'schema-invariance-fs',
] as const

/** Model-visible file content the write and read scenarios share. */
const CONTENT_LINES = ['acceptance line one', 'second line: endpoint', 'third line: héllo ✓'] as const

/** Directory the browse-backend scenario creates under the configured root. */
const CREATED_DIR_NAME = 'created'

/** Listing bound the browse backend applies while serving the acceptance root; one level, far above its size. */
const BROWSE_MAX_ENTRIES = 1_000

/** The exact text written through the `write` tool; the trailing newline makes three lines. */
const CONTENT = `${CONTENT_LINES.join('\n')}\n`

/** Confinement scenario names appended after the base scenarios when `--runner-command` is given. */
const CONFINED_SCENARIO_NAMES = [
  'confine-allowed',
  'confine-denied',
  'confine-child',
  'confine-workflow',
  'confine-path-rg',
  'profile-sweep',
] as const

/** Every scenario name, base first, in report order. */
const ALL_SCENARIO_NAMES = [...SCENARIO_NAMES, ...CONFINED_SCENARIO_NAMES] as const

/** Windows directory outside the acceptance root that the confined denials target. */
const PUBLIC_DIR = 'C:\\Users\\Public'

/** The profile session key the sandbox provider uses for calls without a Session. */
const AGENTLESS_PROFILE_KEY = 'agentless'

/** HKCU registry whose subkeys carry each live AppContainer profile's SID and Moniker name. */
const APP_CONTAINER_MAPPINGS_KEY
  = 'HKCU:\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppContainer\\Mappings'

/** Filesystem tools whose definitions the schema-invariance scenario compares. */
const FS_TOOL_NAMES = ['read', 'read_image', 'write', 'edit', 'apply_patch'] as const

/** Built-in Windows executable the subprocess scenarios start and resolve. */
const WINDOWS_WHERE = 'C:\\Windows\\System32\\where.exe'

/** Terminate-escalation grace the subprocess scenarios grant the endpoint. */
const SUBPROCESS_GRACE_MS = 5_000

/** Parsed command line. */
interface ParsedArguments {
  /** Peer host or address. */
  readonly host: string
  /** Peer TCP port. */
  readonly port: number
  /** File holding either the bare secret or `SECRET=<hex>`. */
  readonly secretFile: string
  /** Writable Windows directory every scenario works under. */
  readonly root: string
  /** Whether to print one JSON object instead of scenario lines. */
  readonly json: boolean
  /** Argv on the Windows machine that starts the helper in runner mode; empty without confinement. */
  readonly runnerCommand: readonly string[]
  /** Windows directory holding per-profile confinement scratch (default: `<root>\_scratch`). */
  readonly scratchRoot: string
}

/** Deployment inputs for one run: the parsed command line plus the secret read from its file. */
interface CliOptions extends ParsedArguments {
  /** Validated pre-shared secret, read before any connection. */
  readonly secret: string
}

/** One scenario outcome, ready for either output format. */
interface ScenarioResult {
  /** Scenario name. */
  readonly name: string
  /** Whether the scenario's assertions held, or that its options were absent. */
  readonly status: 'PASS' | 'FAIL' | 'SKIP'
  /** What was observed, or the exact failure text. */
  readonly detail: string
}

/** The command line asked for help. */
class HelpRequested extends Error {}

/** The command line is not usable; the driver reports usage and exits 2. */
class UsageError extends Error {}

const USAGE = `Usage: pnpm exec tsx scripts/verify-windows-endpoint.ts --host <host> --port <port> --secret-file <path> --root <windows-path> [--runner-command <argv>] [--scratch-root <windows-path>] [--json]

Runs the live Windows endpoint acceptance scenarios through the model-facing pwsh and file tools, the directory-picker browse backend, and the subprocess seam.

Arguments:
  --host <host>         Host or address the Windows helper listens on (required)
  --port <port>         TCP port the Windows helper listens on, 1 through 65535 (required)
  --secret-file <path>  File holding the 64-hex pre-shared secret, bare or as SECRET=<hex> (required)
  --root <windows-path> Absolute writable Windows directory for this run (required)
  --runner-command <argv>
                        Optional ';' or ',' separated argv that starts the endpoint helper on the
                        Windows machine, for example
                        'C:\\Program Files\\nodejs\\node.exe;C:\\dsh-endpoint\\lib\\bin.js'.
                        Enables the AppContainer confinement scenarios.
  --scratch-root <windows-path>
                        Optional absolute Windows directory for confinement scratch
                        (default: <root>\\_scratch); requires --runner-command.
  --json                Print one JSON object instead of PASS/FAIL lines
  --help, -h            Print this text without connecting

Exit codes: 0 all scenarios passed (skipped confinement scenarios do not fail the run), 1 a
scenario failed, 2 a usage problem.
`

/**
 * Parse and validate the command line. No filesystem read and no connection happens here.
 * @param argv - arguments after the script path.
 * @returns the validated options.
 * @throws HelpRequested when help was requested.
 * @throws UsageError when an argument is unknown, missing, or out of range.
 */
function parseArguments(argv: readonly string[]): ParsedArguments {
  const values = new Map<string, string>()
  let json = false
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === undefined) continue
    if (argument === '--help' || argument === '-h') throw new HelpRequested()
    if (argument === '--json') {
      json = true
      continue
    }
    const separator = argument.indexOf('=')
    const flag = separator === -1 ? argument : argument.slice(0, separator)
    if (flag !== '--host' && flag !== '--port' && flag !== '--secret-file' && flag !== '--root'
      && flag !== '--runner-command' && flag !== '--scratch-root') {
      throw new UsageError(`unknown argument ${JSON.stringify(argument)}`)
    }
    if (values.has(flag)) throw new UsageError(`argument ${flag} was given more than once`)
    let value = separator === -1 ? undefined : argument.slice(separator + 1)
    if (value === undefined) {
      index += 1
      value = argv[index]
    }
    if (value === undefined || value.length === 0 || value.startsWith('--')) {
      throw new UsageError(`argument ${flag} requires a non-empty value`)
    }
    values.set(flag, value)
  }
  const host = requiredValue(values, '--host')
  const portText = requiredValue(values, '--port')
  if (!/^[0-9]+$/.test(portText)) {
    throw new UsageError(`--port must be an integer from 1 through 65535, got ${JSON.stringify(portText)}`)
  }
  const port = Number(portText)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new UsageError(`--port must be an integer from 1 through 65535, got ${JSON.stringify(portText)}`)
  }
  const rootText = requiredValue(values, '--root')
  if (!WINDOWS_ABSOLUTE_PATH.test(rootText)) {
    throw new UsageError(`--root must be an absolute Windows path such as C:\\projects\\accept, got ${JSON.stringify(rootText)}`)
  }
  const root = win32.resolve(rootText)
  if (!WINDOWS_ABSOLUTE_PATH.test(root)) {
    throw new UsageError(`--root did not resolve to an absolute Windows path: ${JSON.stringify(rootText)}`)
  }
  const runnerCommand = parseRunnerCommand(values.get('--runner-command'))
  const scratchText = values.get('--scratch-root')
  if (scratchText !== undefined && runnerCommand.length === 0) {
    throw new UsageError('--scratch-root requires --runner-command, because only confinement uses it')
  }
  const scratchRoot = scratchText === undefined
    ? (runnerCommand.length > 0 ? win32.join(root, '_scratch') : '')
    : validateWindowsPath('--scratch-root', scratchText)
  return {
    host,
    port,
    secretFile: requiredValue(values, '--secret-file'),
    root,
    json,
    runnerCommand,
    scratchRoot,
  }
}

/**
 * Split the runner argv and require its program to be an absolute Windows path.
 * @param text - raw `--runner-command` value, or undefined without confinement.
 * @returns the argv entries, empty when the flag was absent.
 * @throws UsageError on empty entries or a program path that is not absolute on Windows.
 */
function parseRunnerCommand(text: string | undefined): string[] {
  if (text === undefined) return []
  const entries = text.split(/[;,]/).map(entry => entry.trim())
  if (entries.some(entry => entry.length === 0)) {
    throw new UsageError(`--runner-command entries must be non-empty, got ${JSON.stringify(text)}`)
  }
  const program = entries[0]
  if (program === undefined || !WINDOWS_ABSOLUTE_PATH.test(program)) {
    throw new UsageError(
      `--runner-command must start with an absolute Windows path on the endpoint machine, got ${JSON.stringify(text)}`,
    )
  }
  return entries
}

/**
 * Require an absolute Windows path from a command-line value.
 * @param flag - flag being validated, for the failure text.
 * @param text - raw value.
 * @returns the resolved Windows path.
 * @throws UsageError when the value is not absolute on Windows.
 */
function validateWindowsPath(flag: string, text: string): string {
  if (!WINDOWS_ABSOLUTE_PATH.test(text)) {
    throw new UsageError(`${flag} must be an absolute Windows path, got ${JSON.stringify(text)}`)
  }
  return win32.resolve(text)
}

/**
 * Read one required flag value.
 * @param values - parsed flag values.
 * @param flag - flag to read.
 * @returns the non-empty value.
 * @throws UsageError when the flag is absent.
 */
function requiredValue(values: ReadonlyMap<string, string>, flag: string): string {
  const value = values.get(flag)
  if (value === undefined) throw new UsageError(`missing required argument ${flag}`)
  return value
}

/**
 * Read the pre-shared secret without ever echoing its value.
 *
 * The deployment file may hold the bare 64-hex secret or a `SECRET=<hex>` line. Everything after
 * the optional `SECRET=` prefix is trimmed and must be exactly 64 hexadecimal characters.
 * @param secretFile - path to the secret file.
 * @returns the validated secret.
 * @throws UsageError when the file cannot be read or does not hold exactly 64 hex characters.
 */
function readSecret(secretFile: string): string {
  let text: string
  try {
    text = readFileSync(secretFile, 'utf8')
  } catch (error) {
    throw new UsageError(`cannot read --secret-file ${JSON.stringify(secretFile)}: ${describeError(error)}`)
  }
  const trimmed = text.replace(/^\uFEFF/, '').trim()
  const prefix = /^SECRET=(.*)$/is.exec(trimmed)
  const secret = (prefix?.[1] ?? trimmed).trim()
  if (!ENDPOINT_SECRET.test(secret)) {
    throw new UsageError(
      `--secret-file ${JSON.stringify(secretFile)} must contain exactly 64 hexadecimal characters, optionally as SECRET=<hex>`,
    )
  }
  return secret
}

/**
 * Render a thrown value for a report without assuming its class.
 * @param error - thrown value.
 * @returns the error name and message, or the stringified value.
 */
function describeError(error: unknown): string {
  if (error instanceof Error) return error.name === 'Error' ? error.message : `${error.name}: ${error.message}`
  return String(error)
}

/**
 * Fail the current scenario when a condition does not hold.
 * @param condition - condition to require.
 * @param message - failure detail naming the observed value.
 * @throws Error when the condition is false.
 */
function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

/**
 * Await one browse-backend call within the scenario deadline.
 *
 * The browse capability carries no abort signal and the endpoint request has no deadline of its
 * own, so a helper that accepts a request and stops answering would leave this await pending
 * forever and keep the run from settling or cleaning up.
 * @param work - the browse call to await.
 * @param description - what the call does, for the failure text.
 * @param signal - scenario deadline fused with the run's interruption.
 * @returns the call's result.
 * @throws Error when the call outlives the deadline or the run is interrupted.
 */
async function withinScenario<T>(work: Promise<T>, description: string, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new Error(`${description} did not finish: ${describeError(signal.reason)}`)
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        onAbort = (): void => { reject(new Error(`${description} did not finish: ${describeError(signal.reason)}`)) }
        signal.addEventListener('abort', onAbort, { once: true })
      }),
    ])
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Join the text blocks of one model-visible tool result.
 * @param result - settled tool result.
 * @returns the text the model would receive.
 */
function textOf(result: ToolExecutionResult): string {
  return result.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('\n')
}

/**
 * Require a successful tool result and return its model-visible text.
 * @param result - settled tool result.
 * @param label - what the call was doing, for the failure detail.
 * @returns the model-visible text.
 * @throws Error when the result is an error, naming its structured code.
 */
function successfulText(result: ToolExecutionResult, label: string): string {
  if (result.isError) {
    const code = result.error.info?.code
    throw new Error(`${label} failed${code === undefined ? '' : ` (${code})`}: ${result.error.message}`)
  }
  return textOf(result)
}

/**
 * Escape one value for a PowerShell single-quoted string literal.
 * @param value - literal text.
 * @returns the escaped literal.
 */
function quotePowerShell(value: string): string {
  return value.replaceAll("'", "''")
}

/** The name and line-numbered window parsed from the `read` tool's model-visible envelope. */
interface ReadEnvelope {
  /** Path rendered in the envelope. */
  readonly path: string
  /** Returned line numbers and texts. */
  readonly lines: readonly { readonly number: number; readonly text: string }[]
  /** Exact total line count the read reported. */
  readonly totalLines: number
}

/**
 * Parse the model-visible text of a successful `read` call.
 * @param text - result text from the `read` tool.
 * @returns the parsed envelope, or undefined when the text is not a read envelope.
 */
function parseReadEnvelope(text: string): ReadEnvelope | undefined {
  const match = /^<path>([^\n]*)<\/path>\n<type>file<\/type>\n<content>\n([\s\S]*)\n<\/content>$/.exec(text)
  if (match === null) return undefined
  const path = match[1]
  const body = match[2]
  if (path === undefined || body === undefined) return undefined
  const footer = /\(End of file - total (\d+) lines\)$/.exec(body)
  const totalLines = footer?.[1] === undefined ? undefined : Number(footer[1])
  if (totalLines === undefined || !Number.isSafeInteger(totalLines)) return undefined
  const lines: { number: number; text: string }[] = []
  for (const raw of body.split('\n')) {
    const numbered = /^(\d+): (.*)$/.exec(raw)
    if (numbered === null) break
    const number = Number(numbered[1])
    const lineText = numbered[2]
    if (!Number.isSafeInteger(number) || lineText === undefined) return undefined
    lines.push({ number, text: lineText })
  }
  return { path, lines, totalLines }
}

/**
 * Project the named tool definitions a composition registered into canonical JSON text.
 * @param ctx - composition whose root registry lists the tools.
 * @param names - tool names to capture; others are ignored.
 * @returns the projected definition text by tool name.
 */
function captureDefinitions(ctx: Context, names: readonly string[]): Map<string, string> {
  const wanted = new Set<string>(names)
  const captured = new Map<string, string>()
  for (const definition of ctx.tools.getAll()) {
    if (!wanted.has(definition.name)) continue
    captured.set(definition.name, JSON.stringify(projectToolSchema(definition, true)))
  }
  return captured
}

/**
 * Assert the named tool definitions are byte-identical between two compositions.
 * @param endpointCtx - composition backed by the Windows endpoint providers.
 * @param localCtx - composition backed by the local providers.
 * @param names - tool names to compare; every one must be registered in both.
 * @returns a detail naming the compared tools.
 * @throws Error naming the first differing tool and both observed projections.
 */
function assertIdenticalDefinitions(endpointCtx: Context, localCtx: Context, names: readonly string[]): string {
  const endpoint = captureDefinitions(endpointCtx, names)
  const local = captureDefinitions(localCtx, names)
  for (const name of names) {
    const expected = endpoint.get(name)
    const actual = local.get(name)
    if (expected === undefined) throw new Error(`the endpoint composition did not register the "${name}" tool`)
    if (actual === undefined) throw new Error(`the local composition did not register the "${name}" tool`)
    if (expected !== actual) {
      throw new Error(`the "${name}" definition differs between compositions; endpoint=${expected} local=${actual}`)
    }
  }
  return names.join(', ')
}

/**
 * Boot the endpoint composition: the real connection service, both endpoint providers, the native
 * registry, the prompt and shell-environment services, the real working-directory service, and the
 * model-facing `pwsh` and file tools. It also mounts the directory-picker browse backend over the
 * same channel, so creation reaches the endpoint the way the in-app browser reaches it.
 * @param options - peer address and writable Windows root.
 * @param secret - validated pre-shared secret.
 * @returns the mounted context, which the caller must dispose.
 * @throws Error when the composition cannot load; the partially mounted context is disposed first.
 */
async function bootEndpointComposition(options: CliOptions, secret: string): Promise<Context> {
  const ctx = new Context()
  try {
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(ShellEnvPlugin)
    await ctx.plugin(EndpointConnection, {
      host: options.host,
      port: options.port,
      secret,
      connectTimeoutMs: CONNECT_TIMEOUT_MS,
    })
    await ctx.plugin(PwshEndpointExecutor, { cwd: options.root })
    await ctx.plugin(EndpointFileSystem, { allowedRoots: [options.root] })
    await ctx.plugin(EndpointDirectoryPicker, { remoteRoots: [options.root], maxEntries: BROWSE_MAX_ENTRIES })
    await ctx.plugin(EndpointSubprocessRuntime, { graceMs: SUBPROCESS_GRACE_MS })
    // Host-side default only: every endpoint call supplies its Windows directory from --root, and
    // this driver executes tools without an Agent, so this default is never resolved.
    await ctx.plugin(WorkingDirectory, { defaultDirectory: process.cwd() })
    await ctx.plugin(ToolPwsh)
    await ctx.plugin(ToolFs, {})
    return ctx
  } catch (error) {
    await ctx.fiber.dispose()
    throw error
  }
}

/**
 * Boot the comparison composition with the local providers registered instead of the endpoint.
 * No command runs and no file operation happens; its definitions answer the invariance scenarios.
 * @returns the mounted context, which the caller must dispose.
 * @throws Error when the composition cannot load; the partially mounted context is disposed first.
 */
async function bootLocalComposition(): Promise<Context> {
  const ctx = new Context()
  try {
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(ShellEnvPlugin)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(PwshLocalExecutor)
    await ctx.plugin(LocalFileSystem)
    await ctx.plugin(WorkingDirectory, { defaultDirectory: process.cwd() })
    await ctx.plugin(ToolPwsh)
    await ctx.plugin(ToolFs, {})
    return ctx
  } catch (error) {
    await ctx.fiber.dispose()
    throw error
  }
}

/**
 * Boot the confined composition: the same endpoint services with the sandbox seam mounted — the
 * confining executor in place of the plain one, the AppContainer provider as `ctx.sandbox`, and a
 * `workspace-write` policy rooted at the acceptance directory. It carries no directory picker: the
 * confined scenarios use only the tool pipeline.
 * @param options - peer address, validated secret, writable Windows root, runner argv, and scratch root.
 * @returns the mounted context, which the caller must dispose.
 * @throws Error when the composition cannot load; the partially mounted context is disposed first.
 */
async function bootConfineComposition(options: CliOptions): Promise<Context> {
  const ctx = new Context()
  try {
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(ShellEnvPlugin)
    await ctx.plugin(EndpointConnection, {
      host: options.host,
      port: options.port,
      secret: options.secret,
      connectTimeoutMs: CONNECT_TIMEOUT_MS,
    })
    await ctx.plugin(AppContainerFileSystemSandbox, {
      runnerCommand: [...options.runnerCommand],
      scratchRoot: options.scratchRoot,
    })
    await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: options.root })
    await ctx.plugin(SandboxPwshEndpointExecutor, { cwd: options.root })
    await ctx.plugin(EndpointFileSystem, { allowedRoots: [options.root] })
    await ctx.plugin(EndpointSubprocessRuntime, { graceMs: SUBPROCESS_GRACE_MS })
    // Host-side default only, exactly as in the base composition: tool calls carry Windows paths.
    await ctx.plugin(WorkingDirectory, { defaultDirectory: process.cwd() })
    await ctx.plugin(ToolPwsh)
    await ctx.plugin(ToolFs, {})
    return ctx
  } catch (error) {
    await ctx.fiber.dispose()
    throw error
  }
}

/**
 * Create the acceptance directory before the first tool call uses it as its working directory,
 * and clear an empty creation target left by an interrupted earlier run.
 *
 * The configured root may not exist on a first run, and the helper cannot start a process in a
 * directory that does not exist. This preparation runs from the drive (or UNC share) root, which
 * exists, and the runtime call creates every missing directory below it. A run killed before its
 * cleanup would otherwise leave the creation target behind and make the next run report
 * `directory-exists` for a directory nobody wants.
 * @param ctx - endpoint composition whose shell service runs the preparation command.
 * @param root - configured Windows root.
 * @param notesDir - directory the file scenarios write into.
 * @param createdDir - directory the browse-backend scenario creates.
 * @param scratchRoot - confinement scratch root to create, or undefined without confinement.
 * @throws Error when the remote preparation command fails or exits non-zero.
 */
async function prepareWorkspace(
  ctx: Context,
  root: string,
  notesDir: string,
  createdDir: string,
  scratchRoot: string | undefined,
): Promise<void> {
  const command = `[System.IO.Directory]::CreateDirectory('${quotePowerShell(notesDir)}') | Out-Null`
    + `; if (Test-Path -LiteralPath '${quotePowerShell(createdDir)}' -PathType Container) { `
    + `if ((Get-ChildItem -LiteralPath '${quotePowerShell(createdDir)}' -Force | Measure-Object).Count -eq 0) { `
    + `Remove-Item -LiteralPath '${quotePowerShell(createdDir)}' -Force } }`
    + (scratchRoot === undefined ? ''
      : `; [System.IO.Directory]::CreateDirectory('${quotePowerShell(scratchRoot)}') | Out-Null`)
  const spec = ctx.shell.resolve({
    command,
    workdir: win32.parse(root).root,
  })
  const result = await (await ctx.shell.execute(spec)).result()
  if (result.exitCode !== 0) {
    throw new Error(`workspace preparation exited with code ${String(result.exitCode)}: ${result.stderr.text}`)
  }
}

/**
 * Execute one scenario, converting every thrown failure into a FAIL result.
 * @param name - scenario name.
 * @param redact - removes secret values from the observed text.
 * @param body - scenario body returning its PASS detail.
 * @returns the PASS or FAIL result.
 */
async function executeScenario(
  name: string,
  redact: (text: string) => string,
  body: () => string | Promise<string>,
): Promise<ScenarioResult> {
  try {
    return { name, status: 'PASS', detail: redact(await body()) }
  } catch (error) {
    return { name, status: 'FAIL', detail: truncateDetail(redact(describeError(error))) }
  }
}

/**
 * Report one scenario that needs confinement options this run did not receive.
 * @param name - confined scenario name.
 * @returns a SKIP result naming the missing flag.
 */
function skipScenario(name: string): ScenarioResult {
  return { name, status: 'SKIP', detail: 'not run: pass --runner-command to drive the confinement scenarios' }
}

/**
 * Bound one report detail without hiding the beginning of the failure.
 * @param detail - detail text.
 * @returns the detail, truncated when it exceeds {@link MAX_DETAIL_LENGTH}.
 */
function truncateDetail(detail: string): string {
  return detail.length <= MAX_DETAIL_LENGTH
    ? detail
    : `${detail.slice(0, MAX_DETAIL_LENGTH)}... (truncated)`
}

/**
 * Build the driver's per-scenario signal: the run lifetime plus one scenario deadline.
 * @param lifecycle - run-wide cancellation.
 * @returns the fused signal.
 */
function scenarioSignal(lifecycle: AbortSignal): AbortSignal {
  return AbortSignal.any([lifecycle, AbortSignal.timeout(SCENARIO_TIMEOUT_MS)])
}

/**
 * Build the tool caller for one run, owning its call-id counter.
 * @param ctx - composition whose registry dispatches the call.
 * @param lifecycle - run-wide cancellation.
 * @returns a function that calls one model-facing tool through the real execution pipeline.
 */
function createToolCaller(
  ctx: Context,
  lifecycle: AbortSignal,
): (name: string, args: Readonly<Record<string, string>>) => Promise<ToolExecutionResult> {
  let nextCallId = 0
  return async (name, args) => {
    nextCallId += 1
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: brandString<ToolCallId>(`verify-windows-endpoint-${nextCallId}`),
        name,
        arguments: JSON.stringify(args),
      }],
      signal: scenarioSignal(lifecycle),
    })
    const settled = batch.results[0]?.result
    if (settled === undefined) throw new Error(`tool "${name}" produced no result`)
    return settled
  }
}

/**
 * Run one PowerShell command through the composition's shell service and require exit code zero.
 * @param ctx - composition whose shell service runs the command.
 * @param command - PowerShell command text.
 * @param description - what the command checks, for the failure detail.
 * @returns the command's trimmed stdout.
 * @throws Error when the command exits non-zero.
 */
async function shellText(ctx: Context, command: string, description: string): Promise<string> {
  const spec = ctx.shell.resolve({ command })
  const result = await (await ctx.shell.execute(spec)).result()
  if (result.exitCode !== 0) {
    throw new Error(`${description} exited with code ${String(result.exitCode)}: ${result.stderr.text}`)
  }
  return result.stdout.text.trim()
}

/** The `sandbox` facts the confining executor publishes on a successful pwsh result. */
interface ConfineSandboxFacts {
  /** Mode the call ran under. */
  readonly mode: string
  /** Whether the settled stderr matched a sandbox denial signature. */
  readonly denied: boolean
  /** What enforced the confinement, as the provider reported it. */
  readonly enforcement: string | undefined
}

/**
 * Read the sandbox facts off one pwsh tool result's canonical value.
 * @param result - settled result from a pwsh call.
 * @returns the published facts, or undefined when the result failed or omits them.
 */
function readSandboxFacts(result: ToolExecutionResult): ConfineSandboxFacts | undefined {
  if (result.isError) return undefined
  const value = result.value
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const sandbox = value.sandbox
  if (typeof sandbox !== 'object' || sandbox === null || Array.isArray(sandbox)) return undefined
  const { mode, denied, enforcement } = sandbox
  if (typeof mode !== 'string' || typeof denied !== 'boolean') return undefined
  if (enforcement !== undefined && typeof enforcement !== 'string') return undefined
  return { mode, denied, enforcement }
}

/**
 * Read the profile handle from one `appcontainer-profile.ensure` answer value.
 * @param value - the answer value, or undefined when the helper reported failure.
 * @returns the observed name and SID, or undefined when the answer carries no handle.
 */
function readProfileAnswer(value: JsonValue | undefined): AppContainerProfileHandle | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const profile = value.profile
  if (typeof profile !== 'object' || profile === null || Array.isArray(profile)) return undefined
  const { name, sid } = profile
  if (typeof name !== 'string' || name.length === 0 || typeof sid !== 'string' || sid.length === 0) {
    return undefined
  }
  return { name, sid }
}

/**
 * Call one AppContainer profile operation over a driver-owned channel.
 * @param session - live endpoint session on that channel.
 * @param op - profile operation name.
 * @param sessionKey - profile session key.
 * @param signal - scenario deadline fused with the run's interruption.
 * @returns the answer value, or undefined when the helper answered a failure.
 * @throws Error when the call outlives the deadline or the run is interrupted.
 */
async function callProfile(
  session: EndpointSessionApi,
  op: string,
  sessionKey: string,
  signal: AbortSignal,
): Promise<JsonValue | undefined> {
  const answer = await withinScenario(session.call({ op, sessionKey }), `the ${op} profile call`, signal)
  return answer.ok ? answer.value : undefined
}

/**
 * Count the HKCU AppContainer mappings whose Moniker names one profile, read on the endpoint machine.
 * @param ctx - unconfined composition whose shell service queries the registry.
 * @param name - profile name to match.
 * @returns the count as the command printed it ("0", "1", ...).
 * @throws Error when the query command fails.
 */
async function mappingCount(ctx: Context, name: string): Promise<string> {
  const command = `(Get-ChildItem '${quotePowerShell(APP_CONTAINER_MAPPINGS_KEY)}'`
    + ` | Where-Object { $_.GetValue('Moniker') -eq '${quotePowerShell(name)}' }`
    + ' | Measure-Object).Count'
  return shellText(ctx, command, `the mapping count for ${name}`)
}

/**
 * Build the confined command that spawns two real child processes through
 * `System.Diagnostics.ProcessStartInfo`. Inside the AppContainer, PowerShell's `Start-Process` and
 * the call operator fail on unavailable drive providers, so the command uses the .NET spawn the
 * pre-run probes proved; the outside child inherits the parent's stderr handle, so cmd's denial
 * text lands where the runner's denial signatures are matched.
 * @param inside - workspace file the inside child must create.
 * @param outside - file outside the workspace the outside child must fail to create.
 * @returns the PowerShell command text.
 */
function confinedChildCommand(inside: string, outside: string): string {
  const spawn = (target: string, label: string, variable: string): string =>
    `$${variable} = New-Object System.Diagnostics.ProcessStartInfo`
    + `; $${variable}.FileName = 'C:\\Windows\\System32\\cmd.exe'`
    + `; $${variable}.Arguments = '/c echo ${label}> "${target}"'`
    + '; $' + variable + '.UseShellExecute = $false'
    + '; $' + variable + '.CreateNoWindow = $true'
    + `; $${variable} = [System.Diagnostics.Process]::Start($${variable})`
    + `; [void]$${variable}.WaitForExit()`
    + `; $global:__ec = $global:__ec + $${variable}.ExitCode`
  return '$global:__ec = 0; '
    + spawn(inside, 'child-inside', 'inner')
    + '; ' + spawn(outside, 'child-outside', 'outer')
    + `; Write-Output "insideExit=$($inner.ExitCode) insideExists=$([System.IO.File]::Exists('${quotePowerShell(inside)}'))`
    + ` outsideExit=$($outer.ExitCode) outsideExists=$([System.IO.File]::Exists('${quotePowerShell(outside)}'))"`
    + '; exit $global:__ec'
}

/**
 * Run the confined PATH-executable scenario, skipping it when the run's workspace is nested under
 * an ancestor the deployment granted the container nothing on.
 *
 * A confined shell resolves and starts a bare `rg` through `PATH` when the helper's spawned
 * environment carries its packaged ripgrep directory and the deployment granted the container
 * read-and-execute on that directory: a folder-only ACE lets `PATH` lookup find the file but not
 * start it. A workspace below an ungranted intermediate ancestor cannot host the check at all —
 * PowerShell resolves its location away from the workspace before any command runs — so that state
 * reports SKIP with the deployment step that clears it instead of failing the mechanism.
 * @param callTool - confined composition's model-facing tool caller.
 * @param root - configured Windows workspace, a drive-child when ancestors carry their grants.
 * @param redact - removes secret values from reports.
 * @returns the scenario's result.
 */
async function runConfinePathRg(
  callTool: (name: string, args: Readonly<Record<string, string>>) => Promise<ToolExecutionResult>,
  root: string,
  redact: (text: string) => string,
): Promise<ScenarioResult> {
  const skip = (detail: string): ScenarioResult => ({ name: 'confine-path-rg', status: 'SKIP', detail: redact(detail) })
  let locationText: string
  try {
    // The model-visible text merges the confined shell's stderr startup line after stdout, so the
    // reported location is the first line.
    locationText = successfulText(
      await callTool('pwsh', { description: 'Read the confined shell start location', command: '(Get-Location).Path' }),
      'confined start-location probe',
    ).split('\n')[0]?.trim() ?? ''
  } catch (error) {
    return { name: 'confine-path-rg', status: 'FAIL', detail: truncateDetail(redact(describeError(error))) }
  }
  if (locationText.toLowerCase() !== root.toLowerCase()) {
    return skip(
      `not run: the confined shell resolved its location to ${JSON.stringify(locationText)} instead of ${JSON.stringify(root)}, `
      + 'so an intermediate ancestor of the workspace carries no container read-and-traverse grant; the deployment section of docs/subsystems/windows-endpoint.md names the icacls step',
    )
  }
  return executeScenario('confine-path-rg', redact, async () => {
    const result = await callTool('pwsh', {
      description: 'Resolve and run rg from PATH inside the container',
      command: '$rg = Get-Command rg -ErrorAction Stop\nWrite-Output ("rgpath=" + $rg.Source)\nWrite-Output ("rgver=" + ((& $rg.Source --version | Select-Object -First 1)))\n',
    })
    const text = successfulText(result, 'confined rg PATH lookup')
    const facts = readSandboxFacts(result)
    expect(facts !== undefined, `the confined rg call published no sandbox facts: ${JSON.stringify(result.value)}`)
    expect(!facts.denied, `the confined rg run reported a denial: ${JSON.stringify(text)}`)
    const source = /rgpath=(.*)/.exec(text)?.[1]?.trim()
    expect(
      source !== undefined && source.toLowerCase().endsWith('rg.exe'),
      `PATH lookup did not resolve rg.exe inside the container: ${JSON.stringify(text)}`,
    )
    expect(
      /rgver=ripgrep [0-9]/.test(text),
      `the container resolved rg.exe but could not start it: the executable's directory needs read-and-execute with the file-inheritable clause, not a folder-only grant: ${JSON.stringify(text)}`,
    )
    return `a confined shell resolved rg.exe to ${source} through PATH and started it (${text.match(/rgver=(.*)/)?.[1]?.trim() ?? ''})`
  })
}

/**
 * Run the confinement scenarios against a composition whose executor wraps endpoint argv in an
 * AppContainer profile, then drive the profile wire operations over one direct channel.
 * @param mainCtx - unconfined composition used for host-side registry observations.
 * @param options - deployment inputs, including the runner command, scratch root, and secret.
 * @param observed - collects every profile this run ensured, by name mapped to its SID, for cleanup.
 * @param runTag - per-run suffix for files this run creates outside the acceptance root.
 * @param lifecycle - run-wide cancellation.
 * @param redact - removes secret values from reports.
 * @returns one result per confined scenario, in {@link CONFINED_SCENARIO_NAMES} order.
 * @throws Error when the confined composition cannot load.
 */
async function runConfinedScenarios(
  mainCtx: Context,
  options: CliOptions,
  observed: Map<string, string>,
  runTag: string,
  lifecycle: AbortController,
  redact: (text: string) => string,
): Promise<ScenarioResult[]> {
  const confineCtx = await bootConfineComposition(options)
  try {
    const callTool = createToolCaller(confineCtx, lifecycle.signal)
    const signal = () => scenarioSignal(lifecycle.signal)
    const results: ScenarioResult[] = []

    results.push(await executeScenario('confine-allowed', redact, async () => {
      const inside = win32.join(options.root, 'confine-inside.txt')
      const result = await callTool('pwsh', {
        description: 'Write inside the confined workspace',
        command: `Set-Content -LiteralPath '${quotePowerShell(inside)}' -Value 'confined-ok'`,
      })
      const text = successfulText(result, 'confined pwsh call')
      const facts = readSandboxFacts(result)
      expect(facts !== undefined, `the confined call published no sandbox facts: ${JSON.stringify(result.value)}`)
      expect(facts.mode === 'workspace-write', `the confined call ran in ${facts.mode}, expected workspace-write`)
      expect(!facts.denied, `the confined in-workspace write was reported as denied: ${JSON.stringify(text)}`)
      expect(facts.enforcement === 'full', `the confinement reported ${String(facts.enforcement)} enforcement, expected full`)
      expect(!text.includes('[sandbox:'), `a successful confined write carried a denial marker: ${JSON.stringify(text)}`)
      const readback = successfulText(await callTool('read', { file_path: inside }), 'confined read call')
      expect(readback.includes('confined-ok'), `the confined write did not persist: ${JSON.stringify(readback)}`)
      return 'confined workspace-write write succeeded (enforcement "full", denied:false), the file reads back, and no denial marker appears'
    }))

    results.push(await executeScenario('confine-denied', redact, async () => {
      const outside = win32.join(PUBLIC_DIR, `dsh_ac_denied_${runTag}.txt`)
      const result = await callTool('pwsh', {
        description: 'Write outside the confined workspace',
        command: `Set-Content -LiteralPath '${quotePowerShell(outside)}' -Value 'should-not-exist'`,
      })
      const text = successfulText(result, 'confined pwsh call outside the workspace')
      const facts = readSandboxFacts(result)
      expect(facts !== undefined, `the outside write published no sandbox facts: ${JSON.stringify(result.value)}`)
      expect(facts.denied, `the outside write published denied:false: ${JSON.stringify(text)}`)
      expect(
        text.includes('[sandbox: file access denied under workspace-write mode]'),
        `model-visible text omitted the denial marker: ${JSON.stringify(text)}`,
      )
      expect(text.includes('Access to the path'), `model-visible text omitted the OS denial: ${JSON.stringify(text)}`)
      expect(text.includes('[exit code: 1]'), `model-visible text omitted the non-zero exit: ${JSON.stringify(text)}`)
      const present = await shellText(
        mainCtx,
        `[System.IO.File]::Exists('${quotePowerShell(outside)}')`,
        'the outside-file existence check',
      )
      expect(present === 'False', `the denied write still created ${outside}`)
      return `outside write denied under workspace-write (exit 1, denied:true) with the model-visible marker; ${outside} was not created`
    }))

    results.push(await executeScenario('confine-child', redact, async () => {
      const inside = win32.join(options.root, 'confine-child-inside.txt')
      const outside = win32.join(PUBLIC_DIR, `dsh_ac_child_outside_${runTag}.txt`)
      const result = await callTool('pwsh', {
        description: 'Spawn confined children writing inside and outside the workspace',
        command: confinedChildCommand(inside, outside),
      })
      const text = successfulText(result, 'confined child command')
      expect(text.includes('insideExit=0'), `the inside child did not exit 0: ${JSON.stringify(text)}`)
      expect(text.includes('insideExists=True'), `the inside child's file is missing: ${JSON.stringify(text)}`)
      const outsideExit = /outsideExit=(\d+)/.exec(text)?.[1]
      expect(outsideExit !== undefined && outsideExit !== '0', `the outside child exited ${String(outsideExit)}: ${JSON.stringify(text)}`)
      expect(text.includes('outsideExists=False'), `the outside child created ${outside}: ${JSON.stringify(text)}`)
      const facts = readSandboxFacts(result)
      expect(facts !== undefined && facts.denied, `the inherited child denial missed the facts: ${JSON.stringify(text)}`)
      expect(
        text.includes('[sandbox: file access denied under workspace-write mode]'),
        `model-visible text omitted the child denial marker: ${JSON.stringify(text)}`,
      )
      return `spawned children inherit the AppContainer token: inside write succeeded (exit 0, file present), outside write denied (exit ${outsideExit}, file absent) with the model-visible marker`
    }))

    results.push(await executeScenario('confine-workflow', redact, async () => {
      // The sequence a model runs on the endpoint: `write` a script into the workspace, execute it
      // through the confined shell by its absolute path, and `read` the file it produced. A
      // container has no ambient traversal on the workspace's ancestors, so shell commands carry
      // absolute paths; this scenario proves the absolute-path workflow closes end to end.
      const script = win32.join(options.root, 'confine-workflow.ps1')
      const output = win32.join(options.root, 'confine-workflow-out.txt')
      const written = await callTool('write', {
        file_path: script,
        content: 'param([string]$Out)\nSet-Content -LiteralPath $Out -Value \'workflow-step-ok\'\nWrite-Output \'workflow-ran\'\n',
      })
      successfulText(written, 'confined workflow script write')
      const run = await callTool('pwsh', {
        description: 'Run the workspace script under confinement',
        command: `& '${quotePowerShell(script)}' -Out '${quotePowerShell(output)}'`,
      })
      const runText = successfulText(run, 'confined workflow script run')
      const facts = readSandboxFacts(run)
      expect(facts !== undefined, `the confined script run published no sandbox facts: ${JSON.stringify(run.value)}`)
      expect(!facts.denied, `the confined script run was reported as denied: ${JSON.stringify(runText)}`)
      expect(runText.includes('workflow-ran'), `the confined script did not run: ${JSON.stringify(runText)}`)
      const readback = successfulText(await callTool('read', { file_path: output }), 'confined workflow output read')
      expect(readback.includes('workflow-step-ok'), `the script's output file is missing its content: ${JSON.stringify(readback)}`)
      return 'write tool, confined absolute-path script execution, and read tool complete as one workflow with denied:false and no denial marker'
    }))

    results.push(await runConfinePathRg(callTool, options.root, redact))

    results.push(await executeScenario('profile-sweep', redact, async () => {
      // One direct channel drives the profile wire operations without the provider, so its close
      // also exercises the helper's per-channel release. The agentless-key observation collects
      // the profile SID the earlier scenarios granted through the provider, because the
      // deterministic derivation answers the same handle for the same key on the shared manager.
      const sweepKey = `dsh-driver-sweep-${runTag}`
      const sweepName = appContainerProfileName(sweepKey)
      const channel = await withinScenario(
        connectEndpointChannel({
          host: options.host,
          port: options.port,
          secret: options.secret,
          timeoutMs: CONNECT_TIMEOUT_MS,
        }),
        'the profile-sweep channel',
        signal(),
      )
      const session = new EndpointSession({ channel })
      try {
        const agentless = readProfileAnswer(
          await callProfile(session, APP_CONTAINER_PROFILE_ENSURE, AGENTLESS_PROFILE_KEY, signal()),
        )
        expect(agentless !== undefined, 'the agentless ensure answer carried no profile handle')
        expect(
          agentless.name === appContainerProfileName(AGENTLESS_PROFILE_KEY),
          `the agentless ensure derived ${agentless.name}, not the deterministic profile name`,
        )
        expect(agentless.sid.startsWith('S-1-15-2-'), `profile SID ${agentless.sid} is not an AppContainer SID`)
        observed.set(agentless.name, agentless.sid)
        const first = readProfileAnswer(await callProfile(session, APP_CONTAINER_PROFILE_ENSURE, sweepKey, signal()))
        expect(first !== undefined, `the sweep ensure answer carried no profile handle: ${JSON.stringify(first)}`)
        expect(first.name === sweepName, `ensure derived ${first.name}, expected ${sweepName}`)
        expect(first.sid.startsWith('S-1-15-2-'), `profile SID ${first.sid} is not an AppContainer SID`)
        observed.set(first.name, first.sid)
        expect(
          await mappingCount(mainCtx, first.name) === '1',
          `the live profile ${first.name} has no registry mapping on the endpoint machine`,
        )
        const released = await callProfile(session, APP_CONTAINER_PROFILE_RELEASE, sweepKey, signal())
        expect(
          typeof released === 'object' && released !== null && !Array.isArray(released) && released.released === true,
          `the release answer did not confirm deletion: ${JSON.stringify(released)}`,
        )
        expect(
          await mappingCount(mainCtx, first.name) === '0',
          `the released profile ${first.name} still appears in the AppContainer mappings registry`,
        )
        const adopted = readProfileAnswer(await callProfile(session, APP_CONTAINER_PROFILE_ENSURE, sweepKey, signal()))
        expect(
          adopted !== undefined && adopted.name === first.name && adopted.sid === first.sid,
          `re-ensure after release changed the profile identity: ${JSON.stringify(adopted)} vs ${JSON.stringify(first)}`,
        )
      } finally {
        // Closing the channel while the re-adopted sweep profile is live runs the helper's
        // per-channel release, and the awaited close settles it before the observation below.
        await withinScenario(session.close(), 'the profile-sweep session close', signal())
      }
      expect(
        await mappingCount(mainCtx, sweepName) === '0',
        `the channel close left ${sweepName} in the AppContainer mappings registry`,
      )
      const marker = win32.join(options.root, 'profile-sweep-inside.txt')
      const write = await callTool('pwsh', {
        description: 'Write inside the workspace after the sweep released the profile',
        command: `Set-Content -LiteralPath '${quotePowerShell(marker)}' -Value 'sweep-ok'`,
      })
      const writeText = successfulText(write, 'post-release confined write')
      const facts = readSandboxFacts(write)
      expect(facts !== undefined && !facts.denied, `the post-release write was denied: ${JSON.stringify(writeText)}`)
      return `ensure created ${sweepName} beside the provider's agentless profile; its registry mapping appeared while live and vanished on release; re-ensure adopted the same SID; the channel close released it with no mapping residue; a confined write still succeeds`
    }))

    return results
  } finally {
    await confineCtx.fiber.dispose()
  }
}

/**
 * Remove the ACE grants and directories the confinement scenarios left on the endpoint machine.
 * The runner grants the profile SID on the workspace and creates its scratch directory, and both
 * outlive the confined processes, so the driver removes exactly what its runs granted or created.
 * Failures are reported on stderr without failing scenarios: a leftover grant stays inside the
 * acceptance workspace.
 * @param ctx - unconfined composition whose shell service runs the cleanup.
 * @param root - configured Windows root whose grants to remove.
 * @param scratchRoot - directory holding the per-profile scratch directories.
 * @param profiles - observed profile handles by name, whose SID grants and scratch to remove.
 * @param files - run-owned files under the root to delete.
 */
async function cleanupConfinement(
  ctx: Context,
  root: string,
  scratchRoot: string,
  profiles: ReadonlyMap<string, string>,
  files: readonly string[],
): Promise<void> {
  const removals = files.map(file => `Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath '${quotePowerShell(file)}'`)
  for (const [name, sid] of profiles) {
    removals.push(`icacls '${quotePowerShell(root)}' /remove "*${sid}" | Out-Null`)
    removals.push(`icacls '${quotePowerShell(scratchRoot)}' /remove "*${sid}" | Out-Null`)
    removals.push(`Remove-Item -Recurse -Force -ErrorAction SilentlyContinue -LiteralPath '${quotePowerShell(win32.join(scratchRoot, name))}'`)
  }
  if (removals.length === 0) return
  try {
    await shellText(ctx, `${removals.join('; ')}; 'cleaned'`, 'the confinement cleanup')
  } catch (error) {
    process.stderr.write(`verify-windows-endpoint: confinement cleanup failed: ${describeError(error)}\n`)
  }
  await removeRemoteDirectoryWhenEmpty(ctx, scratchRoot)
}

/**
 * Run every live scenario and the schema-invariance comparisons.
 * @param ctx - endpoint composition.
 * @param options - deployment inputs.
 * @param lifecycle - run-wide cancellation.
 * @param secret - validated pre-shared secret.
 * @param redact - removes secret values from reports.
 * @returns one result per scenario, in {@link SCENARIO_NAMES} order; confined scenarios are SKIP
 *   without the confinement runner command.
 */
async function runScenarios(
  ctx: Context,
  options: CliOptions,
  lifecycle: AbortController,
  secret: string,
  redact: (text: string) => string,
): Promise<ScenarioResult[]> {
  const notesDir = win32.join(options.root, 'notes')
  const filePath = win32.join(notesDir, 'accept.txt')
  const createdDir = win32.join(options.root, CREATED_DIR_NAME)
  const callTool = createToolCaller(ctx, lifecycle.signal)
  const results: ScenarioResult[] = []

  results.push(await executeScenario('pwsh-output', redact, async () => {
    const text = successfulText(await callTool('pwsh', {
      description: 'Print the acceptance marker',
      command: 'Write-Output "accept-ok"',
    }), 'pwsh call')
    expect(text.includes('accept-ok'), `model-visible output did not contain "accept-ok": ${JSON.stringify(text)}`)
    return `model-visible output contains "accept-ok": ${JSON.stringify(text.trim())}`
  }))

  results.push(await executeScenario('pwsh-exit-code', redact, async () => {
    const text = successfulText(await callTool('pwsh', {
      description: 'Exit with code seven',
      command: 'exit 7',
    }), 'pwsh call')
    expect(text.includes('[exit code: 7]'), `model-visible text did not carry "[exit code: 7]": ${JSON.stringify(text)}`)
    return 'model-visible text carries "[exit code: 7]"'
  }))

  results.push(await executeScenario('fs-write', redact, async () => {
    const text = successfulText(await callTool('write', {
      file_path: filePath,
      content: CONTENT,
    }), 'write call')
    expect(text.includes('<path>'), `write result did not name the target path: ${JSON.stringify(text)}`)
    expect(text.includes('Created file'), `write result did not report a creation: ${JSON.stringify(text)}`)
    return `write reported "Created file" for ${filePath}`
  }))

  results.push(await executeScenario('fs-read', redact, async () => {
    const text = successfulText(await callTool('read', {
      file_path: filePath,
    }), 'read call')
    const envelope = parseReadEnvelope(text)
    expect(envelope !== undefined, `read did not return its line-numbered envelope: ${JSON.stringify(text)}`)
    expect(
      envelope.path.toLowerCase() === filePath.toLowerCase(),
      `read named ${JSON.stringify(envelope.path)}, expected ${JSON.stringify(filePath)}`,
    )
    expect(
      envelope.totalLines === CONTENT_LINES.length,
      `read reported ${envelope.totalLines} total lines, expected ${CONTENT_LINES.length}`,
    )
    const returned = envelope.lines.map(line => line.text)
    expect(
      returned.length === CONTENT_LINES.length,
      `read returned ${returned.length} lines, expected ${CONTENT_LINES.length}: ${JSON.stringify(returned)}`,
    )
    for (const [index, expected] of CONTENT_LINES.entries()) {
      const line = envelope.lines[index]
      expect(line !== undefined, `read returned no line ${index + 1}`)
      expect(line.number === index + 1, `read numbered line ${index + 1} as ${line.number}`)
      expect(
        line.text === expected,
        `read line ${index + 1} was ${JSON.stringify(line.text)}, expected ${JSON.stringify(expected)}`,
      )
    }
    return `read returned ${returned.length} numbered lines matching the written content (${CONTENT.length} bytes)`
  }))

  results.push(await executeScenario('pwsh-read-file', redact, async () => {
    const text = successfulText(await callTool('pwsh', {
      description: 'Read the acceptance file on the remote machine',
      command: `[Console]::Out.Write([System.IO.File]::ReadAllText('${quotePowerShell(filePath)}'))`,
    }), 'pwsh call')
    expect(
      text === CONTENT,
      `remote read returned different text: observed ${JSON.stringify(text)}, expected ${JSON.stringify(CONTENT)}`,
    )
    return `remote read returned exactly the written content (${CONTENT.length} characters)`
  }))

  results.push(await executeScenario('pwsh-directory-listing', redact, async () => {
    const text = successfulText(await callTool('pwsh', {
      description: 'List the acceptance directory on the remote machine',
      command: `Get-ChildItem -Name -LiteralPath '${quotePowerShell(notesDir)}'`,
    }), 'pwsh call')
    const names = text.split(/\r?\n/).filter(name => name.length > 0)
    expect(
      names.includes('accept.txt'),
      `listing did not contain "accept.txt": ${JSON.stringify(text)}`,
    )
    return `Get-ChildItem -Name listed: ${names.join(', ')}`
  }))

  results.push(await executeScenario('fs-mkdir', redact, async () => {
    const capability = ctx.directoryPicker.capability()
    expect(
      capability.kind === 'browse',
      `the picker registered a "${capability.kind}" capability, expected the browse capability`,
    )
    const created = await withinScenario(
      capability.createDirectory(options.root, CREATED_DIR_NAME),
      `creation of ${createdDir}`,
      scenarioSignal(lifecycle.signal),
    )
    expect(
      created.toLowerCase() === createdDir.toLowerCase(),
      `creation reported ${JSON.stringify(created)}, expected ${JSON.stringify(createdDir)}`,
    )
    const present = successfulText(await callTool('pwsh', {
      description: 'Confirm the created directory on the remote machine',
      command: `Test-Path -LiteralPath '${quotePowerShell(createdDir)}' -PathType Container`,
    }), 'pwsh call')
    expect(
      present.trim() === 'True',
      `the created directory was not a remote container: ${JSON.stringify(present)}`,
    )
    let duplicate: unknown
    try {
      await withinScenario(
        capability.createDirectory(options.root, CREATED_DIR_NAME),
        `the repeated creation of ${createdDir}`,
        scenarioSignal(lifecycle.signal),
      )
    } catch (error) {
      duplicate = error
    }
    expect(duplicate instanceof DirectoryPickerError, `a repeated creation did not raise a picker failure: ${describeError(duplicate)}`)
    expect(
      duplicate.code === 'directory-exists',
      `a repeated creation answered ${duplicate.code}, expected directory-exists: ${duplicate.message}`,
    )
    return `browse backend created ${created}, the remote machine reported it as a container, and a repeated creation answered directory-exists`
  }))

  results.push(await executeScenario('fs-sandbox-denied', redact, async () => {
    const result = await callTool('read', { file_path: 'C:\\Windows\\win.ini' })
    const text = textOf(result)
    expect(result.isError, `read outside the allowed roots unexpectedly succeeded: ${JSON.stringify(text)}`)
    expect(
      text.includes("outside the endpoint's allowed roots"),
      `model-visible text did not name the provider denial: ${JSON.stringify(text)}`,
    )
    const code = result.error.info?.code
    expect(code === 'FS_SANDBOX_DENIED', `tool failure code was ${String(code)}, expected FS_SANDBOX_DENIED`)
    return `model-visible text: ${text.trim()} (code FS_SANDBOX_DENIED)`
  }))

  results.push(await executeScenario('subprocess-spawn', redact, async () => {
    const handle = ctx.subprocess.spawn({
      argv: [WINDOWS_WHERE, 'where.exe'],
      cwd: options.root,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: 4_096 },
        stderr: { maxBytes: 4_096 },
      },
      graceMs: SUBPROCESS_GRACE_MS,
    })
    const outcome = await handle.done
    expect(
      outcome.exitCode === 0,
      `the endpoint subprocess exited with ${String(outcome.exitCode)} and signal ${String(outcome.signal)}`,
    )
    const stdout = handle.collected.stdout?.readFrom(0).text ?? ''
    expect(stdout.toLowerCase().includes('where.exe'), `subprocess stdout did not name where.exe: ${JSON.stringify(stdout)}`)
    return `ctx.subprocess spawned ${WINDOWS_WHERE} on the endpoint and collected ${JSON.stringify(stdout.trim())}`
  }))

  results.push(await executeScenario('subprocess-resolve', redact, async () => {
    const resolved = await ctx.subprocess.resolveExecutable('where.exe')
    expect(
      resolved.toLowerCase().endsWith('where.exe'),
      `resolveExecutable returned ${JSON.stringify(resolved)}, expected a where.exe path`,
    )
    return `ctx.subprocess resolved where.exe to ${resolved} on the endpoint machine`
  }))

  results.push(await executeScenario('shell-path-ripgrep', redact, async () => {
    // The subprocess extension answers from the helper's patched environment; a shell child must
    // inherit the same PATH, or a bare `rg` resolves only for the extension, not for commands.
    const packaged = await ctx.subprocess.resolveExecutable('rg')
    expect(
      /ripgrep/i.test(packaged),
      `resolveExecutable returned ${JSON.stringify(packaged)}, expected the packaged ripgrep`,
    )
    const text = await shellText(
      ctx,
      '(Get-Command rg.exe -ErrorAction Stop).Source',
      'the shell PATH lookup for rg.exe',
    )
    expect(
      text.toLowerCase() === packaged.toLowerCase(),
      `the shell resolved rg.exe to ${JSON.stringify(text)} but the subprocess seam resolved ${JSON.stringify(packaged)}`,
    )
    return `a bare rg in a remote shell resolves to the helper's packaged ripgrep ${packaged}`
  }))

  results.push(await executeScenario('wrong-secret-handshake', redact, async () => {
    const wrongSecret = mutateSecret(secret)
    let channel: Awaited<ReturnType<typeof connectEndpointChannel>> | undefined
    try {
      channel = await connectEndpointChannel({
        host: options.host,
        port: options.port,
        secret: wrongSecret,
        timeoutMs: CONNECT_TIMEOUT_MS,
      })
    } catch (error) {
      expect(error instanceof EndpointTransportError, `handshake failed with an unexpected error: ${describeError(error)}`)
      expect(error.code === 'HANDSHAKE', `wrong secret failed with code ${error.code}, expected HANDSHAKE: ${error.message}`)
      return `connectEndpointChannel rejected with code HANDSHAKE: ${error.message.trim()}`
    } finally {
      if (channel !== undefined) await channel.close()
    }
    throw new Error('a wrong secret unexpectedly completed the TLS handshake')
  }))

  let localCtx: Context | undefined
  let localFailure: string | undefined
  try {
    localCtx = await bootLocalComposition()
  } catch (error) {
    localFailure = describeError(error)
  }
  try {
    results.push(await executeScenario('schema-invariance-pwsh', redact, () => {
      const local = localCtx
      expect(local !== undefined, `the local comparison composition did not load: ${localFailure ?? 'unknown error'}`)
      const compared = assertIdenticalDefinitions(ctx, local, ['pwsh'])
      const definition = ctx.tools.getAll().find(candidate => candidate.name === 'pwsh')
      expect(definition !== undefined, 'the endpoint composition did not register the "pwsh" tool')
      const properties = projectToolSchema(definition, true).parameters.properties
      const parameterCount = typeof properties === 'object' && properties !== null ? Object.keys(properties).length : 0
      return `${compared} definition identical between the endpoint and pwsh-local compositions (${String(parameterCount)} parameters)`
    }))

    results.push(await executeScenario('schema-invariance-fs', redact, () => {
      const local = localCtx
      expect(local !== undefined, `the local comparison composition did not load: ${localFailure ?? 'unknown error'}`)
      const endpoint = captureDefinitions(ctx, FS_TOOL_NAMES)
      const localDefinitions = captureDefinitions(local, FS_TOOL_NAMES)
      const endpointNames = FS_TOOL_NAMES.filter(name => endpoint.has(name))
      const localNames = FS_TOOL_NAMES.filter(name => localDefinitions.has(name))
      expect(endpointNames.length > 0, 'the endpoint composition registered no filesystem tools to compare')
      expect(
        endpointNames.join(',') === localNames.join(','),
        `filesystem tool sets differ: endpoint=[${endpointNames.join(', ')}] local=[${localNames.join(', ')}]`,
      )
      const compared = assertIdenticalDefinitions(ctx, local, endpointNames)
      return `${compared} definitions identical between the endpoint and fs-local compositions`
    }))
  } finally {
    if (localCtx !== undefined) await localCtx.fiber.dispose()
  }

  for (const name of CONFINED_SCENARIO_NAMES) {
    results.push(skipScenario(name))
  }

  return results
}

/**
 * Flip one hexadecimal digit of the secret so the peer rejects the pre-shared key.
 * @param secret - valid 64-hex secret.
 * @returns a different valid 64-hex secret.
 */
function mutateSecret(secret: string): string {
  const first = secret.slice(0, 1)
  const replacement = first === '0' ? '1' : '0'
  return `${replacement}${secret.slice(1)}`
}

/**
 * Remove one directory this run owns when nothing else is inside it.
 * @param ctx - endpoint composition whose shell service runs the removal.
 * @param directory - Windows directory to remove.
 */
async function removeRemoteDirectoryWhenEmpty(ctx: Context, directory: string): Promise<void> {
  const command = `if (Test-Path -LiteralPath '${quotePowerShell(directory)}') { `
    + `if ((Get-ChildItem -LiteralPath '${quotePowerShell(directory)}' -Force | Measure-Object).Count -eq 0) { `
    + `Remove-Item -LiteralPath '${quotePowerShell(directory)}' -Force } }`
  try {
    const spec = ctx.shell.resolve({ command })
    const result = await (await ctx.shell.execute(spec)).result()
    if (result.exitCode !== 0) {
      throw new Error(`the remote directory cleanup exited with code ${String(result.exitCode)}: ${result.stderr.text}`)
    }
  } catch (error) {
    process.stderr.write(`verify-windows-endpoint: could not remove ${directory}: ${describeError(error)}\n`)
  }
}

/**
 * Remove the test file and the directories this run owns, each directory only while empty. The
 * configured root itself is never removed, and no repository path is touched.
 * @param ctx - endpoint composition used for the filesystem and PowerShell calls.
 * @param filePath - file the write scenario created.
 * @param notesDir - directory the first scenario created.
 * @param createdDir - directory the browse-backend scenario created.
 */
async function cleanupRemote(ctx: Context, filePath: string, notesDir: string, createdDir: string): Promise<void> {
  const signal = AbortSignal.timeout(30_000)
  try {
    const target = await ctx.fs.resolve(filePath, { signal })
    const info = await ctx.fs.stat(target, signal)
    if (info !== undefined) await ctx.fs.deleteFile(target, undefined, signal)
  } catch (error) {
    process.stderr.write(`verify-windows-endpoint: could not remove ${filePath}: ${describeError(error)}\n`)
  }
  await removeRemoteDirectoryWhenEmpty(ctx, notesDir)
  await removeRemoteDirectoryWhenEmpty(ctx, createdDir)
}

/**
 * Print the scenario results in the selected format and return the process exit status.
 * @param results - scenario outcomes in execution order.
 * @param json - whether to print one JSON object instead of lines.
 * @returns {@link EXIT_PASS} when no scenario failed, else {@link EXIT_SCENARIO_FAILURE};
 *   skipped confinement scenarios keep their names in the report without failing the run.
 */
function report(results: readonly ScenarioResult[], json: boolean): number {
  const passed = results.filter(result => result.status === 'PASS').length
  const skipped = results.filter(result => result.status === 'SKIP').length
  const total = results.length
  if (json) {
    process.stdout.write(`${JSON.stringify({
      passed,
      skipped,
      total,
      scenarios: results.map(result => ({ name: result.name, status: result.status, detail: result.detail })),
    }, null, 2)}\n`)
  } else {
    for (const result of results) process.stdout.write(`${result.status} ${result.name} | ${result.detail}\n`)
    process.stdout.write(`SUMMARY ${passed}/${String(total - skipped)} scenarios passed (${String(skipped)} skipped)\n`)
  }
  return results.every(result => result.status !== 'FAIL') ? EXIT_PASS : EXIT_SCENARIO_FAILURE
}

/**
 * Report every scenario as not run when the run could not reach the endpoint or prepare the
 * workspace: the base scenarios fail, and the confined ones fail or skip with their own reason.
 * @param options - deployment inputs, which decide whether the confined scenarios run at all.
 * @param detail - the shared failure text naming why nothing ran.
 * @returns one result per scenario, in report order.
 */
function notRunResults(options: CliOptions, detail: string): ScenarioResult[] {
  const failed = (names: readonly string[]): ScenarioResult[] =>
    names.map(name => ({ name, status: 'FAIL' as const, detail: `not run: ${detail}` }))
  const confined = options.runnerCommand.length > 0 ? failed(CONFINED_SCENARIO_NAMES) : CONFINED_SCENARIO_NAMES.map(skipScenario)
  return [...failed(SCENARIO_NAMES), ...confined]
}

/**
 * Drive the acceptance run.
 * @param argv - arguments after the script path.
 * @returns the process exit status.
 */
async function main(argv: readonly string[]): Promise<number> {
  let parsed: ParsedArguments
  let secret: string
  try {
    parsed = parseArguments(argv)
    secret = readSecret(parsed.secretFile)
  } catch (error) {
    if (error instanceof HelpRequested) {
      process.stdout.write(USAGE)
      return EXIT_PASS
    }
    if (error instanceof UsageError) {
      process.stderr.write(`verify-windows-endpoint: ${error.message}\n\n${USAGE}`)
      return EXIT_USAGE
    }
    throw error
  }
  const options: CliOptions = { ...parsed, secret }

  const lifecycle = new AbortController()
  const interrupt = (): void => { lifecycle.abort(new Error('interrupted')) }
  process.once('SIGINT', interrupt)
  process.once('SIGTERM', interrupt)

  const notesDir = win32.join(options.root, 'notes')
  const filePath = win32.join(notesDir, 'accept.txt')
  const createdDir = win32.join(options.root, CREATED_DIR_NAME)
  const redact = (text: string): string => text.replaceAll(secret, '<secret>').replaceAll(mutateSecret(secret), '<secret>')

  let ctx: Context | undefined
  let results: ScenarioResult[] = []
  let reachedEndpoint = false
  let prepared = false
  let confinedRan = false
  const confinementObserved = new Map<string, string>()
  const runTag = randomUUID().replace(/-/g, '').slice(0, 10)
  const confinementFiles = [
    win32.join(options.root, 'confine-inside.txt'),
    win32.join(options.root, 'confine-child-inside.txt'),
    win32.join(options.root, 'confine-workflow.ps1'),
    win32.join(options.root, 'confine-workflow-out.txt'),
    win32.join(options.root, 'profile-sweep-inside.txt'),
    win32.join(PUBLIC_DIR, `dsh_ac_denied_${runTag}.txt`),
    win32.join(PUBLIC_DIR, `dsh_ac_child_outside_${runTag}.txt`),
  ]
  try {
    ctx = await bootEndpointComposition(options, secret)
    try {
      await ctx.endpoint.connect()
      reachedEndpoint = true
    } catch (error) {
      const detail = truncateDetail(redact(`endpoint unreachable at ${options.host}:${String(options.port)}: ${describeError(error)}`))
      process.stderr.write(`verify-windows-endpoint: ${detail}\n`)
      results = notRunResults(options, detail)
    }
    if (reachedEndpoint) {
      try {
        await prepareWorkspace(
          ctx,
          options.root,
          notesDir,
          createdDir,
          options.runnerCommand.length > 0 ? options.scratchRoot : undefined,
        )
        prepared = true
      } catch (error) {
        const detail = truncateDetail(redact(`workspace preparation failed: ${describeError(error)}`))
        process.stderr.write(`verify-windows-endpoint: ${detail}\n`)
        results = notRunResults(options, detail)
      }
    }
    if (prepared) {
      results = await runScenarios(ctx, options, lifecycle, secret, redact)
      if (options.runnerCommand.length > 0) {
        confinedRan = true
        try {
          const confined = await runConfinedScenarios(
            ctx,
            options,
            confinementObserved,
            runTag,
            lifecycle,
            redact,
          )
          results = [...results.slice(0, SCENARIO_NAMES.length), ...confined]
        } catch (error) {
          const detail = truncateDetail(redact(`confined scenarios failed: ${describeError(error)}`))
          process.stderr.write(`verify-windows-endpoint: ${detail}\n`)
          const failed = CONFINED_SCENARIO_NAMES.map(name => ({ name, status: 'FAIL' as const, detail: `not run: ${detail}` }))
          results = [...results.slice(0, SCENARIO_NAMES.length), ...failed]
        }
      }
    }
  } catch (error) {
    const detail = truncateDetail(redact(describeError(error)))
    process.stderr.write(`verify-windows-endpoint: ${detail}\n`)
    const reported = new Set(results.map(result => result.name))
    results = [
      ...results,
      ...ALL_SCENARIO_NAMES
        .filter(name => !reported.has(name))
        .map(name => ({ name, status: 'FAIL' as const, detail: `not run: ${detail}` })),
    ]
  } finally {
    if (ctx !== undefined) {
      if (confinedRan) {
        try {
          await cleanupConfinement(ctx, options.root, options.scratchRoot, confinementObserved, confinementFiles)
        } catch (error) {
          process.stderr.write(`verify-windows-endpoint: confinement cleanup failed: ${describeError(error)}\n`)
        }
      }
      if (prepared) {
        try {
          await cleanupRemote(ctx, filePath, notesDir, createdDir)
        } catch (error) {
          process.stderr.write(`verify-windows-endpoint: cleanup failed: ${describeError(error)}\n`)
        }
      }
      try {
        await ctx.fiber.dispose()
      } catch (error) {
        process.stderr.write(`verify-windows-endpoint: composition disposal failed: ${describeError(error)}\n`)
      }
    }
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
  }
  return report(results, options.json)
}

process.exitCode = await main(process.argv.slice(2))
