import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { main } from '../src/bin.ts'

const temporaryDirectories: string[] = []

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/**
 * Create one temporary directory that the test teardown removes.
 * @returns the absolute directory path.
 */
function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-endpoint-helper-bin-'))
  temporaryDirectories.push(directory)
  return directory
}

/** Lines the command wrote to each stream during one call. */
interface CapturedOutput {
  readonly out: string[]
  readonly err: string[]
  readonly restore: () => void
}

/**
 * Capture the command's standard output and standard error.
 * @returns the captured lines and the function that restores both streams.
 */
function captureOutput(): CapturedOutput {
  const out: string[] = []
  const err: string[] = []
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array): boolean => {
    out.push(String(chunk))
    return true
  })
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array): boolean => {
    err.push(String(chunk))
    return true
  })
  return {
    out,
    err,
    restore: () => {
      outSpy.mockRestore()
      errSpy.mockRestore()
    },
  }
}

describe('dsh-endpoint-helper command', () => {
  it('prints the usage text and exits 0 for --help', async () => {
    const captured = captureOutput()
    let code: number
    try {
      code = await main(['--help'])
    } finally {
      captured.restore()
    }

    expect(code).toBe(0)
    expect(captured.out.join('')).toContain('--install-service')
    expect(captured.err).toEqual([])
  })

  it('reports a usage error and exits 2', async () => {
    const captured = captureOutput()
    let code: number
    try {
      code = await main(['--port', '0'])
    } finally {
      captured.restore()
    }

    expect(code).toBe(2)
    expect(captured.err.join('')).toContain('1 to 65535')
  })

  it('routes the private AppContainer runner flag to the confinement runner', async () => {
    const captured = captureOutput()
    let code: number
    try {
      code = await main(['--appcontainer-runner'])
    } finally {
      captured.restore()
    }
    expect(code).toBe(127)
    expect(captured.err.join('')).toContain('dsh-appcontainer-run:')
    expect(captured.out).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('rejects service registration before creating a secret', async () => {
    const directory = temporaryDirectory()
    const secretFile = join(directory, 'secret')
    const captured = captureOutput()
    let code: number
    try {
      code = await main(['--install-service', '--secret-file', secretFile])
    } finally {
      captured.restore()
    }

    expect(code).toBe(1)
    expect(captured.err.join('')).toContain('Task Scheduler')
    expect(captured.out.join('')).not.toContain('listening on')
    expect(existsSync(secretFile)).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('rejects service removal without starting a listener', async () => {
    const captured = captureOutput()
    let code: number
    try {
      code = await main(['--uninstall-service'])
    } finally {
      captured.restore()
    }

    expect(code).toBe(1)
    expect(captured.err.join('')).toContain('Task Scheduler')
    expect(captured.out).toEqual([])
  })
})
