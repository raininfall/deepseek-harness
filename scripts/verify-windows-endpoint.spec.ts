/**
 * The Windows endpoint acceptance driver's command-line contract: help, required flags,
 * Windows-path and runner-command validation, and secret-file reading all resolve before any
 * connection, so each case exits 2 (or 0 for help) without a peer.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const root = resolve(import.meta.dirname, '..')
const script = resolve(root, 'scripts/verify-windows-endpoint.ts')

const temporaryDirectories: string[] = []

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

function run(...args: string[]) {
  return spawnSync(process.execPath, ['--import', 'tsx/esm', script, ...args], {
    cwd: root,
    encoding: 'utf8',
  })
}

const BASE_ARGS = ['--host', '127.0.0.1', '--port', '3082', '--root', 'C:\\projects\\accept'] as const

describe('Windows endpoint acceptance driver CLI', () => {
  it.each(['--help', '-h'])('prints the usage, including the confinement flags, for %s', (flag) => {
    const result = run(flag)

    expect(result.error).toBeUndefined()
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('Usage: pnpm exec tsx scripts/verify-windows-endpoint.ts')
    expect(result.stdout).toContain('--runner-command <argv>')
    expect(result.stdout).toContain('--scratch-root <windows-path>')
  })

  it.each([
    { label: 'no arguments', args: [], message: 'missing required argument --host' },
    { label: 'an unknown flag', args: ['--bogus'], message: 'unknown argument "--bogus"' },
    { label: 'a repeated flag', args: ['--host', '127.0.0.1', '--host', '127.0.0.1'], message: 'argument --host was given more than once' },
    { label: 'a port above the range', args: ['--host', '127.0.0.1', '--port', '65536', '--root', 'C:\\projects\\accept', '--secret-file', 'unused'], message: '--port must be an integer from 1 through 65535' },
    { label: 'a non-numeric port', args: ['--host', '127.0.0.1', '--port', 'abc', '--root', 'C:\\projects\\accept', '--secret-file', 'unused'], message: '--port must be an integer from 1 through 65535' },
    { label: 'a relative root', args: ['--host', '127.0.0.1', '--port', '3082', '--root', 'projects/accept', '--secret-file', 'unused'], message: '--root must be an absolute Windows path' },
    { label: 'an empty runner command', args: [...BASE_ARGS, '--secret-file', 'unused', '--runner-command', ''], message: 'argument --runner-command requires a non-empty value' },
    { label: 'a relative runner program', args: [...BASE_ARGS, '--secret-file', 'unused', '--runner-command', 'node.exe;C:\\dsh-endpoint\\lib\\bin.js'], message: '--runner-command must start with an absolute Windows path' },
    { label: 'an empty runner entry', args: [...BASE_ARGS, '--secret-file', 'unused', '--runner-command', 'C:\\node.exe;;C:\\dsh-endpoint\\lib\\bin.js'], message: '--runner-command entries must be non-empty' },
    { label: 'a scratch root without a runner command', args: [...BASE_ARGS, '--secret-file', 'unused', '--scratch-root', 'C:\\projects\\scratch'], message: '--scratch-root requires --runner-command' },
    { label: 'a relative scratch root', args: [...BASE_ARGS, '--secret-file', 'unused', '--runner-command', 'C:\\node.exe', '--scratch-root', 'scratch'], message: '--scratch-root must be an absolute Windows path' },
  ])('rejects $label before connecting', ({ args, message }) => {
    const result = run(...args)

    expect(result.error).toBeUndefined()
    expect(result.status, result.stdout).toBe(2)
    expect(result.stderr).toContain(message)
    expect(result.stdout).toBe('')
  })

  it('reports an unreadable secret file as a usage problem', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-endpoint-secret-'))
    temporaryDirectories.push(directory)
    const result = run(...BASE_ARGS, '--secret-file', join(directory, 'missing'))

    expect(result.status, result.stdout).toBe(2)
    expect(result.stderr).toContain('cannot read --secret-file')
  })

  it('rejects a secret that is not 64 hexadecimal characters', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-endpoint-secret-'))
    temporaryDirectories.push(directory)
    const secretFile = join(directory, 'secret')
    writeFileSync(secretFile, 'not-a-secret\n')
    const result = run(...BASE_ARGS, '--secret-file', secretFile)

    expect(result.status, result.stdout).toBe(2)
    expect(result.stderr).toContain('must contain exactly 64 hexadecimal characters')
    expect(result.stderr).not.toContain('not-a-secret')
  })
})
