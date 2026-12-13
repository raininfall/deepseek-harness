import { startTestActivation } from './local-activation.ts'
import { mountWorkingDirectoryFixture } from './working-directory-fixture.ts'
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { FileSystem, type FsDirEntry, type FsInfo, type FsPathInfo, type FsTarget, type FsTargetKey, type FsVersion } from '@deepseek-ai/dsh-fs'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as Fork from '@deepseek-ai/dsh-subagent-fork-in-process'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import SubagentRuntime from '../src/index.ts'
import { TestSessionQuery } from './test-session-query.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-child-directory-'))
  const origin = join(root, 'origin')
  const first = join(origin, 'first')
  const second = join(origin, 'second')
  await mkdir(first, { recursive: true })
  await mkdir(second)
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions') })
  await ctx.plugin(TestSessionQuery)
  await mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(Spawn, { providerName: 'spawn' })
  await ctx.plugin(Fork, { providerName: 'fork' })
  const adapter = new MockAdapter([textResponse('parent'), textResponse('child'), textResponse('continued')])
  ctx.llm.registerAdapter(['mock'], adapter)
  const { agent: parent } = await ctx.agents.create({
    sessionId: brandString<SessionId>('directory-parent'),
    meta: { cwd: origin },
    agentOptions: { provider: 'mock', model: 'mock' },
  })
  return { ctx, parent, origin, first, second, adapter }
}

/** Filesystem fixture whose only directories are the Windows paths these tests use. */
class WindowsDirectoryFileSystem extends FileSystem {
  override async patchText(): Promise<never> { throw new Error('unused') }
  override async deleteFile(): Promise<never> { throw new Error('unused') }
  override async moveFile(): Promise<never> { throw new Error('unused') }
  override watch(): never { throw new Error('unused') }
  override async resolve(path: string): Promise<FsTarget> {
    const key = /^[A-Za-z]:[/\\]/u.test(path) ? path.replaceAll('/', '\\').replace(/\\+$/u, '') : path
    return { targetKey: brandString<FsTargetKey>(key), displayPath: key }
  }
  override processPath(target: FsTarget): string { return String(target.targetKey) }
  override fileUrl(target: FsTarget): string { return `file:///${String(target.targetKey).replaceAll('\\', '/')}` }
  override contains(parent: FsTarget, child: FsTarget): boolean {
    return String(child.targetKey) === String(parent.targetKey) || String(child.targetKey).startsWith(`${String(parent.targetKey)}\\`)
  }
  override async stat(target: FsTarget): Promise<FsInfo | undefined> {
    const key = String(target.targetKey)
    const known = ['C:\\work\\repo', 'C:\\work\\repo\\sub', 'D:\\elsewhere']
    return known.includes(key)
      ? { version: brandString<FsVersion>(`v:${key}`), type: 'directory' }
      : undefined
  }
  override async lstat(path: string): Promise<FsPathInfo | undefined> {
    const info = await this.stat(await this.resolve(path))
    return info === undefined ? undefined : { version: info.version, type: info.type }
  }
  override async readText(): Promise<string> { return '' }
  override async readBytes(): Promise<Uint8Array> { return new Uint8Array() }
  override async readByteRange(): Promise<Uint8Array> { return new Uint8Array() }
  override async streamText(): Promise<AsyncIterable<string>> { return (async function* () { yield '' })() }
  override async listDir(): Promise<FsDirEntry[]> { return [] }
  override async writeText(): Promise<never> { throw new Error('unused') }
  override async editText(): Promise<never> { throw new Error('unused') }
}

/** A composition whose execution world and Session directory are Windows paths on this host. */
async function windowsFixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-child-directory-windows-'))
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(WindowsDirectoryFileSystem)
  await ctx.plugin(WorkingDirectory, { defaultDirectory: 'C:\\work\\repo' })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions') })
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(Spawn, { providerName: 'spawn' })
  await ctx.plugin(Fork, { providerName: 'fork' })
  const adapter = new MockAdapter([textResponse('parent'), textResponse('child'), textResponse('child')])
  ctx.llm.registerAdapter(['mock'], adapter)
  const { agent: parent } = await ctx.agents.create({
    sessionId: brandString<SessionId>('windows-directory-parent'),
    meta: { cwd: 'C:\\work\\repo' },
    agentOptions: { provider: 'mock', model: 'mock' },
  })
  return { ctx, parent }
}

describe('subagent working directories', () => {
  it.each(['spawn', 'fork'])('%s inherits current directory independently of origin and inherited history', async (provider) => {
    const { ctx, parent, origin, first, second } = await fixture()
    await ctx.workingDirectory.set(parent, first)
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'record first directory' }], source: { kind: 'user' } }))
    await parent.whenIdle()
    const selected = await ctx.workingDirectory.set(parent, second)
    const run = await startTestActivation(ctx, provider, {
      parent, prompt: [{ type: 'text', text: 'child' }], signal: new AbortController().signal,
    })
    await run.result
    const child = run.localAgent
    expect(child.session.header.cwd).toBe(origin)
    expect(ctx.workingDirectory.get(child.session)).toBe(selected)
    await ctx.workingDirectory.set(parent, first)
    expect(ctx.workingDirectory.get(child.session)).toBe(selected)
    await run.dispose()
  })

  it('keeps a Windows parent directory when a child inherits it', async () => {
    const windowsCwd = 'C:\\work\\repo'
    const { ctx, parent } = await windowsFixture()
    const run = await startTestActivation(ctx, 'spawn', {
      parent, prompt: [{ type: 'text', text: 'child' }], signal: new AbortController().signal,
    })
    await run.result
    expect(run.localAgent.session.header.cwd).toBe(windowsCwd)
    expect(ctx.workingDirectory.get(run.localAgent.session)).toBe(windowsCwd)
    await run.dispose()
  })

  it('resolves a relative child directory with the Windows parent spelling', async () => {
    const { ctx, parent } = await windowsFixture()
    const relative = await startTestActivation(ctx, 'spawn', {
      parent, cwd: 'sub', prompt: [{ type: 'text', text: 'child' }], signal: new AbortController().signal,
    })
    await relative.result
    expect(ctx.workingDirectory.get(relative.localAgent.session)).toBe('C:\\work\\repo\\sub')
    await relative.dispose()

    const absolute = await startTestActivation(ctx, 'spawn', {
      parent, cwd: 'D:\\elsewhere', prompt: [{ type: 'text', text: 'child' }], signal: new AbortController().signal,
    })
    await absolute.result
    expect(ctx.workingDirectory.get(absolute.localAgent.session)).toBe('D:\\elsewhere')
    await absolute.dispose()
  })

  it.each(['relative', 'absolute'])('retains an explicit %s directory when a continuable child cold-resumes', async (form) => {
    const { ctx, parent, origin, first, second } = await fixture()
    const selected = await realpath(second)
    const started = await ctx.subagents.startActivation({
      delivery: 'caller',
      provider: 'spawn', label: 'directory child',
      parent, cwd: form === 'absolute' ? second : 'second', prompt: [{ type: 'text', text: 'child' }],
      signal: new AbortController().signal,
    })
    await vi.waitFor(() => { expect(ctx.agents.get(started.childId)).toBeUndefined() })
    await ctx.workingDirectory.set(parent, first)
    await ctx.subagents.sendMessage(parent, started.childId, [{ type: 'text', text: 'continue' }], {
      signal: new AbortController().signal,
    })
    await vi.waitFor(() => { expect(ctx.agents.get(started.childId)).toBeUndefined() })
    using observed = await ctx.sessionQuery.observeSession(started.childId)
    expect(observed.header.cwd).toBe(origin)
    const last = observed.events.findLast(event => event.type === 'workspace-root/change')
    expect(last?.data).toMatchObject({ cwd: selected })
  })

  it('rolls back a local child whose setup realm has no directory service', async () => {
    const { ctx, parent, second, adapter } = await fixture()
    const beforeSessions = ctx.sessions.list().length
    const childId = brandString<SessionId>('missing-directory-service')
    const create = ctx.agents.create.bind(ctx.agents)
    const creation = vi.spyOn(ctx.agents, 'create').mockImplementation(options => create({
      ...options,
      setup: (childCtx, child) => options.setup?.(childCtx.isolate('workingDirectory'), child),
    }))
    try {
      await expect(ctx.subagents.startActivation({
        delivery: 'caller',
        provider: 'spawn', label: 'unavailable directory service', childId,
        parent, cwd: second, prompt: [{ type: 'text', text: 'child' }],
        signal: new AbortController().signal,
      })).rejects.toMatchObject({
        name: 'SubagentError',
        code: 'WORKING_DIRECTORY_UNAVAILABLE',
        message: expect.stringMatching(/subagents require the working-directory service/) as string,
      })

      expect(ctx.agents.list().map(agent => agent.id)).toEqual([parent.id])
      expect(parent.session.snapshotEvents().filter(event => event.type === 'subagent/catalog')).toEqual([])
      expect(ctx.sessions.list()).toHaveLength(beforeSessions)
      expect(adapter.requests).toEqual([])
    } finally {
      creation.mockRestore()
    }
  })
})
