/**
 * A Session whose directory belongs to a Windows execution world reads its instruction chain through
 * that world's filesystem, with Windows path arithmetic on any host.
 */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as AgentInstructions from '@deepseek-ai/dsh-agent-instructions'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  FileSystem,
  type FsDirEntry,
  type FsEditOutcome,
  type FsEditRequest,
  type FsInfo,
  type FsPathInfo,
  type FsTarget,
  type FsTargetKey,
  type FsVersion,
  type FsWriteOutcome,
} from '@deepseek-ai/dsh-fs'
import { createUserMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId, UserMessage } from '@deepseek-ai/dsh-session'
import type { ToolExecution, ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import { loadBaselineInstructions } from '@deepseek-ai/dsh-agent-instructions'
import { ancestorChain, descendantDirsBetween, findProjectRoot, relativeDisplay } from '../src/files.ts'

interface WindowsEntry {
  type: 'file' | 'directory'
  content?: string
}

/**
 * In-memory filesystem keyed by Windows paths.
 *
 * A path that is absolute in Windows form is normalized with `win32` rules; any other path is kept
 * verbatim so a Host user-global root stays absent instead of being remapped onto a drive.
 */
class WindowsFileSystem extends FileSystem {
  readonly entries = new Map<string, WindowsEntry>()

  seed(path: string, entry: WindowsEntry): void { this.entries.set(path, entry) }

  override async patchText(): Promise<never> { throw new Error('unused') }
  override async deleteFile(): Promise<never> { throw new Error('unused') }
  override async moveFile(): Promise<never> { throw new Error('unused') }
  override watch(): never { throw new Error('Fixture does not support watching') }

  override async resolve(path: string): Promise<FsTarget> {
    const key = windowsKey(path)
    return { targetKey: brandString<FsTargetKey>(key), displayPath: key }
  }

  override processPath(target: FsTarget): string { return String(target.targetKey) }
  override fileUrl(target: FsTarget): string { return `file:///${String(target.targetKey).replaceAll('\\', '/')}` }
  override contains(parent: FsTarget, child: FsTarget): boolean {
    const parentKey = String(parent.targetKey).toLowerCase()
    const childKey = String(child.targetKey).toLowerCase()
    return childKey === parentKey || childKey.startsWith(`${parentKey}\\`)
  }

  override async stat(target: FsTarget): Promise<FsInfo | undefined> {
    const entry = this.entries.get(String(target.targetKey))
    if (entry === undefined) return undefined
    return {
      version: brandString<FsVersion>(`v:${String(target.targetKey)}`),
      type: entry.type,
      ...entry.content === undefined ? {} : { size: Buffer.byteLength(entry.content) },
    }
  }

  override async lstat(path: string): Promise<FsPathInfo | undefined> {
    const target = await this.resolve(path)
    const info = await this.stat(target)
    return info === undefined ? undefined : { version: info.version, type: info.type }
  }

  override async readText(target: FsTarget): Promise<string> {
    return this.entries.get(String(target.targetKey))?.content ?? ''
  }

  override async readBytes(target: FsTarget, _signal: AbortSignal | undefined, _maxBytes: number): Promise<Uint8Array> {
    return Buffer.from(this.entries.get(String(target.targetKey))?.content ?? '')
  }

  override async readByteRange(target: FsTarget): Promise<Uint8Array> {
    return Buffer.from(this.entries.get(String(target.targetKey))?.content ?? '')
  }

  override async streamText(target: FsTarget): Promise<AsyncIterable<string>> {
    const content = this.entries.get(String(target.targetKey))?.content ?? ''
    const middle = Math.ceil(content.length / 2)
    return (async function* () {
      yield content.slice(0, middle)
      yield content.slice(middle)
    })()
  }

  override async listDir(target: FsTarget): Promise<FsDirEntry[]> {
    const root = String(target.targetKey).replace(/\\+$/u, '')
    const found: FsDirEntry[] = []
    for (const [path, entry] of this.entries) {
      const parent = path.slice(0, Math.max(path.lastIndexOf('\\'), 0))
      if (parent !== root) continue
      const name = path.slice(path.lastIndexOf('\\') + 1)
      found.push({ name, type: entry.type, target: { targetKey: brandString<FsTargetKey>(path), displayPath: path } })
    }
    return found
  }

  override async writeText(target: FsTarget, content: string): Promise<FsWriteOutcome> {
    this.entries.set(String(target.targetKey), { type: 'file', content })
    return { operation: 'update', version: brandString<FsVersion>('written'), before: '', after: content }
  }

  override async editText(_target: FsTarget, edit: FsEditRequest): Promise<FsEditOutcome> {
    return { version: brandString<FsVersion>('edited'), before: edit.oldString, after: edit.newString }
  }
}

/** A provider that fences its targets to one Windows root, as the endpoint's allowed roots do. */
class DeniedRootFileSystem extends WindowsFileSystem {
  override async resolve(path: string): Promise<FsTarget> {
    if (!path.startsWith('C:\\work\\repo')) {
      throw Object.assign(new Error(`denied: ${path}`), { code: 'FS_SANDBOX_DENIED' })
    }
    return super.resolve(path)
  }
}

/** A provider whose marker probe fails transiently above the checkout. */
class FailingMarkerFileSystem extends WindowsFileSystem {
  override async resolve(path: string): Promise<FsTarget> {
    if (path === 'C:\\work\\.git') throw new Error('provider unavailable')
    return super.resolve(path)
  }
}

/** Normalize a Windows absolute path; keep any other spelling so Host paths stay foreign. */
function windowsKey(path: string): string {
  return /^(?:[A-Za-z]:[/\\]|\\\\)/u.test(path) ? path.replaceAll('/', '\\') : path
}

/** Seed the marker and instruction files of one Windows checkout. */
function seedCheckout(fs: WindowsFileSystem, root: string, files: Record<string, string>): void {
  fs.seed(`${root}\\.git`, { type: 'directory' })
  for (const [relative, content] of Object.entries(files)) fs.seed(`${root}\\${relative}`, { type: 'file', content })
}

async function setupWindowsSession(root: string, seed: (fs: WindowsFileSystem) => void) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  const world = ctx.isolate('fs')
  await world.plugin(WindowsFileSystem)
  const fs = world.get('fs')
  if (!(fs instanceof WindowsFileSystem)) throw new Error('expected the Windows fixture filesystem')
  seed(fs)
  await world.plugin(AgentInstructions, { maxBytes: 65536 })
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(brandString<SessionId>('windows-instructions'), {}, { cwd: root })
  return { ctx, fs, agent }
}

let nextTurn = 1

/** Run one model step with a user prompt and return the instruction messages it enters. */
async function step(ctx: Context, agent: Agent): Promise<UserMessage[]> {
  const prompt = createUserMessage({ content: [{ type: 'text', text: `turn ${nextTurn++}` }], source: { kind: 'user' } })
  const decision = await agentEvents(ctx, agent).waterfall(
    'agent/pre-step',
    {
      modelSelection: { provider: 'mock', model: 'mock' },
      messages: [prompt],
      turn: nextTurn,
      step: 1,
      signal: new AbortController().signal,
    },
    () => Promise.resolve({ kind: 'enter' as const, messages: [prompt] }),
  )
  const entered = decision.kind === 'enter' ? decision.messages : []
  for (const message of entered) agent.session.append('user/message', message, { surfaceOp: 'append' })
  return entered.filter(message => message.source.kind === 'agent-instructions')
}

function text(messages: readonly UserMessage[]): string {
  return messages.flatMap(message => message.content.map(block => block.type === 'text' ? block.text : '')).join('\n')
}

describe('Windows path arithmetic', () => {
  it('builds the ancestor chain from a drive root', () => {
    expect(ancestorChain('C:\\work', 'C:\\work\\pkg\\leaf')).toEqual([
      'C:\\work',
      'C:\\work\\pkg',
      'C:\\work\\pkg\\leaf',
    ])
  })

  it('finds the directories crossed to a touched Windows file', () => {
    expect(descendantDirsBetween('C:\\work', 'pkg\\leaf\\a.ts')).toEqual(['C:\\work\\pkg', 'C:\\work\\pkg\\leaf'])
    expect(descendantDirsBetween('C:\\work', 'C:\\work\\pkg\\a.ts')).toEqual(['C:\\work\\pkg'])
    expect(descendantDirsBetween('C:\\work', 'C:\\elsewhere\\a.ts')).toEqual([])
  })

  it('renders a Windows project-relative display path', () => {
    expect(relativeDisplay('C:\\work', 'C:\\work\\pkg\\AGENTS.md')).toBe('pkg\\AGENTS.md')
  })

  it('stops the project-root walk at a provider boundary instead of failing', async () => {
    const ctx = new Context()
    await ctx.plugin(DeniedRootFileSystem)
    const fs = ctx.get('fs')
    if (!(fs instanceof DeniedRootFileSystem)) throw new Error('expected the denied-root fixture filesystem')
    fs.seed('C:\\work\\repo', { type: 'directory' })
    expect(await findProjectRoot('C:\\work\\repo\\pkg', ['.git'], fs)).toBe('C:\\work\\repo\\pkg')
    await ctx.fiber.dispose()
  })

  it('still fails on a transient provider error while walking', async () => {
    const ctx = new Context()
    await ctx.plugin(FailingMarkerFileSystem)
    const fs = ctx.get('fs')
    if (!(fs instanceof FailingMarkerFileSystem)) throw new Error('expected the failing-marker fixture filesystem')
    fs.seed('C:\\work\\repo', { type: 'directory' })
    await expect(findProjectRoot('C:\\work\\repo', ['.git'], fs)).rejects.toThrow('provider unavailable')
    await ctx.fiber.dispose()
  })

  it('walks up with Windows parents while looking for the project marker', async () => {
    const ctx = new Context()
    await ctx.plugin(WindowsFileSystem)
    const fs = ctx.get('fs')
    if (!(fs instanceof WindowsFileSystem)) throw new Error('expected the Windows fixture filesystem')
    seedCheckout(fs, 'C:\\work', {})
    expect(await findProjectRoot('C:\\work\\pkg', ['.git'], fs)).toBe('C:\\work')
    expect(await loadBaselineInstructions({ cwd: 'C:\\work\\pkg', maxBytes: 65536 }, fs)).toBeUndefined()
    await ctx.fiber.dispose()
  })
})

describe('instructions of a Windows execution world', () => {
  it('loads the chain through the realm filesystem and skips the absent Host user-global file', async () => {
    const { ctx, fs, agent } = await setupWindowsSession('C:\\work\\repo', (world) => {
      seedCheckout(world, 'C:\\work\\repo', {
        'AGENTS.md': 'windows checkout rule',
        'sub\\AGENTS.md': 'windows sub rule',
      })
    })
    try {
      expect([...fs.entries.keys()]).toContain('C:\\work\\repo\\AGENTS.md')
      const first = text(await step(ctx, agent))
      expect(first).toContain('Instructions from: AGENTS.md\n\nwindows checkout rule')
    } finally {
      await ctx.fiber.dispose()
    }
  }, 30_000)

  it('projects nested instructions for a file touched in the Windows checkout', async () => {
    const { ctx, agent } = await setupWindowsSession('C:\\work\\repo', (world) => {
      seedCheckout(world, 'C:\\work\\repo', { 'AGENTS.md': 'root rule', 'sub\\deep\\AGENTS.md': 'deep rule' })
    })
    try {
      await step(ctx, agent)
      const execution: ToolExecution = {
        token: Symbol('windows-read') as ToolExecutionToken,
        callId: brandString<ToolCallId>('windows-read'),
        rootCallId: brandString<ToolCallId>('windows-read'),
        name: 'read',
        arguments: { file_path: 'sub\\deep\\file.txt' },
        agent,
        signal: new AbortController().signal,
      }
      ctx.emit('tools/result', execution, { content: [{ type: 'text', text: 'ok' }], isError: false, value: null })
      const nested = await vi.waitFor(() => {
        const found = agent.inbox.nextStep.find(message => message.source.kind === 'agent-instructions')
        expect(found).toBeDefined()
        return found!
      }, { timeout: 10_000 })
      expect(text([nested])).toContain('Additional instructions from: sub\\deep\\AGENTS.md')
      expect(text([nested])).toContain('deep rule')
    } finally {
      await ctx.fiber.dispose()
    }
  }, 30_000)
})
