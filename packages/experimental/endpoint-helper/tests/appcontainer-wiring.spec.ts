import { afterEach, describe, expect, it, vi } from 'vitest'
import { startEndpointHelper, type RunningEndpointHelper } from '../src/index.ts'

const state = vi.hoisted(() => ({
  removed: [] as string[],
  sweepError: undefined as Error | undefined,
  disposeError: undefined as Error | undefined,
  extensions: 0,
}))

vi.mock('@deepseek-ai/dsh-windows-endpoint', async (importOriginal) => {
  const original = await importOriginal<typeof import('@deepseek-ai/dsh-windows-endpoint')>()
  class FakeProfileManager {
    sweepOrphans(): string[] {
      if (state.sweepError !== undefined) throw state.sweepError
      return state.removed
    }

    dispose(): void {
      if (state.disposeError !== undefined) throw state.disposeError
    }
  }
  return {
    ...original,
    AppContainerProfileManager: FakeProfileManager,
    createAppContainerProfileExtension: () => {
      state.extensions += 1
      return { handles: () => false, execute: async () => ({}) }
    },
  }
})

const SECRET = 'ab'.repeat(32)
const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')
const openHelpers: RunningEndpointHelper[] = []

afterEach(async () => {
  for (const helper of openHelpers.splice(0)) await helper.close()
  state.removed = []
  state.sweepError = undefined
  state.disposeError = undefined
  state.extensions = 0
  if (platformDescriptor !== undefined) Object.defineProperty(process, 'platform', platformDescriptor)
})

/**
 * Start the helper as if it ran on Windows while native profile calls stay faked.
 * @returns the running helper and the lines it logged.
 */
async function startOnWindows(): Promise<{ readonly helper: RunningEndpointHelper; readonly lines: string[] }> {
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
  const lines: string[] = []
  const helper = await startEndpointHelper({ secret: SECRET, port: 0, log: (line) => { lines.push(line) } })
  openHelpers.push(helper)
  return { helper, lines }
}

describe('Windows AppContainer profile wiring', () => {
  it('sweeps orphan profiles at startup and disposes profiles on close', async () => {
    state.removed = ['dsh-ac-one', 'dsh-ac-two']
    const { helper, lines } = await startOnWindows()
    expect(lines).toContain('appcontainer: removed 2 orphan profile(s)')
    await helper.close()
    expect(state.extensions).toBe(0)
  })

  it('stays silent when the sweep finds no orphans and attaches the profile extension to accepted channels', async () => {
    const { helper, lines } = await startOnWindows()
    expect(lines.some(line => line.startsWith('appcontainer:'))).toBe(false)
    const { connectEndpointChannel } = await import('@deepseek-ai/dsh-windows-endpoint')
    const channel = await connectEndpointChannel({ host: '127.0.0.1', port: helper.port, secret: SECRET, timeoutMs: 2000 })
    try {
      await vi.waitFor(() => { expect(state.extensions).toBe(1) })
    } finally {
      channel.destroy()
    }
  })

  it('logs sweep and cleanup failures without failing startup or close', async () => {
    state.sweepError = new Error('sweep denied')
    const { helper, lines } = await startOnWindows()
    expect(lines).toContain('appcontainer: orphan profile sweep failed: sweep denied')
    state.disposeError = new Error('dispose denied')
    await expect(helper.close()).resolves.toBeUndefined()
    expect(lines).toContain('appcontainer: profile cleanup failed: dispose denied')
  })
})
