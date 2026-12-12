/**
 * Parity with the local PowerShell executor: the endpoint provider must not drift from the local
 * invocation, defaults, or resolved spec, because a composition swaps one for the other without
 * touching a tool or its schema.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { EndpointConnection } from '@deepseek-ai/dsh-endpoint'
import { PwshLocalExecutor } from '@deepseek-ai/dsh-pwsh-local'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import type { ShellExecSpec } from '@deepseek-ai/dsh-shell'
import { pwshArgv } from '../src/command-line.ts'
import { PwshEndpointExecutor } from '../src/index.ts'
import { TEST_SECRET } from './fixtures/scripted-endpoint.ts'

/** Exposes the local executor's protected argv seam for the comparison. */
class LocalProbe extends PwshLocalExecutor {
  /**
   * @param command - PowerShell command text.
   * @returns the argv the local executor would spawn.
   */
  argvFor(command: string): string[] {
    const spec: ShellExecSpec = {
      command,
      workdir: 'C:\\work',
      timeoutMs: 1_000,
      onExpiry: 'none',
      stdoutMaxBytes: 64,
      sandboxPolicy: undefined,
    }
    return this.argv(spec)
  }
}

const contexts: Context[] = []

afterEach(async () => {
  const owned = contexts.splice(0)
  await Promise.all(owned.map(async (ctx) => { await ctx.fiber.dispose() }))
})

/**
 * Load the local executor against the local subprocess service.
 * @returns the loaded executor.
 */
async function loadLocal(): Promise<LocalProbe> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(LocalProbe, {})
  return ctx.shell as LocalProbe
}

/**
 * Load the endpoint executor without connecting it.
 * @returns the loaded executor.
 */
async function loadEndpoint(): Promise<PwshEndpointExecutor> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(EndpointConnection, { port: 1, secret: TEST_SECRET })
  await ctx.plugin(PwshEndpointExecutor, {})
  return ctx.shell as PwshEndpointExecutor
}

describe('local executor parity', () => {
  it('composes the same PowerShell argument vector', async () => {
    const local = await loadLocal()
    const endpoint = await loadEndpoint()
    for (const command of ['Get-ChildItem', 'Write-Output "a b"', 'pwsh -NoProfile -Command ls']) {
      expect(pwshArgv(local.pwshPath, command)).toEqual(local.argvFor(command))
    }
    expect(endpoint.resolve({ command: 'Get-ChildItem' }).command).toBe('Get-ChildItem')
  })

  it('defaults every shared execution budget the local executor defaults', async () => {
    const local = await loadLocal()
    const endpoint = await loadEndpoint()
    for (const field of ['timeoutMs', 'maxTimeoutMs', 'maxOutputBytes', 'maxSpillBytes', 'graceMs'] as const) {
      expect(endpoint.config[field].get()).toBe(local.config[field].get())
    }
    expect(endpoint.config.cwd.get()).toBe(local.config.cwd.get())
    expect(endpoint.config.pwshPath.get()).toBe(local.config.pwshPath.get())
  })

  it('resolves the same spec fields the local executor resolves', async () => {
    const local = await loadLocal()
    const endpoint = await loadEndpoint()
    const request = { command: 'Get-ChildItem', workdir: 'C:\\work', timeoutMs: 30_000, stdoutMaxBytes: 12 }
    const localSpec = local.resolve(request)
    const endpointSpec = endpoint.resolve(request)
    expect(endpointSpec.timeoutMs).toBe(localSpec.timeoutMs)
    expect(endpointSpec.onExpiry).toBe(localSpec.onExpiry)
    expect(endpointSpec.stdoutMaxBytes).toBe(localSpec.stdoutMaxBytes)
    expect(endpointSpec.workdir).toBe(localSpec.workdir)
    expect(endpointSpec.command).toBe(localSpec.command)
    expect(endpoint.resolve({ command: 'x' }).timeoutMs).toBe(local.resolve({ command: 'x' }).timeoutMs)
    expect(endpoint.resolve({ command: 'x', onExpiry: 'none' }).onExpiry).toBe('none')
  })
})
