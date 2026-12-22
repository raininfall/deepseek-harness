import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  connectEndpointChannel,
  type EndpointChannel,
  type EndpointFrame,
  type EndpointHelperInternals,
  type EndpointJobHost,
  type JobHandle,
} from '@deepseek-ai/dsh-windows-endpoint'
import { startEndpointHelper, type RunningEndpointHelper } from '../src/index.ts'
import type { ReverseSshTunnelContext, ReverseSshTunnelOptions } from '../src/reverse-ssh.ts'

/** What the mocked ripgrep discovery reports for the next helper start. */
const packagedRipgrep = vi.hoisted(() => ({ directory: undefined as string | undefined }))

/** One reverse SSH tunnel the helper asked the module to start. */
interface ReverseSshStart {
  readonly options: ReverseSshTunnelOptions
  readonly context: ReverseSshTunnelContext
  closeCalls: number
}

const reverseSshStarts = vi.hoisted(() => [] as ReverseSshStart[])

vi.mock('../src/ripgrep.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/ripgrep.ts')>()
  return { ...actual, resolveRipgrepDirectory: () => packagedRipgrep.directory }
})

vi.mock('../src/reverse-ssh.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/reverse-ssh.ts')>()
  return {
    ...actual,
    startReverseSshTunnel: (options: ReverseSshTunnelOptions, context: ReverseSshTunnelContext) => {
      const state: ReverseSshStart = { options, context, closeCalls: 0 }
      reverseSshStarts.push(state)
      return {
        close: async (): Promise<void> => {
          state.closeCalls += 1
        },
      }
    },
  }
})

const SECRET = 'ab'.repeat(32)
const LOCAL_HOST = '127.0.0.1'

const openHelpers: RunningEndpointHelper[] = []
const openChannels: EndpointChannel[] = []

afterEach(async () => {
  packagedRipgrep.directory = undefined
  reverseSshStarts.splice(0)
  for (const channel of openChannels.splice(0)) channel.destroy()
  for (const helper of openHelpers.splice(0)) await helper.close()
})

/**
 * Build the test seams the primitives accept.
 *
 * These tests exercise the listener, the handshake, and the attached helper, so no process is
 * spawned and no Job host operation may run.
 * @returns the internals to pass to `startEndpointHelper`.
 */
function fakeInternals(): EndpointHelperInternals {
  const jobs: EndpointJobHost = {
    create: () => { throw new Error('these tests spawn no process') },
    assign: () => {},
    terminate: () => {},
    close: () => {},
  }
  return {
    spawn: () => { throw new Error('these tests spawn no process') },
    loadJobHost: () => jobs,
  }
}

/** A log sink that resolves once the listener accepted one connection. */
interface LogRecorder {
  readonly lines: string[]
  readonly log: (line: string) => void
  readonly accepted: Promise<string>
}

/**
 * Record helper log lines and expose the acceptance line as a promise.
 * @returns the sink, its recorded lines, and the acceptance promise.
 */
function recorder(): LogRecorder {
  const lines: string[] = []
  let resolveAccepted: (line: string) => void = () => {}
  const accepted = new Promise<string>((resolve) => { resolveAccepted = resolve })
  return {
    lines,
    accepted,
    log: (line) => {
      lines.push(line)
      if (line.startsWith('connection accepted from ')) resolveAccepted(line)
    },
  }
}

/**
 * Start one helper on an ephemeral port and connect to it with the same secret.
 * @param logs - log sink to pass to the helper.
 * @returns the running helper, its accepted line, and the host-side channel.
 */
async function connectHelper(logs: LogRecorder): Promise<{
  readonly helper: RunningEndpointHelper
  readonly accepted: string
  readonly channel: EndpointChannel
}> {
  const helper = await startEndpointHelper({ secret: SECRET, port: 0, log: logs.log, internals: fakeInternals() })
  openHelpers.push(helper)
  const channel = await connectEndpointChannel({ host: LOCAL_HOST, port: helper.port, secret: SECRET, timeoutMs: 2000 })
  openChannels.push(channel)
  const accepted = await logs.accepted
  return { helper, accepted, channel }
}

/**
 * Await the next frame the helper sends on one channel.
 * @param channel - connected channel.
 * @returns the next decoded frame.
 */
function nextFrame(channel: EndpointChannel): Promise<EndpointFrame> {
  return new Promise<EndpointFrame>((resolve) => {
    const off = channel.onFrame((frame) => { off(); resolve(frame) })
  })
}

describe('deployable endpoint helper', () => {
  it('announces the packaged ripgrep directory it adds to PATH', async () => {
    packagedRipgrep.directory = '/opt/rg/bin'
    const logs = recorder()
    await connectHelper(logs)
    expect(logs.lines[0]).toBe('ripgrep: /opt/rg/bin')
  })

  it('starts a configured reverse SSH tunnel and closes it with the helper', async () => {
    const reverseSsh: ReverseSshTunnelOptions = {
      program: 'ssh',
      host: 'mac.local',
      port: 2222,
      user: 'rain',
      identityFile: 'C:\\keys\\id_ed25519',
      remoteBind: '127.0.0.1',
      remotePort: 3082,
      retryDelayMs: 1000,
    }
    const helper = await startEndpointHelper({
      secret: SECRET,
      port: 0,
      bind: '127.0.0.1',
      reverseSsh,
      internals: fakeInternals(),
    })
    openHelpers.push(helper)

    expect(reverseSshStarts).toHaveLength(1)
    expect(reverseSshStarts[0]?.options).toEqual(reverseSsh)
    expect(reverseSshStarts[0]?.context).toMatchObject({ localHost: '127.0.0.1', localPort: helper.port })

    await helper.close()
    expect(reverseSshStarts[0]?.closeCalls).toBe(1)
  })

  it('points a wildcard listener tunnel at loopback', async () => {
    const helper = await startEndpointHelper({
      secret: SECRET,
      port: 0,
      bind: '0.0.0.0',
      reverseSsh: {
        program: 'ssh',
        host: 'mac.local',
        remoteBind: '127.0.0.1',
        remotePort: 3082,
        retryDelayMs: 1000,
      },
      internals: fakeInternals(),
    })
    openHelpers.push(helper)

    expect(reverseSshStarts[0]?.context.localHost).toBe('127.0.0.1')
    await helper.close()
  })

  it('spawns channel processes with the packaged ripgrep directory on PATH', async () => {
    // The same patched environment the subprocess extension consults is the base every spawn
    // inherits, so a bare `rg` resolves in a remote shell without naming ripgrepPath.
    packagedRipgrep.directory = '/opt/rg/bin'
    const spawnedEnvironments: Array<NodeJS.ProcessEnv | undefined> = []
    const jobs: EndpointJobHost = {
      create: () => BigInt(1) as JobHandle,
      assign: () => {},
      terminate: () => {},
      close: () => {},
    }
    const spawn = (_program: string, _args: readonly string[], options: SpawnOptions): ChildProcess => {
      spawnedEnvironments.push(options.env)
      const child = Object.assign(new EventEmitter(), {
        pid: 4242 as number | undefined,
        stdout: new PassThrough() as PassThrough | null,
        stderr: new PassThrough() as PassThrough | null,
        stdin: new PassThrough() as PassThrough | null,
        kill: (): boolean => true,
      }) as ChildProcess
      setImmediate(() => { child.emit('spawn') })
      return child
    }
    const helper = await startEndpointHelper({
      secret: SECRET,
      port: 0,
      log: () => {},
      internals: { spawn, loadJobHost: () => jobs },
    })
    openHelpers.push(helper)
    const channel = await connectEndpointChannel({ host: LOCAL_HOST, port: helper.port, secret: SECRET, timeoutMs: 2000 })
    openChannels.push(channel)
    const answer = nextFrame(channel)
    await channel.send({ type: 'request', payload: { id: 1, op: 'spawn', commandLine: 'pwsh -Command "rg --version"' } })
    expect((await answer).type).toBe('response')
    expect(spawnedEnvironments).toEqual([expect.objectContaining({ PATH: expect.stringContaining('/opt/rg/bin') })])
    expect(spawnedEnvironments[0]?.PATH?.startsWith('/opt/rg/bin')).toBe(true)
  })

  it('accepts a channel presenting the configured secret and reports its peer', async () => {
    const logs = recorder()
    const { helper, accepted } = await connectHelper(logs)

    expect(helper.port).toBeGreaterThan(0)
    expect(accepted).toBe(`connection accepted from ${LOCAL_HOST}`)
  })

  it('starts without a logger and with an explicit bind and filesystem directory', async () => {
    // The default logger and the explicit address/working-directory options have no other observer.
    const helper = await startEndpointHelper({
      secret: SECRET,
      port: 0,
      bind: LOCAL_HOST,
      cwd: process.cwd(),
      internals: fakeInternals(),
    })
    openHelpers.push(helper)
    const channel = await connectEndpointChannel({ host: LOCAL_HOST, port: helper.port, secret: SECRET, timeoutMs: 2000 })
    openChannels.push(channel)

    const response = nextFrame(channel)
    await channel.send({ type: 'request', payload: { id: 1, op: 'kill', handle: 1 } })
    await response

    await helper.close()
  })

  it('answers a request for an unknown handle with a response error', async () => {
    const logs = recorder()
    const { channel } = await connectHelper(logs)

    const response = nextFrame(channel)
    await channel.send({ type: 'request', payload: { id: 7, op: 'kill', handle: 99 } })
    const frame = await response

    expect(frame.type).toBe('response')
    if (frame.type !== 'response') throw new Error(`expected a response frame, received ${frame.type}`)
    const payload = frame.payload
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      throw new Error('expected a JSON object response body')
    }
    expect(payload['id']).toBe(7)
    expect(payload['ok']).toBe(false)
    expect(typeof payload['message']).toBe('string')
  })

  it('rejects a malformed secret before it binds', async () => {
    await expect(startEndpointHelper({ secret: 'not-a-hex-secret', port: 0 })).rejects.toThrow(/64 hexadecimal/)
  })

  it('reports a bind failure with the interface and port it tried', async () => {
    const logs = recorder()
    const { helper } = await connectHelper(logs)

    await expect(startEndpointHelper({ secret: SECRET, port: helper.port, log: logs.log }))
      .rejects.toThrow(new RegExp(`could not bind ${LOCAL_HOST}:${String(helper.port)}`))
  })

  it('closes the accepted channel and tolerates a repeated close', async () => {
    const logs = recorder()
    const { helper, channel } = await connectHelper(logs)
    const closed = channel.closed

    await helper.close()
    await expect(closed).resolves.toEqual({ kind: 'closed' })
    await expect(helper.close()).resolves.toBeUndefined()
    await expect(channel.close()).resolves.toBeUndefined()

    expect(logs.lines).toContain('connection closed (closed)')
  })
})
