/**
 * Host-side `ctx.sandbox` provider for commands executed through a Windows endpoint.
 *
 * The provider prepares one AppContainer profile per calling session over the endpoint channel and
 * returns argv that launches the endpoint helper's AppContainer runner on the Windows machine. The
 * runner grants the profile SID the policy's directory access and starts the wrapped command with
 * PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES. The workspace root, scratch root, and runner command
 * are deployment-owned Windows values; this host never inspects or creates them.
 * @module @deepseek-ai/dsh-windows-endpoint/appcontainer-sandbox
 */
import { win32 } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  SandboxPreparationError,
  SandboxProvider,
  SandboxUnavailableError,
  type ConfinedArgv,
  type SandboxPolicy,
} from '@deepseek-ai/dsh-sandbox'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  APP_CONTAINER_PROFILE_ENSURE,
  type AppContainerProfileHandle,
} from './appcontainer-profile.ts'
import {
  APP_CONTAINER_RUNNER_FAILURE_EXIT,
  APP_CONTAINER_RUNNER_FLAG,
  APP_CONTAINER_RUNNER_SIGNATURE,
} from './appcontainer-runner.ts'
import type { EndpointSessionApi } from './session.ts'

/** Endpoint connection surface the provider consumes; `dsh-endpoint` provides it as `ctx.endpoint`. */
interface EndpointConnection {
  connect(): Promise<EndpointSessionApi>
}

/** Denial signatures the AppContainer runners' commands produce on blocked file effects. */
export const APP_CONTAINER_DENIAL_SIGNATURES: readonly string[] = [
  'access is denied',
  'access to the path',
  'permission denied',
  'operation not permitted',
]

/** Windows absolute path forms: a drive-qualified path or a UNC share. */
const WINDOWS_ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/])/u

/** Profile key used when a policy carries no calling-session identity. */
const AGENTLESS_PROFILE_KEY = 'agentless'

/** Deployment-owned values for the remote AppContainer provider. */
export interface Config {
  /**
   * Argv prefix on the Windows machine that starts the endpoint helper in runner mode, for example
   * `['C:\\Program Files\\nodejs\\node.exe', 'C:\\dsh-endpoint\\lib\\bin.js']`. The provider appends
   * {@link APP_CONTAINER_RUNNER_FLAG} and the per-call runner arguments.
   */
  runnerCommand: string[]
  /** Existing Windows directory under which each profile receives its granted scratch directory. */
  scratchRoot: string
}

/**
 * Read the profile from one `appcontainer-profile.ensure` answer.
 * @param value - extension response value at the wire boundary.
 * @returns the validated profile name and SID.
 * @throws when the response does not carry both strings.
 */
function readProfile(value: JsonValue | undefined): AppContainerProfileHandle {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('the AppContainer profile response is not an object')
  }
  const profile = value.profile
  if (typeof profile !== 'object' || profile === null || Array.isArray(profile)) {
    throw new Error('the AppContainer profile response has no profile object')
  }
  const { name, sid } = profile
  if (typeof name !== 'string' || name.length === 0 || typeof sid !== 'string' || sid.length === 0) {
    throw new Error('the AppContainer profile response has no name and SID')
  }
  return { name, sid }
}

/**
 * Render one thrown value for a coded failure message.
 * @param error - thrown value.
 * @returns the error message or stringified value.
 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * AppContainer `ctx.sandbox` provider for sessions executing through a Windows endpoint.
 *
 * Mount it only in a composition that also mounts `dsh-endpoint` and the endpoint execution
 * providers. `confine` ensures the calling session's profile on the Windows machine, then returns
 * the helper-runner argv and the runner's failure dialect. A profile is released by the helper when
 * the channel that prepared it closes.
 */
export class AppContainerFileSystemSandbox extends SandboxProvider {
  static inject = ['endpoint']

  static Config: z<Config> = z.object({
    runnerCommand: z.array(z.string()).min(1).required(),
    scratchRoot: z.string().required(),
  })

  private readonly runnerCommand: string[]
  private readonly scratchRoot: string

  /**
   * @param ctx - context that provides `endpoint`.
   * @param config - validated deployment values.
   * @throws when a runner command entry is empty or the scratch root is not an absolute Windows path.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx)
    if (config.runnerCommand.some(entry => entry.length === 0)) {
      throw new Error('windows-endpoint sandbox: runnerCommand entries must be non-empty strings')
    }
    if (!WINDOWS_ABSOLUTE_PATH.test(config.scratchRoot)) {
      throw new Error(`windows-endpoint sandbox: scratchRoot must be an absolute Windows path, got ${JSON.stringify(config.scratchRoot)}`)
    }
    this.runnerCommand = [...config.runnerCommand]
    this.scratchRoot = config.scratchRoot
  }

  /**
   * Wrap one command so the endpoint helper runs it in the session's AppContainer profile.
   * @param argv - program and arguments as the host would spawn them.
   * @param policy - resolved confined policy whose workspace root is a Windows path.
   * @param signal - cancels the profile ensure request.
   * @returns the helper-runner argv and the AppContainer runner's classification facts.
   * @throws SandboxUnavailableError when the endpoint connection is unavailable.
   * @throws SandboxPreparationError when the policy root is invalid or the profile cannot be prepared.
   */
  async confine(argv: readonly string[], policy: SandboxPolicy, signal?: AbortSignal): Promise<ConfinedArgv> {
    signal?.throwIfAborted()
    if (!WINDOWS_ABSOLUTE_PATH.test(policy.workspaceRoot)) {
      throw new SandboxPreparationError(
        `windows-endpoint sandbox: workspace root must be an absolute Windows path, got ${JSON.stringify(policy.workspaceRoot)}`,
        'SANDBOX_PREPARATION_FAILED',
      )
    }
    const sessionKey = policy.sessionId === undefined ? AGENTLESS_PROFILE_KEY : String(policy.sessionId)
    let session: EndpointSessionApi
    try {
      const endpoint = this.ctx.get('endpoint') as EndpointConnection
      session = await endpoint.connect()
    } catch (error) {
      signal?.throwIfAborted()
      throw new SandboxUnavailableError(policy.mode, describeError(error))
    }
    let profile: AppContainerProfileHandle
    try {
      const answer = await session.call({ op: APP_CONTAINER_PROFILE_ENSURE, sessionKey }, signal)
      signal?.throwIfAborted()
      if (!answer.ok) throw new Error(answer.message)
      profile = readProfile(answer.value)
    } catch (error) {
      signal?.throwIfAborted()
      throw new SandboxPreparationError(
        `windows-endpoint sandbox: the AppContainer profile for session ${sessionKey} could not be prepared: ${describeError(error)}`,
        'SANDBOX_PREPARATION_FAILED',
        { cause: error },
      )
    }
    const scratch = win32.join(this.scratchRoot, profile.name)
    return {
      argv: [
        ...this.runnerCommand,
        APP_CONTAINER_RUNNER_FLAG,
        '--profile-name', profile.name,
        '--profile-sid', profile.sid,
        '--workspace', policy.workspaceRoot,
        '--mode', policy.mode,
        '--scratch', scratch,
        '--',
        ...argv,
      ],
      enforcement: 'full',
      denialSignatures: APP_CONTAINER_DENIAL_SIGNATURES,
      runnerFailureRules: [{
        allowedExitCodes: [APP_CONTAINER_RUNNER_FAILURE_EXIT],
        fatalSignatures: [`${APP_CONTAINER_RUNNER_SIGNATURE}: `],
      }],
    }
  }
}

export default AppContainerFileSystemSandbox
