import { Context, Service } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SandboxPreparationError, type SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EndpointClose } from '../src/transport.ts'
import {
  AppContainerFileSystemSandbox,
  APP_CONTAINER_DENIAL_SIGNATURES,
  type Config,
} from '../src/appcontainer-sandbox.ts'
import type {
  EndpointCallAnswer,
  EndpointCallRequest,
  EndpointSessionApi,
  KillAnswer,
  SpawnAnswer,
  StreamAnswer,
} from '../src/session.ts'

/** Every live test context disposed after its spec. */
const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

/** Minimal endpoint session whose extension call is scripted. */
class FakeSession implements EndpointSessionApi {
  readonly closed: Promise<EndpointClose> = new Promise(() => {})
  isOpen = true
  readonly calls: EndpointCallRequest[] = []
  readonly callMock = vi.fn<EndpointSessionApi['call']>(
    async () => ({ ok: true, value: { profile: { name: 'dsh-ac-abcd', sid: 'S-1-15-2-7' } } }),
  )

  /**
   * @param request - extension request the provider sent.
   * @param signal - cancellation signal the provider passed.
   * @returns the scripted answer.
   */
  call(request: EndpointCallRequest, signal?: AbortSignal): Promise<EndpointCallAnswer> {
    this.calls.push(request)
    return this.callMock(request, signal)
  }

  register(): () => void {
    return () => {}
  }

  async spawn(): Promise<SpawnAnswer> {
    throw new Error('not used')
  }

  async read(): Promise<StreamAnswer> {
    throw new Error('not used')
  }

  async kill(): Promise<KillAnswer> {
    throw new Error('not used')
  }

  dispose(): void {}
}

/** Connection service registered as `ctx.endpoint` around a scripted connect. */
function connectionPlugin(connect: () => Promise<EndpointSessionApi>): new (ctx: Context) => Service {
  return class FakeEndpointConnection extends Service {
    constructor(ctx: Context) {
      super(ctx, 'endpoint')
    }

    connect(): Promise<EndpointSessionApi> {
      return connect()
    }
  }
}

/** One loaded provider over a scripted endpoint session. */
async function harness(options: {
  readonly connect?: () => Promise<EndpointSessionApi>
  readonly config?: Partial<Config>
} = {}): Promise<{ readonly ctx: Context; readonly session: FakeSession }> {
  const session = new FakeSession()
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(connectionPlugin(options.connect ?? (async () => session)))
  await ctx.plugin(AppContainerFileSystemSandbox, {
    runnerCommand: ['C:\\Program Files\\nodejs\\node.exe', 'C:\\dsh-endpoint\\lib\\bin.js'],
    scratchRoot: 'C:\\scratch',
    ...options.config,
  })
  return { ctx, session }
}

const policy: SandboxPolicy = {
  mode: 'workspace-write',
  workspaceRoot: 'C:\\work',
  sessionId: brandString<SessionId>('session-1'),
}

describe('AppContainerFileSystemSandbox provider', () => {
  it('ensures the session profile and returns the helper-runner argv', async () => {
    const { ctx, session } = await harness()
    const argv = ['pwsh', '-Command', 'Write-Output ok']
    const result = await ctx.sandbox.confine(argv, policy)
    expect(session.calls).toEqual([{ op: 'appcontainer-profile.ensure', sessionKey: 'session-1' }])
    expect(result).toEqual({
      argv: [
        'C:\\Program Files\\nodejs\\node.exe',
        'C:\\dsh-endpoint\\lib\\bin.js',
        '--appcontainer-runner',
        '--profile-name', 'dsh-ac-abcd',
        '--profile-sid', 'S-1-15-2-7',
        '--workspace', 'C:\\work',
        '--mode', 'workspace-write',
        '--scratch', 'C:\\scratch\\dsh-ac-abcd',
        '--',
        ...argv,
      ],
      enforcement: 'full',
      denialSignatures: APP_CONTAINER_DENIAL_SIGNATURES,
      runnerFailureRules: [{
        allowedExitCodes: [127],
        fatalSignatures: ['dsh-appcontainer-run: '],
      }],
    })
  })

  it('uses the agentless profile key when no session identity is carried', async () => {
    const { ctx, session } = await harness()
    await ctx.sandbox.confine(['true'], { mode: 'read-only', workspaceRoot: 'C:\\work' })
    expect(session.calls).toEqual([{ op: 'appcontainer-profile.ensure', sessionKey: 'agentless' }])
  })

  it('sends the read-only mode verbatim', async () => {
    const { ctx } = await harness()
    const result = await ctx.sandbox.confine(['true'], { mode: 'read-only', workspaceRoot: 'C:\\work' })
    expect(result.argv).toContain('--mode')
    expect(result.argv[result.argv.indexOf('--mode') + 1]).toBe('read-only')
  })

  it('rejects a non-Windows workspace root without connecting', async () => {
    const connect = vi.fn(async () => new FakeSession())
    const { ctx } = await harness({ connect })
    await expect(ctx.sandbox.confine(['true'], { mode: 'read-only', workspaceRoot: '/work' }))
      .rejects.toBeInstanceOf(SandboxPreparationError)
    expect(connect).not.toHaveBeenCalled()
  })

  it('reports an unavailable endpoint connection as SandboxUnavailableError', async () => {
    const { ctx } = await harness({ connect: async () => { throw new Error('no route') } })
    await expect(ctx.sandbox.confine(['true'], policy)).rejects.toMatchObject({
      name: 'SandboxUnavailableError',
      code: 'SANDBOX_UNAVAILABLE',
    })
  })

  it('preserves a non-Error profile failure in the preparation detail', async () => {
    const { ctx, session } = await harness()
    session.callMock.mockRejectedValueOnce('string failure')
    const failure = await ctx.sandbox.confine(['true'], policy).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(SandboxPreparationError)
    if (failure instanceof Error) expect(failure.message).toContain('string failure')
  })

  it('reports a refused profile request as SandboxPreparationError', async () => {
    const { ctx, session } = await harness()
    session.callMock.mockResolvedValueOnce({ ok: false, code: 'PROFILE_CREATE', message: 'profile denied' })
    const failure = await ctx.sandbox.confine(['true'], policy).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(SandboxPreparationError)
    if (failure instanceof SandboxPreparationError) {
      expect(failure.code).toBe('SANDBOX_PREPARATION_FAILED')
      expect(failure.message).toContain('profile denied')
    }
  })

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['an array', []],
    ['a missing profile object', {}],
    ['a non-object profile', { profile: 7 }],
    ['a missing name', { profile: { sid: 'S-1-15-2-7' } }],
    ['an empty name', { profile: { name: '', sid: 'S-1-15-2-7' } }],
    ['a missing SID', { profile: { name: 'dsh-ac-abcd' } }],
    ['an empty SID', { profile: { name: 'dsh-ac-abcd', sid: '' } }],
  ])('rejects a malformed profile response: %s', async (_label, value) => {
    const { ctx, session } = await harness()
    session.callMock.mockResolvedValueOnce({ ok: true, value })
    await expect(ctx.sandbox.confine(['true'], policy)).rejects.toBeInstanceOf(SandboxPreparationError)
  })

  it('reports a thrown profile request as a preparation failure', async () => {
    const { ctx, session } = await harness()
    session.callMock.mockRejectedValueOnce(new Error('transport died'))
    const failure = await ctx.sandbox.confine(['true'], policy).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(SandboxPreparationError)
    expect((failure as SandboxPreparationError).cause).toBeInstanceOf(Error)
  })

  it('does not start work for an already cancelled request', async () => {
    const { ctx, session } = await harness()
    const reason = new Error('cancelled before ensure')
    await expect(ctx.sandbox.confine(['true'], policy, AbortSignal.abort(reason))).rejects.toBe(reason)
    expect(session.calls).toEqual([])
  })

  it('preserves cancellation while the profile request is pending', async () => {
    const { ctx, session } = await harness()
    const controller = new AbortController()
    const reason = new Error('cancelled during ensure')
    session.callMock.mockImplementationOnce((_request, signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => { reject(new Error('the fake call cancelled')) }, { once: true })
    }))
    const pending = ctx.sandbox.confine(['true'], policy, controller.signal)
    const rejected = expect(pending).rejects.toBe(reason)
    await vi.waitFor(() => { expect(session.callMock).toHaveBeenCalled() })
    controller.abort(reason)
    await rejected
  })

  it('rejects an empty runner command entry', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(connectionPlugin(async () => new FakeSession()))
    await expect(ctx.plugin(AppContainerFileSystemSandbox, {
      runnerCommand: ['node', ''],
      scratchRoot: 'C:\\scratch',
    })).rejects.toThrow(/runnerCommand entries must be non-empty/u)
  })

  it('rejects a non-Windows scratch root', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(connectionPlugin(async () => new FakeSession()))
    await expect(ctx.plugin(AppContainerFileSystemSandbox, {
      runnerCommand: ['node'],
      scratchRoot: '/scratch',
    })).rejects.toThrow(/scratchRoot must be an absolute Windows path/u)
  })

  it('exports the default provider class', () => {
    expect(typeof AppContainerFileSystemSandbox).toBe('function')
    expect(APP_CONTAINER_DENIAL_SIGNATURES).toContain('access is denied')
  })
})
