/**
 * Project skills of a Session whose directory belongs to a Windows execution world are discovered
 * and loaded through that world's filesystem, with Windows path arithmetic on any host.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  FileSystem,
  type FsDirEntry,
  type FsInfo,
  type FsPathInfo,
  type FsTarget,
  type FsTargetKey,
  type FsVersion,
} from '@deepseek-ai/dsh-fs'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import * as SkillFileSystem from '../src/index.ts'

interface WindowsEntry {
  type: 'file' | 'directory'
  content?: string
}

/** In-memory filesystem keyed by Windows paths. */
class WindowsFileSystem extends FileSystem {
  readonly entries = new Map<string, WindowsEntry>()

  seed(path: string, entry: WindowsEntry): void { this.entries.set(path, entry) }
  seedSkill(directory: string, name: string, description: string, body = 'Use the skill.'): void {
    this.seed(directory, { type: 'directory' })
    this.seed(`${directory}\\${name}`, { type: 'directory' })
    this.seed(`${directory}\\${name}\\SKILL.md`, {
      type: 'file',
      content: `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`,
    })
  }

  override async patchText(): Promise<never> { throw new Error('unused') }
  override async deleteFile(): Promise<never> { throw new Error('unused') }
  override async moveFile(): Promise<never> { throw new Error('unused') }
  override watch(): never { throw new Error('Fixture does not support watching') }

  override async resolve(path: string): Promise<FsTarget> {
    const key = /^(?:[A-Za-z]:[/\\]|\\\\)/u.test(path) ? path.replaceAll('/', '\\') : path
    return { targetKey: brandString<FsTargetKey>(key), displayPath: key }
  }

  override processPath(target: FsTarget): string { return String(target.targetKey) }
  override fileUrl(target: FsTarget): string { return `file:///${String(target.targetKey).replaceAll('\\', '/')}` }
  override contains(parent: FsTarget, child: FsTarget): boolean {
    const root = String(parent.targetKey).toLowerCase()
    const path = String(child.targetKey).toLowerCase()
    return path === root || path.startsWith(`${root}\\`)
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
    const info = await this.stat(await this.resolve(path))
    return info === undefined ? undefined : { version: info.version, type: info.type }
  }

  override async readText(target: FsTarget): Promise<string> {
    return this.entries.get(String(target.targetKey))?.content ?? ''
  }

  override async readBytes(target: FsTarget): Promise<Uint8Array> {
    return Buffer.from(this.entries.get(String(target.targetKey))?.content ?? '')
  }

  override async readByteRange(target: FsTarget): Promise<Uint8Array> { return this.readBytes(target) }

  override async streamText(target: FsTarget): Promise<AsyncIterable<string>> {
    const content = await this.readText(target)
    return (async function* () { yield content })()
  }

  override async listDir(target: FsTarget): Promise<FsDirEntry[]> {
    const root = String(target.targetKey).replace(/\\+$/u, '')
    const found: FsDirEntry[] = []
    for (const [path, entry] of this.entries) {
      if (path.slice(0, Math.max(path.lastIndexOf('\\'), 0)) !== root) continue
      const name = path.slice(path.lastIndexOf('\\') + 1)
      found.push({ name, type: entry.type, target: { targetKey: brandString<FsTargetKey>(path), displayPath: path } })
    }
    return found
  }

  override async writeText(): Promise<never> { throw new Error('unused') }
  override async editText(): Promise<never> { throw new Error('unused') }
}

const seen: Context[] = []
afterEach(async () => {
  for (const ctx of seen.splice(0)) await ctx.fiber.dispose()
})

async function setupWorld(
  seed: (fs: WindowsFileSystem) => void,
  config: SkillFileSystem.Config,
): Promise<{ ctx: Context; fs: WindowsFileSystem }> {
  const ctx = new Context()
  seen.push(ctx)
  await ctx.plugin(SkillRegistry)
  const world = ctx.isolate('fs')
  await world.plugin(WindowsFileSystem)
  const fs = world.get('fs')
  if (!(fs instanceof WindowsFileSystem)) throw new Error('expected the Windows fixture filesystem')
  seed(fs)
  await world.plugin(SkillFileSystem, config)
  return { ctx, fs }
}

describe('skills of a Windows execution world', () => {
  it('discovers and loads project skills through the realm filesystem with Windows arithmetic', async () => {
    const { ctx } = await setupWorld((fs) => {
      fs.seed('C:\\work\\repo', { type: 'directory' })
      fs.seed('C:\\work\\repo\\.git', { type: 'directory' })
      fs.seedSkill('C:\\work\\repo\\.agents\\skills', 'project-skill', 'Project skill', 'Read the project skill.')
      fs.seed('C:\\work\\repo\\.dsh', { type: 'directory' })
      fs.seedSkill('C:\\work\\repo\\.dsh\\skills', 'dsh-skill', 'Dsh skill')
    }, {
      dshHome: 'C:\\Users\\builder\\.dsh',
      agentsHome: 'C:\\Users\\builder\\.agents',
      includeUserRoots: false,
      watch: false,
    })

    const listed = await ctx.skills.list({ cwd: 'C:\\work\\repo\\pkg' })
    expect(listed.map(skill => skill.name)).toEqual(['dsh-skill', 'project-skill'])
    expect(listed.every(skill => skill.path?.startsWith('C:\\work\\repo\\') === true)).toBe(true)

    const loaded = await ctx.skills.get('project-skill', { cwd: 'C:\\work\\repo\\pkg' })
    expect(loaded).toMatchObject({
      name: 'project-skill',
      description: 'Project skill',
      content: 'Read the project skill.',
      path: 'C:\\work\\repo\\.agents\\skills\\project-skill\\SKILL.md',
      resourceBase: { kind: 'directory', path: 'C:\\work\\repo\\.agents\\skills\\project-skill' },
    })
  }, 30_000)

  it('scans no user root when the provider excludes host-plane roots', async () => {
    const { ctx, fs } = await setupWorld((world) => {
      world.seed('C:\\work', { type: 'directory' })
      world.seed('C:\\work\\.git', { type: 'directory' })
      world.seedSkill('C:\\work\\.agents\\skills', 'project-only', 'Project only')
      world.seedSkill('C:\\Users\\builder\\.dsh\\skills', 'host-user', 'Host user root on the remote machine')
    }, { watch: false })

    // The configured harness and agents roots are Host paths; the remote world sees them as absent.
    expect((await ctx.skills.list({ cwd: 'C:\\work' })).map(skill => skill.name)).toEqual(['project-only'])
    expect(fs.entries.size).toBeGreaterThan(0)
  }, 30_000)
})
