import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  reverseSshArguments,
  startReverseSshTunnel,
  type ReverseSshSpawn,
  type ReverseSshTunnelOptions,
} from '../src/reverse-ssh.ts'

afterEach(() => {
  vi.useRealTimers()
})

const BASE: ReverseSshTunnelOptions = {
  program: 'ssh',
  host: 'mac.local',
  remoteBind: '127.0.0.1',
  remotePort: 3082,
  retryDelayMs: 1000,
}

/**
 * Build one child-process stand-in whose exit and failure events the test emits directly.
 * @param stderr - stream the tunnel's diagnostic listener observes, or null when the stand-in has none.
 * @returns the child and its kill spy.
 */
function fakeChild(stderr: PassThrough | null): {
  readonly child: ChildProcess
  readonly kill: ReturnType<typeof vi.fn>
} {
  const kill = vi.fn(() => true)
  const stdio: ChildProcess['stdio'] = [null, null, stderr, null, null]
  const child = Object.assign(new EventEmitter(), {
    pid: 4242,
    stdin: null,
    stdout: null,
    stderr,
    stdio,
    killed: false,
    connected: false,
    exitCode: null,
    signalCode: null,
    spawnargs: [],
    spawnfile: '',
    kill,
    send: vi.fn(() => false),
    disconnect: vi.fn(),
    unref: vi.fn(),
    ref: vi.fn(),
    [Symbol.dispose]: vi.fn(),
  }) as ChildProcess
  return { child, kill }
}

/**
 * Start one tunnel with a logger that records every line.
 * @param options - tunnel settings.
 * @param spawn - child-process factory.
 * @returns the tunnel, the recorded lines, and the spawn spy.
 */
function start(options: ReverseSshTunnelOptions, spawn: ReverseSshSpawn): {
  readonly tunnel: ReturnType<typeof startReverseSshTunnel>
  readonly lines: string[]
} {
  const lines: string[] = []
  const tunnel = startReverseSshTunnel(
    options,
    { localHost: '127.0.0.1', localPort: 4000, log: (line) => { lines.push(line) } },
    spawn,
  )
  return { tunnel, lines }
}

describe('reverse SSH tunnel', () => {
  it('builds the OpenSSH arguments with the configured forward and options', () => {
    expect(reverseSshArguments(BASE, '127.0.0.1', 4000)).toEqual([
      '-N', '-T',
      '-o', 'BatchMode=yes',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'StrictHostKeyChecking=yes',
      '-R', '127.0.0.1:3082:127.0.0.1:4000',
      'mac.local',
    ])
    expect(reverseSshArguments({
      ...BASE,
      port: 2222,
      user: 'rain',
      identityFile: 'C:\\keys\\id_ed25519',
      remoteBind: '::1',
    }, '::', 4000)).toEqual([
      '-N', '-T',
      '-o', 'BatchMode=yes',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'StrictHostKeyChecking=yes',
      '-p', '2222',
      '-l', 'rain',
      '-i', 'C:\\keys\\id_ed25519',
      '-R', '[::1]:3082:[::]:4000',
      'mac.local',
    ])
  })

  it('logs diagnostics, restarts an exited tunnel, and ignores a second terminal event', async () => {
    vi.useFakeTimers()
    const first = fakeChild(new PassThrough())
    const second = fakeChild(null)
    const third = fakeChild(new PassThrough())
    const children = [first, second, third]
    const spawn = vi.fn(() => {
      const next = children.shift()
      if (next === undefined) throw new Error('unexpected extra spawn')
      return next.child
    })
    third.kill.mockImplementation(() => {
      third.child.emit('close', 0, null)
      return true
    })

    const { tunnel, lines } = start(BASE, spawn)

    expect(spawn).toHaveBeenCalledTimes(1)
    expect(lines).toContain('reverse ssh: forwarding 127.0.0.1:3082 to 127.0.0.1:4000 via mac.local')
    first.child.stderr?.emit('data', 'one\n\ntwo\r\n')
    expect(lines).toContain('reverse ssh: one')
    expect(lines).toContain('reverse ssh: two')

    first.child.emit('error', new Error('tunnel broke'))
    expect(lines).toContain('reverse ssh: failed: tunnel broke')
    first.child.emit('close', 1, null)

    expect(spawn).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(spawn).toHaveBeenCalledTimes(2)

    second.child.emit('close', null, 'SIGTERM')
    expect(lines).toContain('reverse ssh: exited on signal SIGTERM')
    await vi.advanceTimersByTimeAsync(1000)
    expect(spawn).toHaveBeenCalledTimes(3)

    const closing = tunnel.close()
    expect(tunnel.close()).toBe(closing)
    await closing
    expect(third.kill).toHaveBeenCalledOnce()
    expect(lines.filter(line => line.startsWith('reverse ssh: exited'))).toEqual([
      'reverse ssh: exited on signal SIGTERM',
    ])
  })

  it('recovers from a spawn failure and leaves no pending restart when closed', async () => {
    vi.useFakeTimers()
    const spawn = vi.fn(() => { throw new Error('ssh missing') })
    const { tunnel, lines } = start(BASE, spawn)

    expect(lines).toContain('reverse ssh: failed to start: ssh missing')
    expect(spawn).toHaveBeenCalledTimes(1)
    const closing = tunnel.close()
    expect(tunnel.close()).toBe(closing)
    await closing
    await vi.advanceTimersByTimeAsync(1000)
    expect(spawn).toHaveBeenCalledTimes(1)
  })

  it('uses the real OpenSSH process spawn by default', async () => {
    const lines: string[] = []
    let finish: () => void = () => {}
    const finished = new Promise<void>((resolve) => { finish = resolve })
    const tunnel = startReverseSshTunnel(
      { ...BASE, program: process.execPath, retryDelayMs: 60_000 },
      {
        localHost: '127.0.0.1',
        localPort: 4000,
        log: (line) => {
          lines.push(line)
          if (line.startsWith('reverse ssh: exited') || line.startsWith('reverse ssh: failed')) finish()
        },
      },
    )
    await finished
    await tunnel.close()
    expect(lines.some(line => line.startsWith('reverse ssh: forwarding 127.0.0.1:3082'))).toBe(true)
  })
})
