/**
 * Helper-side subprocess facts: executable lookup rules shared with the local provider, and the
 * platform facts the seam reports. Windows-only candidate rules are exercised on the live endpoint
 * host; these specs cover the posix rules and the win32 branch's failure path.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { SUBPROCESS_OP_ENVIRONMENT, SUBPROCESS_OP_RESOLVE_EXECUTABLE } from '../src/wire.ts'
import { createSubprocessExtension } from '../src/helper.ts'

const directories: string[] = []

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/**
 * Create one temporary directory holding an executable file.
 * @param name - file name inside the directory.
 * @param mode - file mode to apply.
 * @returns the directory path.
 */
function executableDir(name: string, mode = 0o755): string {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-subprocess-endpoint-'))
  directories.push(directory)
  const path = join(directory, name)
  writeFileSync(path, '#!/bin/sh\n')
  chmodSync(path, mode)
  return directory
}

/**
 * Send one request through the extension.
 * @param payload - request body.
 * @param extension - extension under test.
 * @returns the response body.
 */
async function send(payload: JsonValue, extension = createSubprocessExtension()): Promise<JsonValue> {
  return extension.execute(payload, new AbortController().signal)
}

describe('helper extension routing', () => {
  it('owns exactly the subprocess ops', () => {
    const extension = createSubprocessExtension()
    expect(extension.handles(SUBPROCESS_OP_RESOLVE_EXECUTABLE)).toBe(true)
    expect(extension.handles(SUBPROCESS_OP_ENVIRONMENT)).toBe(true)
    expect(extension.handles('fs.resolve')).toBe(false)
  })

  it('rejects a request outside the family', async () => {
    await expect(send({ id: 1, op: 'fs.resolve', path: 'C:\\work' })).rejects.toMatchObject({ name: 'ZodError' })
  })

  it('carries the request id in its answer', async () => {
    const answer = await send({ id: 9, op: SUBPROCESS_OP_ENVIRONMENT })
    expect(answer).toMatchObject({ id: 9, ok: true })
  })
})

describe('helper executable lookup', () => {
  it('finds a bare name on the PATH it is given', async () => {
    const directory = executableDir('rg')
    const answer = await send(
      { id: 1, op: SUBPROCESS_OP_RESOLVE_EXECUTABLE, command: 'rg', env: { PATH: directory } },
      createSubprocessExtension({ env: { PATH: '/nonexistent', UNSET: undefined } }),
    )
    expect(answer).toMatchObject({ id: 1, ok: true, value: { path: join(directory, 'rg') } })
  })

  it('accepts an absolute executable path', async () => {
    const directory = executableDir('rg')
    const path = join(directory, 'rg')
    const answer = await send({ id: 1, op: SUBPROCESS_OP_RESOLVE_EXECUTABLE, command: path })
    expect(answer).toMatchObject({ ok: true, value: { path } })
  })

  it('skips a file the account may not execute', async () => {
    const directory = executableDir('rg', 0o644)
    await expect(send(
      { id: 1, op: SUBPROCESS_OP_RESOLVE_EXECUTABLE, command: 'rg', env: { PATH: directory } },
    )).rejects.toMatchObject({ code: 'SUBPROCESS_EXECUTABLE_NOT_FOUND' })
  })

  it('reports a missing absolute path as not found', async () => {
    await expect(send({ id: 1, op: SUBPROCESS_OP_RESOLVE_EXECUTABLE, command: '/nonexistent/rg' }))
      .rejects.toMatchObject({ code: 'SUBPROCESS_EXECUTABLE_NOT_FOUND' })
  })

  it('rejects a relative path that names a directory', async () => {
    await expect(send({ id: 1, op: SUBPROCESS_OP_RESOLVE_EXECUTABLE, command: 'tools/rg' }))
      .rejects.toMatchObject({ code: 'SUBPROCESS_INVALID_ARGV' })
  })

  it('searches PATH entries in order after an unusable one', async () => {
    const directory = executableDir('rg')
    const empty = join(directory, 'empty')
    mkdirSync(empty)
    const answer = await send({
      id: 1,
      op: SUBPROCESS_OP_RESOLVE_EXECUTABLE,
      command: 'rg',
      env: { PATH: `${empty}:${directory}` },
    })
    expect(answer).toMatchObject({ ok: true, value: { path: join(directory, 'rg') } })
  })

  it('applies the Windows lookup rules for a bare name before reporting a miss', async () => {
    const extension = createSubprocessExtension({ platform: 'win32', env: {} })
    // A lowercase spelling is still the PATH name, and an absent PATHEXT falls back to the default set.
    await expect(send({
      id: 1,
      op: SUBPROCESS_OP_RESOLVE_EXECUTABLE,
      command: 'rg',
      env: { Path: 'C:\\tools' },
    }, extension)).rejects.toMatchObject({ code: 'SUBPROCESS_EXECUTABLE_NOT_FOUND' })
    // An exact spelling takes the direct read.
    await expect(send({
      id: 2,
      op: SUBPROCESS_OP_RESOLVE_EXECUTABLE,
      command: 'rg',
      env: { PATH: 'C:\\tools', PATHEXT: '.EXE;.CMD' },
    }, extension)).rejects.toMatchObject({ code: 'SUBPROCESS_EXECUTABLE_NOT_FOUND' })
  })

  it('skips a candidate that is a directory', async () => {
    const directory = executableDir('keep')
    mkdirSync(join(directory, 'rg'))
    await expect(send(
      { id: 1, op: SUBPROCESS_OP_RESOLVE_EXECUTABLE, command: 'rg', env: { PATH: directory } },
    )).rejects.toMatchObject({ code: 'SUBPROCESS_EXECUTABLE_NOT_FOUND' })
  })

  it('searches no directories when the environment carries no PATH', async () => {
    await expect(send({
      id: 1,
      op: SUBPROCESS_OP_RESOLVE_EXECUTABLE,
      command: 'rg',
      env: {},
    }, createSubprocessExtension({ env: {} }))).rejects.toMatchObject({ code: 'SUBPROCESS_EXECUTABLE_NOT_FOUND' })
  })
})

describe('helper environment facts', () => {
  it('reports the helper platform', async () => {
    expect(await send({ id: 1, op: SUBPROCESS_OP_ENVIRONMENT })).toMatchObject({ ok: true, value: { platform: 'posix' } })
    expect(await send({ id: 2, op: SUBPROCESS_OP_ENVIRONMENT }, createSubprocessExtension({ platform: 'win32' })))
      .toMatchObject({ ok: true, value: { platform: 'windows' } })
  })
})
