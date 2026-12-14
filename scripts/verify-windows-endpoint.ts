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
 *     --root 'C:\projects\_tmp_endpoint_accept' [--json]
 *
 * Exit codes: 0 all scenarios passed, 1 a scenario failed or the endpoint was unreachable, 2 a
 * usage problem before any connection. The secret value is never printed.
 * @module
 */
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
import {
  connectEndpointChannel,
  EndpointTransportError,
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

/** Scenario names in execution order. */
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

/** Filesystem tools whose definitions the schema-invariance scenario compares. */
const FS_TOOL_NAMES = ['read', 'read_image', 'write', 'edit', 'apply_patch'] as const

/** Built-in Windows executable the subprocess scenarios start and resolve. */
const WINDOWS_WHERE = 'C:\\Windows\\System32\\where.exe'

/** Terminate-escalation grace the subprocess scenarios grant the endpoint. */
const SUBPROCESS_GRACE_MS = 5_000

/** Parsed command line. */
interface CliOptions {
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
}

/** One scenario outcome, ready for either output format. */
interface ScenarioResult {
  /** Scenario name. */
  readonly name: string
  /** Whether the scenario's assertions held. */
  readonly status: 'PASS' | 'FAIL'
  /** What was observed, or the exact failure text. */
  readonly detail: string
}

/** The command line asked for help. */
class HelpRequested extends Error {}

/** The command line is not usable; the driver reports usage and exits 2. */
class UsageError extends Error {}

const USAGE = `Usage: pnpm exec tsx scripts/verify-windows-endpoint.ts --host <host> --port <port> --secret-file <path> --root <windows-path> [--json]

Runs the live Windows endpoint acceptance scenarios through the model-facing pwsh and file tools, the directory-picker browse backend, and the subprocess seam.

Arguments:
  --host <host>         Host or address the Windows helper listens on (required)
  --port <port>         TCP port the Windows helper listens on, 1 through 65535 (required)
  --secret-file <path>  File holding the 64-hex pre-shared secret, bare or as SECRET=<hex> (required)
  --root <windows-path> Absolute writable Windows directory for this run (required)
  --json                Print one JSON object instead of PASS/FAIL lines
  --help, -h            Print this text without connecting

Exit codes: 0 all scenarios passed, 1 a scenario failed, 2 a usage problem.
`

/**
 * Parse and validate the command line. No filesystem read and no connection happens here.
 * @param argv - arguments after the script path.
 * @returns the validated options.
 * @throws HelpRequested when help was requested.
 * @throws UsageError when an argument is unknown, missing, or out of range.
 */
function parseArguments(argv: readonly string[]): CliOptions {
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
    if (flag !== '--host' && flag !== '--port' && flag !== '--secret-file' && flag !== '--root') {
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
  return { host, port, secretFile: requiredValue(values, '--secret-file'), root, json }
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
 * @throws Error when the remote preparation command fails or exits non-zero.
 */
async function prepareWorkspace(ctx: Context, root: string, notesDir: string, createdDir: string): Promise<void> {
  const command = `[System.IO.Directory]::CreateDirectory('${quotePowerShell(notesDir)}') | Out-Null`
    + `; if (Test-Path -LiteralPath '${quotePowerShell(createdDir)}' -PathType Container) { `
    + `if ((Get-ChildItem -LiteralPath '${quotePowerShell(createdDir)}' -Force | Measure-Object).Count -eq 0) { `
    + `Remove-Item -LiteralPath '${quotePowerShell(createdDir)}' -Force } }`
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
 * Run every live scenario and the schema-invariance comparisons.
 * @param ctx - endpoint composition.
 * @param options - deployment inputs.
 * @param lifecycle - run-wide cancellation.
 * @param secret - validated pre-shared secret.
 * @param redact - removes secret values from reports.
 * @returns one result per scenario, in {@link SCENARIO_NAMES} order.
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
 * @returns {@link EXIT_PASS} when every scenario passed, else {@link EXIT_SCENARIO_FAILURE}.
 */
function report(results: readonly ScenarioResult[], json: boolean): number {
  const passed = results.filter(result => result.status === 'PASS').length
  const total = results.length
  if (json) {
    process.stdout.write(`${JSON.stringify({
      passed,
      total,
      scenarios: results.map(result => ({ name: result.name, status: result.status, detail: result.detail })),
    }, null, 2)}\n`)
  } else {
    for (const result of results) process.stdout.write(`${result.status} ${result.name} | ${result.detail}\n`)
    process.stdout.write(`SUMMARY ${passed}/${total} scenarios passed\n`)
  }
  return passed === total ? EXIT_PASS : EXIT_SCENARIO_FAILURE
}

/**
 * Drive the acceptance run.
 * @param argv - arguments after the script path.
 * @returns the process exit status.
 */
async function main(argv: readonly string[]): Promise<number> {
  let options: CliOptions
  let secret: string
  try {
    options = parseArguments(argv)
    secret = readSecret(options.secretFile)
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
  try {
    ctx = await bootEndpointComposition(options, secret)
    try {
      await ctx.endpoint.connect()
      reachedEndpoint = true
    } catch (error) {
      const detail = truncateDetail(redact(`endpoint unreachable at ${options.host}:${String(options.port)}: ${describeError(error)}`))
      process.stderr.write(`verify-windows-endpoint: ${detail}\n`)
      results = SCENARIO_NAMES.map(name => ({ name, status: 'FAIL', detail: `not run: ${detail}` }))
    }
    if (reachedEndpoint) {
      try {
        await prepareWorkspace(ctx, options.root, notesDir, createdDir)
        prepared = true
      } catch (error) {
        const detail = truncateDetail(redact(`workspace preparation failed: ${describeError(error)}`))
        process.stderr.write(`verify-windows-endpoint: ${detail}\n`)
        results = SCENARIO_NAMES.map(name => ({ name, status: 'FAIL', detail: `not run: ${detail}` }))
      }
    }
    if (prepared) results = await runScenarios(ctx, options, lifecycle, secret, redact)
  } catch (error) {
    const detail = truncateDetail(redact(describeError(error)))
    process.stderr.write(`verify-windows-endpoint: ${detail}\n`)
    const reported = new Set(results.map(result => result.name))
    results = [
      ...results,
      ...SCENARIO_NAMES
        .filter(name => !reported.has(name))
        .map(name => ({ name, status: 'FAIL' as const, detail: `not run: ${detail}` })),
    ]
  } finally {
    if (ctx !== undefined) {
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
