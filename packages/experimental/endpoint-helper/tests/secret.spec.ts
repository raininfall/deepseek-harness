import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { afterEach, describe, expect, it } from 'vitest'
import {
  defaultSecretPath,
  EndpointSecretError,
  loadOrCreateSecret,
  restrictSecretFileAcl,
  type SecretAclRunner,
} from '../src/secret.ts'

const temporaryDirectories: string[] = []

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/**
 * Create one temporary directory that the test teardown removes.
 * @returns the absolute directory path.
 */
function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-endpoint-helper-secret-'))
  temporaryDirectories.push(directory)
  return directory
}

/**
 * Read the permission bits of one path.
 * @param path - existing file or directory.
 * @returns the mode masked to its permission bits.
 */
function modeOf(path: string): number {
  return statSync(path).mode & 0o777
}

/**
 * Install a stand-in `icacls` ahead of every real PATH entry.
 *
 * The default runner is the real platform command, so a POSIX shell script stands in for the
 * Windows binary the way other provider suites stand in for `gh` or `glab`.
 * @param directory - temporary directory that owns the script.
 * @param script - shell body that runs as the command.
 * @returns the installed script path and the function that restores PATH.
 */
function installFakeIcacls(directory: string, script: string): { readonly file: string; readonly restore: () => void } {
  const bin = join(directory, 'bin')
  mkdirSync(bin, { recursive: true })
  const file = join(bin, 'icacls')
  writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  const previous = process.env['PATH']
  process.env['PATH'] = `${bin}:${previous ?? ''}`
  return {
    file,
    restore: () => {
      if (previous === undefined) delete process.env['PATH']
      else process.env['PATH'] = previous
    },
  }
}

/**
 * Run one call and return the secret failure it threw.
 * @param call - call expected to fail.
 * @returns the typed failure.
 * @throws Error when the call succeeds.
 */
function secretFailure(call: () => void): EndpointSecretError {
  try {
    call()
  } catch (error) {
    if (error instanceof EndpointSecretError) return error
    throw error
  }
  throw new Error('expected the secret call to fail')
}

describe('endpoint deployment secret', () => {
  it('places the default secret under the harness home endpoint directory', () => {
    expect(defaultSecretPath('/tmp/dsh-home')).toBe(join('/tmp/dsh-home', 'endpoint', 'secret'))
    expect(defaultSecretPath()).toBe(join(resolveDshHome(), 'endpoint', 'secret'))
  })

  it('creates a 64-character secret with an owner-only parent directory and file', () => {
    const directory = temporaryDirectory()
    const path = join(directory, 'nested', 'endpoint', 'secret')
    const result = loadOrCreateSecret(path, { platform: 'linux' })

    expect(result.created).toBe(true)
    expect(result.secret).toMatch(/^[0-9a-f]{64}$/)
    expect(readFileSync(path, 'utf8')).toBe(`${result.secret}\n`)
    if (process.platform !== 'win32') {
      expect(modeOf(path)).toBe(0o600)
      expect(modeOf(join(directory, 'nested', 'endpoint'))).toBe(0o700)
    }
  })

  it('reads an existing secret without rewriting the file', () => {
    const directory = temporaryDirectory()
    const path = join(directory, 'secret')
    const secret = 'cd'.repeat(32)
    writeFileSync(path, `${secret}\n`, { mode: 0o600 })
    utimesSync(path, new Date(1_500_000_000_000), new Date(1_500_000_000_000))
    const before = readFileSync(path, 'utf8')

    const result = loadOrCreateSecret(path, { platform: 'linux' })

    expect(result).toEqual({ secret, created: false })
    expect(readFileSync(path, 'utf8')).toBe(before)
    expect(Math.round(statSync(path).mtimeMs)).toBe(1_500_000_000_000)
  })

  it('re-restricts an existing secret file instead of trusting its prior ACL', () => {
    const directory = temporaryDirectory()
    const path = join(directory, 'secret')
    writeFileSync(path, 'ef'.repeat(32), { mode: 0o644 })
    const calls: Array<{ readonly file: string; readonly args: readonly string[] }> = []
    const runner: SecretAclRunner = (file, args) => { calls.push({ file, args }) }

    const result = loadOrCreateSecret(path, { platform: 'win32', runner })

    expect(result).toEqual({ secret: 'ef'.repeat(32), created: false })
    expect(calls).toEqual([{
      file: path,
      args: ['/inheritance:r', '/grant:r', `${userInfo().username}:F`],
    }])
  })

  it('rejects malformed content and never echoes it', () => {
    const directory = temporaryDirectory()
    const path = join(directory, 'secret')
    const content = 'zz'.repeat(32)
    writeFileSync(path, content)

    const error = secretFailure(() => loadOrCreateSecret(path))

    expect(error.code).toBe('SECRET_INVALID')
    expect(error.message).toContain(path)
    expect(error.message).toContain('64 hexadecimal')
    expect(error.message).not.toContain(content)
  })

  it('accepts an uppercase secret and normalizes it to lowercase', () => {
    const directory = temporaryDirectory()
    const path = join(directory, 'secret')
    writeFileSync(path, `${'AB'.repeat(32)}\n`)

    const result = loadOrCreateSecret(path, { platform: 'linux' })

    expect(result).toEqual({ secret: 'ab'.repeat(32), created: false })
  })

  it('reports an empty secret file as empty rather than as a wrong length', () => {
    const directory = temporaryDirectory()
    const path = join(directory, 'secret')
    writeFileSync(path, '   \n')

    const error = secretFailure(() => loadOrCreateSecret(path))

    expect(error.code).toBe('SECRET_EMPTY')
    expect(error.message).toContain('an empty file')
  })

  it('reports a wrong-length secret by its character count', () => {
    const directory = temporaryDirectory()
    const path = join(directory, 'secret')
    writeFileSync(path, 'abc\n')

    const error = secretFailure(() => loadOrCreateSecret(path))

    expect(error.code).toBe('SECRET_INVALID')
    expect(error.message).toContain('3 characters')
  })

  it('runs icacls with inheritance removal and the deploying account on a simulated Windows host', () => {
    const directory = temporaryDirectory()
    const path = join(directory, 'secret')
    writeFileSync(path, 'ef'.repeat(32), { mode: 0o600 })
    const calls: Array<{ readonly file: string; readonly args: readonly string[] }> = []
    const runner: SecretAclRunner = (file, args) => { calls.push({ file, args }) }

    restrictSecretFileAcl(path, { platform: 'win32', runner })

    expect(calls).toEqual([{
      file: path,
      args: ['/inheritance:r', '/grant:r', `${userInfo().username}:F`],
    }])
  })

  it('restricts a freshly generated secret on Windows through the same runner', () => {
    const directory = temporaryDirectory()
    const path = join(directory, 'endpoint', 'secret')
    const calls: Array<{ readonly file: string; readonly args: readonly string[] }> = []
    const runner: SecretAclRunner = (file, args) => { calls.push({ file, args }) }

    const result = loadOrCreateSecret(path, { platform: 'win32', runner })

    expect(result.created).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.file).toBe(path)
    expect(calls[0]?.args).toContain('/inheritance:r')
    expect(calls[0]?.args).toContain(`${userInfo().username}:F`)
  })

  it('tightens the file mode instead of calling the ACL runner off Windows', () => {
    const directory = temporaryDirectory()
    const path = join(directory, 'secret')
    writeFileSync(path, 'ef'.repeat(32), { mode: 0o600 })
    let calls = 0

    restrictSecretFileAcl(path, { platform: 'linux', runner: () => { calls += 1 } })

    expect(calls).toBe(0)
    if (process.platform !== 'win32') expect(modeOf(path)).toBe(0o600)
  })

  it('reports a secret file that cannot be created', () => {
    // A read-only parent directory rejects the new file on the POSIX lanes; Windows modes and a
    // root test process do not express that condition.
    if (process.platform === 'win32' || process.getuid?.() === 0) return
    const directory = temporaryDirectory()
    const parent = join(directory, 'endpoint')
    mkdirSync(parent, { recursive: true })
    chmodSync(parent, 0o500)

    const error = secretFailure(() => loadOrCreateSecret(join(parent, 'secret')))

    expect(error.code).toBe('SECRET_WRITE_FAILED')
    expect(error.message).toContain(join(parent, 'secret'))
  })

  it('reports a secret path that cannot be read', () => {
    const directory = temporaryDirectory()
    const blocker = join(directory, 'blocker')
    writeFileSync(blocker, 'not a directory')

    const error = secretFailure(() => loadOrCreateSecret(join(blocker, 'secret')))

    expect(error.code).toBe('SECRET_UNREADABLE')
    expect(error.message).toContain(join(blocker, 'secret'))
  })

  it('applies the current platform restriction when none is named', () => {
    const directory = temporaryDirectory()
    const path = join(directory, 'secret')
    writeFileSync(path, 'ef'.repeat(32), { mode: 0o600 })

    restrictSecretFileAcl(path)

    if (process.platform !== 'win32') expect(modeOf(path)).toBe(0o600)
  })

  it.skipIf(process.platform === 'win32')('runs icacls with the secret file and ACL arguments', () => {
    const directory = temporaryDirectory()
    const path = join(directory, 'secret')
    writeFileSync(path, 'ef'.repeat(32))
    const calls = join(directory, 'calls.txt')
    const fake = installFakeIcacls(directory, `printf '%s\\n' "$@" > '${calls}'`)

    try {
      restrictSecretFileAcl(path, { platform: 'win32' })
    } finally {
      fake.restore()
    }

    expect(readFileSync(calls, 'utf8').trim().split('\n')).toEqual([
      path,
      '/inheritance:r',
      '/grant:r',
      `${userInfo().username}:F`,
    ])
  })

  it.skipIf(process.platform === 'win32')('reports icacls stderr and a bare non-zero exit', () => {
    const directory = temporaryDirectory()
    const path = join(directory, 'secret')
    writeFileSync(path, 'ef'.repeat(32))

    const withStderr = installFakeIcacls(directory, 'echo access denied >&2\nexit 3')
    try {
      const error = secretFailure(() => { restrictSecretFileAcl(path, { platform: 'win32' }) })
      expect(error.code).toBe('SECRET_ACL_FAILED')
      expect(error.message).toContain('access denied')
    } finally {
      withStderr.restore()
    }

    const silent = installFakeIcacls(directory, 'exit 4')
    try {
      const error = secretFailure(() => { restrictSecretFileAcl(path, { platform: 'win32' }) })
      expect(error.code).toBe('SECRET_ACL_FAILED')
      expect(error.message).toContain('exit code 4')
    } finally {
      silent.restore()
    }
  })

  it('reports an unavailable icacls on a simulated Windows host', () => {
    if (process.platform === 'win32') return
    const directory = temporaryDirectory()
    const path = join(directory, 'secret')
    writeFileSync(path, 'ef'.repeat(32), { mode: 0o600 })

    const error = secretFailure(() => { restrictSecretFileAcl(path, { platform: 'win32' }) })

    expect(error.code).toBe('SECRET_ACL_FAILED')
    expect(error.message).toContain('icacls')
    expect(error.message).toContain(path)
  })
})
