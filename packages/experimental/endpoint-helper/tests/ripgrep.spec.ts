import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { environmentWithRipgrep, resolveRipgrepDirectory } from '../src/ripgrep.ts'

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

/**
 * Create a throwaway package tree whose `@vscode/ripgrep` module exports `body` as `index.js`.
 * @param body - CommonJS source of the fixture module.
 * @returns the path of a file whose resolution reaches that tree.
 */
async function fixture(body: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-endpoint-ripgrep-'))
  roots.push(root)
  const packageDirectory = join(root, 'node_modules', '@vscode', 'ripgrep')
  await mkdir(packageDirectory, { recursive: true })
  await writeFile(join(packageDirectory, 'package.json'), JSON.stringify({ name: '@vscode/ripgrep', version: '1.0.0', main: 'index.js' }))
  await writeFile(join(packageDirectory, 'index.js'), body)
  return join(root, 'app.js')
}

describe('resolveRipgrepDirectory', () => {
  it('returns the directory of the packaged executable', async () => {
    const base = await fixture('module.exports = { rgPath: "/fake/bin/rg" }')
    expect(resolveRipgrepDirectory(base)).toBe('/fake/bin')
  })

  it('returns undefined when the dependency cannot be resolved', () => {
    expect(resolveRipgrepDirectory('relative/app.js')).toBeUndefined()
  })

  it.each([
    ['a boolean export', 'module.exports = true'],
    ['a null export', 'module.exports = null'],
    ['a missing path', 'module.exports = {}'],
    ['a non-string path', 'module.exports = { rgPath: 42 }'],
  ])('returns undefined for %s', async (_name, body) => {
    const base = await fixture(body)
    expect(resolveRipgrepDirectory(base)).toBeUndefined()
  })
})

describe('environmentWithRipgrep', () => {
  it('prepends the directory to the existing PATH entry', () => {
    const environment = environmentWithRipgrep({ PATH: '/usr/bin', HOME: '/home/me' }, 'C:\\rg')
    expect(environment).toEqual({ PATH: `C:\\rg${delimiter}/usr/bin`, HOME: '/home/me' })
  })

  it('keeps the spelling of a differently cased PATH entry', () => {
    const environment = environmentWithRipgrep({ Path: 'C:\\Windows' }, 'C:\\rg')
    expect(environment).toEqual({ Path: `C:\\rg${delimiter}C:\\Windows` })
  })

  it('adds PATH when the environment has none', () => {
    expect(environmentWithRipgrep({ HOME: '/home/me' }, 'C:\\rg')).toEqual({ HOME: '/home/me', PATH: 'C:\\rg' })
  })

  it('replaces an empty PATH', () => {
    expect(environmentWithRipgrep({ PATH: '' }, 'C:\\rg')).toEqual({ PATH: 'C:\\rg' })
  })
})
