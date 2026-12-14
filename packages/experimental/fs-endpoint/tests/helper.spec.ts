/**
 * Helper-side filesystem primitives against a real local directory: target resolution, text and
 * byte reads, pulled text streams, guarded writes, edits, patches, removals, moves, and directory
 * creation. The suite runs the shipping local provider, so the wire layer is exercised without a
 * TLS round trip.
 */
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FsError } from '@deepseek-ai/dsh-fs'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { MAX_FS_TEXT_BYTES } from '../src/wire.ts'
import type { EndpointPrimitiveExtension } from '@deepseek-ai/dsh-windows-endpoint'
import { createFileSystemExtension } from '../src/helper.ts'
import {
  editResponseSchema,
  FS_OP_DELETE,
  FS_OP_EDIT,
  FS_OP_LIST,
  FS_OP_LSTAT,
  FS_OP_MKDIR,
  FS_OP_MOVE,
  FS_OP_PATCH,
  FS_OP_READ_BYTES,
  FS_OP_READ_RANGE,
  FS_OP_READ_TEXT,
  FS_OP_RESOLVE,
  FS_OP_STAT,
  FS_OP_STREAM_CLOSE,
  FS_OP_STREAM_NEXT,
  FS_OP_STREAM_OPEN,
  FS_OP_WRITE,
  FS_OP_WRITE_BYTES,
  listResponseSchema,
  lstatResponseSchema,
  deleteResponseSchema,
  mkdirResponseSchema,
  readBytesResponseSchema,
  readTextResponseSchema,
  resolveResponseSchema,
  statResponseSchema,
  streamNextResponseSchema,
  streamOpenResponseSchema,
  writeBytesResponseSchema,
  writeResponseSchema,
} from '../src/wire.ts'

/** One temporary workspace and its extension. */
interface Workspace {
  readonly root: string
  readonly real: string
  readonly extension: EndpointPrimitiveExtension
  readonly signal: AbortSignal
  nextId: number
}

const workspaces: Array<{ root: string; extension: EndpointPrimitiveExtension }> = []

afterEach(async () => {
  for (const workspace of workspaces.splice(0)) {
    workspace.extension.dispose?.()
    rmSync(workspace.root, { recursive: true, force: true })
  }
  // Let the lazily created local provider fiber finish disposing its registration.
  await new Promise<void>((resolve) => { setImmediate(resolve) })
})

/**
 * Create one temporary workspace and its filesystem extension.
 * @returns the workspace.
 */
function workspace(): Workspace {
  const root = mkdtempSync(join(tmpdir(), 'dsh-fs-endpoint-'))
  const extension = createFileSystemExtension({ cwd: realpathSync(root) })
  workspaces.push({ root, extension })
  return { root, real: realpathSync(root), extension, signal: new AbortController().signal, nextId: 1 }
}

/**
 * Read the success value of one extension response.
 * @param response - complete response body.
 * @returns its value.
 * @throws Error when the extension reported a failure instead.
 */
function successValue(response: JsonValue): JsonValue {
  if (typeof response !== 'object' || response === null || Array.isArray(response)) {
    throw new Error('extension response is not an object')
  }
  if (response.ok !== true) throw new Error(`extension failed: ${JSON.stringify(response)}`)
  return response.value ?? null
}

/**
 * Execute one request on the workspace extension.
 * @param workspace - workspace under test.
 * @param request - request fields without an id.
 * @returns the success value.
 */
async function execute(workspace: Workspace, request: { readonly op: string; readonly [field: string]: JsonValue }): Promise<JsonValue> {
  const id = workspace.nextId++
  const response = await workspace.extension.execute({ id, ...request }, workspace.signal)
  return successValue(response)
}

describe('endpoint filesystem helper', () => {
  it('owns the filesystem request family and no process primitive', () => {
    const extension = createFileSystemExtension()
    expect(extension.handles(FS_OP_RESOLVE)).toBe(true)
    expect(extension.handles(FS_OP_MOVE)).toBe(true)
    expect(extension.handles(FS_OP_MKDIR)).toBe(true)
    expect(extension.handles('spawn')).toBe(false)
    extension.dispose?.()
  })

  it('resolves, stats, and lists a directory', async () => {
    const workspaceUnderTest = workspace()
    mkdirSync(join(workspaceUnderTest.root, 'src'))
    writeFileSync(join(workspaceUnderTest.root, 'src', 'a.txt'), 'hello\n')
    const resolved = await execute(workspaceUnderTest, { op: FS_OP_RESOLVE, path: workspaceUnderTest.root })
    const target = resolveResponseSchema.parse(resolved).target
    expect(target.targetKey).toBe(workspaceUnderTest.real)
    const root = { targetKey: target.targetKey, displayPath: target.displayPath }
    const listed = listResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_LIST, target: root }))
    expect(listed.entries.map(entry => entry.name)).toEqual(['src'])
    const file = resolveResponseSchema.parse(await execute(workspaceUnderTest, {
      op: FS_OP_RESOLVE,
      path: join(workspaceUnderTest.root, 'src', 'a.txt'),
    })).target
    expect(statResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_STAT, target: file })).info)
      .toMatchObject({ type: 'file', size: 6 })
    expect(lstatResponseSchema.parse(await execute(workspaceUnderTest, {
      op: FS_OP_LSTAT,
      path: join(workspaceUnderTest.root, 'src', 'a.txt'),
    })).info).toMatchObject({ type: 'file', size: 6 })
  })

  it('reads whole text and rejects a binary file', async () => {
    const workspaceUnderTest = workspace()
    const text = join(workspaceUnderTest.root, 'a.txt')
    writeFileSync(text, 'first\n你好\n')
    const target = resolveResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_RESOLVE, path: text })).target
    const answer = readTextResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_READ_TEXT, target }))
    expect(Buffer.from(answer.text, 'base64').toString('utf8')).toBe('first\n你好\n')
    const binary = join(workspaceUnderTest.root, 'b.bin')
    writeFileSync(binary, Buffer.from([0, 1, 2]))
    const binaryTarget = resolveResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_RESOLVE, path: binary })).target
    await expect(execute(workspaceUnderTest, { op: FS_OP_READ_TEXT, target: binaryTarget }))
      .rejects.toMatchObject({ code: 'FS_NOT_TEXT' })
  })

  it('rejects a whole text read larger than the endpoint carries', async () => {
    const workspaceUnderTest = workspace()
    const large = join(workspaceUnderTest.root, 'large.txt')
    writeFileSync(large, 'a'.repeat(MAX_FS_TEXT_BYTES + 1))
    const target = resolveResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_RESOLVE, path: large })).target
    await expect(execute(workspaceUnderTest, { op: FS_OP_READ_TEXT, target }))
      .rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
  })

  it('pulls a text stream chunk by chunk and closes it', async () => {
    const workspaceUnderTest = workspace()
    const text = join(workspaceUnderTest.root, 'big.txt')
    const content = 'line\n'.repeat(20_000)
    writeFileSync(text, content)
    const target = resolveResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_RESOLVE, path: text })).target
    const opened = streamOpenResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_STREAM_OPEN, target }))
    let collected = ''
    for (;;) {
      const next = streamNextResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_STREAM_NEXT, stream: opened.stream }))
      if (next.done) break
      collected += Buffer.from(next.data, 'base64').toString('utf8')
    }
    expect(collected).toBe(content)
    await execute(workspaceUnderTest, { op: FS_OP_STREAM_CLOSE, stream: opened.stream })
    await expect(execute(workspaceUnderTest, { op: FS_OP_STREAM_NEXT, stream: opened.stream }))
      .rejects.toMatchObject({ code: 'FS_IO_ERROR' })
  })

  it('reads whole bytes and one window', async () => {
    const workspaceUnderTest = workspace()
    const file = join(workspaceUnderTest.root, 'a.bin')
    writeFileSync(file, Buffer.from([0, 1, 2, 3, 4]))
    const target = resolveResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_RESOLVE, path: file })).target
    const all = readBytesResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_READ_BYTES, target, maxBytes: 5 }))
    expect([...Buffer.from(all.data, 'base64')]).toEqual([0, 1, 2, 3, 4])
    const window = readBytesResponseSchema.parse(await execute(workspaceUnderTest, {
      op: FS_OP_READ_RANGE,
      target,
      offset: 1,
      length: 2,
    }))
    expect([...Buffer.from(window.data, 'base64')]).toEqual([1, 2])
    await expect(execute(workspaceUnderTest, { op: FS_OP_READ_BYTES, target, maxBytes: 2 }))
      .rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
  })

  it('writes text with a guard and reports the previous content', async () => {
    const workspaceUnderTest = workspace()
    const file = join(workspaceUnderTest.root, 'a.txt')
    writeFileSync(file, 'old\n')
    const target = resolveResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_RESOLVE, path: file })).target
    const created = writeResponseSchema.parse(await execute(workspaceUnderTest, {
      op: FS_OP_WRITE,
      target,
      content: Buffer.from('new\n', 'utf8').toString('base64'),
      expected: { kind: 'replaceIfVersion', version: statResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_STAT, target })).info?.version ?? '' },
    }))
    expect(created.operation).toBe('update')
    expect(Buffer.from(created.before ?? '', 'base64').toString('utf8')).toBe('old\n')
    expect(readFileSync(file, 'utf8')).toBe('new\n')
    await expect(execute(workspaceUnderTest, {
      op: FS_OP_WRITE,
      target,
      content: Buffer.from('again', 'utf8').toString('base64'),
      expected: { kind: 'createIfAbsent' },
    })).rejects.toMatchObject({ code: 'FS_NOT_OBSERVED' })
  })

  it('writes exact bytes', async () => {
    const workspaceUnderTest = workspace()
    const file = join(workspaceUnderTest.root, 'a.bin')
    writeFileSync(file, Buffer.from([1]))
    const target = resolveResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_RESOLVE, path: file })).target
    const outcome = writeBytesResponseSchema.parse(await execute(workspaceUnderTest, {
      op: FS_OP_WRITE_BYTES,
      target,
      data: Buffer.from([9, 8]).toString('base64'),
    }))
    expect(outcome.operation).toBe('update')
    expect([...readFileSync(file)]).toEqual([9, 8])
  })

  it('edits and patches text', async () => {
    const workspaceUnderTest = workspace()
    const file = join(workspaceUnderTest.root, 'a.txt')
    writeFileSync(file, 'one\ntwo\n')
    const target = resolveResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_RESOLVE, path: file })).target
    const edited = editResponseSchema.parse(await execute(workspaceUnderTest, {
      op: FS_OP_EDIT,
      target,
      oldString: Buffer.from('two', 'utf8').toString('base64'),
      newString: Buffer.from('TWO', 'utf8').toString('base64'),
      replaceAll: false,
    }))
    expect(Buffer.from(edited.after, 'base64').toString('utf8')).toBe('one\nTWO\n')
    const patched = editResponseSchema.parse(await execute(workspaceUnderTest, {
      op: FS_OP_PATCH,
      target,
      hunks: [{ lineNumber: 1, oldLines: ['one'], newLines: ['ONE'], isEndOfFile: false }],
    }))
    expect(Buffer.from(patched.after, 'base64').toString('utf8')).toBe('ONE\nTWO\n')
    expect(readFileSync(file, 'utf8')).toBe('ONE\nTWO\n')
  })

  it('deletes a file and moves one onto another', async () => {
    const workspaceUnderTest = workspace()
    const source = join(workspaceUnderTest.root, 'a.txt')
    const destination = join(workspaceUnderTest.root, 'b.txt')
    writeFileSync(source, 'one\n')
    writeFileSync(destination, 'old\n')
    const sourceTarget = resolveResponseSchema.parse(await execute(
      workspaceUnderTest,
      { op: FS_OP_RESOLVE, path: source },
    )).target
    const destinationTarget = resolveResponseSchema.parse(await execute(
      workspaceUnderTest,
      { op: FS_OP_RESOLVE, path: destination },
    )).target
    const moved = await execute(workspaceUnderTest, {
      op: FS_OP_MOVE,
      source: sourceTarget,
      destination: destinationTarget,
      options: {},
    })
    expect(moved).toMatchObject({ sourceDeleted: true })
    expect(readFileSync(destination, 'utf8')).toBe('one\n')
    expect(() => readFileSync(source)).toThrow()
    const removed = deleteResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_DELETE, target: destinationTarget }))
    expect(Buffer.from(removed.before ?? '', 'base64').toString('utf8')).toBe('one\n')
    expect(() => readFileSync(destination)).toThrow()
  })

  it('creates one directory and refuses an existing target', async () => {
    const workspaceUnderTest = workspace()
    const child = join(workspaceUnderTest.root, 'created')
    const target = resolveResponseSchema.parse(await execute(
      workspaceUnderTest,
      { op: FS_OP_RESOLVE, path: child },
    )).target
    expect(mkdirResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_MKDIR, target }))).toEqual({})
    expect(statSync(child).isDirectory()).toBe(true)
    await expect(execute(workspaceUnderTest, { op: FS_OP_MKDIR, target }))
      .rejects.toMatchObject({ code: 'FS_ALREADY_EXISTS' })
  })

  it('refuses creation under a missing parent', async () => {
    const workspaceUnderTest = workspace()
    const child = join(workspaceUnderTest.root, 'missing', 'child')
    const target = resolveResponseSchema.parse(await execute(
      workspaceUnderTest,
      { op: FS_OP_RESOLVE, path: child },
    )).target
    await expect(execute(workspaceUnderTest, { op: FS_OP_MKDIR, target }))
      .rejects.toMatchObject({ code: 'FS_NOT_FOUND' })
  })

  it('reports a helper failure as a typed filesystem error', async () => {
    const workspaceUnderTest = workspace()
    await expect(execute(workspaceUnderTest, { op: FS_OP_STREAM_NEXT, stream: 99 }))
      .rejects.toBeInstanceOf(FsError)
    await expect(execute(workspaceUnderTest, { op: FS_OP_STREAM_NEXT, stream: 99 }))
      .rejects.toMatchObject({ code: 'FS_IO_ERROR' })
  })
})

describe('endpoint filesystem helper bounds', () => {
  it('refuses a request after disposal and tolerates repeated disposal', async () => {
    const workspaceUnderTest = workspace()
    workspaceUnderTest.extension.dispose?.()
    workspaceUnderTest.extension.dispose?.()
    await expect(execute(workspaceUnderTest, { op: FS_OP_RESOLVE, path: workspaceUnderTest.root }))
      .rejects.toMatchObject({ code: 'FS_IO_ERROR' })
  })

  it('resolves and probes with an explicit working directory', async () => {
    const workspaceUnderTest = workspace()
    writeFileSync(join(workspaceUnderTest.root, 'a.txt'), 'x\n')
    const resolved = resolveResponseSchema.parse(await execute(workspaceUnderTest, {
      op: FS_OP_RESOLVE,
      path: 'a.txt',
      cwd: workspaceUnderTest.root,
    })).target
    expect(resolved.targetKey).toBe(join(workspaceUnderTest.real, 'a.txt'))
    const probed = lstatResponseSchema.parse(await execute(workspaceUnderTest, {
      op: FS_OP_LSTAT,
      path: 'a.txt',
      cwd: workspaceUnderTest.root,
    }))
    expect(probed.info).toMatchObject({ type: 'file' })
    const missing = lstatResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_LSTAT, path: join(workspaceUnderTest.root, 'missing') }))
    expect(missing.info).toBeNull()
  })

  it('closes a stream before its end', async () => {
    const workspaceUnderTest = workspace()
    const text = join(workspaceUnderTest.root, 'a.txt')
    writeFileSync(text, 'line\n'.repeat(1000))
    const target = resolveResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_RESOLVE, path: text })).target
    const opened = streamOpenResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_STREAM_OPEN, target }))
    await execute(workspaceUnderTest, { op: FS_OP_STREAM_NEXT, stream: opened.stream })
    await execute(workspaceUnderTest, { op: FS_OP_STREAM_CLOSE, stream: opened.stream })
    await expect(execute(workspaceUnderTest, { op: FS_OP_STREAM_NEXT, stream: opened.stream }))
      .rejects.toMatchObject({ code: 'FS_IO_ERROR' })
  })

  it('reaches the concurrent text-stream limit and closes unknown streams', async () => {
    const workspaceUnderTest = workspace()
    const text = join(workspaceUnderTest.root, 'a.txt')
    writeFileSync(text, 'x\n')
    const target = resolveResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_RESOLVE, path: text })).target
    for (let index = 0; index < 64; index += 1) {
      await execute(workspaceUnderTest, { op: FS_OP_STREAM_OPEN, target })
    }
    await expect(execute(workspaceUnderTest, { op: FS_OP_STREAM_OPEN, target }))
      .rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
    const close = await execute(workspaceUnderTest, { op: FS_OP_STREAM_CLOSE, stream: 999 })
    expect(close).toEqual({})
  })

  it('bounds byte reads and byte windows', async () => {
    const workspaceUnderTest = workspace()
    const file = join(workspaceUnderTest.root, 'a.bin')
    writeFileSync(file, Buffer.from([1]))
    const target = resolveResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_RESOLVE, path: file })).target
    await expect(execute(workspaceUnderTest, { op: FS_OP_READ_BYTES, target, maxBytes: 9 * 1024 * 1024 }))
      .rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
    await expect(execute(workspaceUnderTest, { op: FS_OP_READ_RANGE, target, offset: 0, length: 9 * 1024 * 1024 }))
      .rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
  })

  it('reports a create without previous content and forwards both write guards', async () => {
    const workspaceUnderTest = workspace()
    const file = join(workspaceUnderTest.root, 'a.txt')
    const target = resolveResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_RESOLVE, path: file })).target
    const created = writeResponseSchema.parse(await execute(workspaceUnderTest, {
      op: FS_OP_WRITE,
      target,
      content: Buffer.from('new').toString('base64'),
      expected: { kind: 'createIfAbsent' },
    }))
    expect(created.operation).toBe('create')
    expect(created.before).toBeNull()
    await expect(execute(workspaceUnderTest, {
      op: FS_OP_WRITE,
      target,
      content: Buffer.from('again').toString('base64'),
      expected: { kind: 'replaceIfVersion', version: 'stale' },
    })).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
  })

  it('rejects a text write larger than the endpoint carries', async () => {
    const workspaceUnderTest = workspace()
    const file = join(workspaceUnderTest.root, 'a.txt')
    const target = resolveResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_RESOLVE, path: file })).target
    await expect(execute(workspaceUnderTest, {
      op: FS_OP_WRITE,
      target,
      content: Buffer.from('a'.repeat(MAX_FS_TEXT_BYTES + 1)).toString('base64'),
    })).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
  })

  it('bounds an edit by the current file size and skips absent files', async () => {
    const workspaceUnderTest = workspace()
    const large = join(workspaceUnderTest.root, 'large.txt')
    writeFileSync(large, 'a'.repeat(MAX_FS_TEXT_BYTES + 1))
    const largeTarget = resolveResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_RESOLVE, path: large })).target
    await expect(execute(workspaceUnderTest, {
      op: FS_OP_EDIT,
      target: largeTarget,
      oldString: Buffer.from('a').toString('base64'),
      newString: Buffer.from('b').toString('base64'),
      replaceAll: false,
    })).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
    const missing = join(workspaceUnderTest.root, 'missing.txt')
    const missingTarget = resolveResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_RESOLVE, path: missing })).target
    await expect(execute(workspaceUnderTest, {
      op: FS_OP_EDIT,
      target: missingTarget,
      oldString: Buffer.from('a').toString('base64'),
      newString: Buffer.from('b').toString('base64'),
      replaceAll: false,
    })).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
  })

  it('bounds a move by the source and destination sizes', async () => {
    const workspaceUnderTest = workspace()
    const large = join(workspaceUnderTest.root, 'large.txt')
    writeFileSync(large, 'a'.repeat(2 * 1024 * 1024 + 1))
    const source = resolveResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_RESOLVE, path: large })).target
    const destination = resolveResponseSchema.parse(await execute(workspaceUnderTest, {
      op: FS_OP_RESOLVE,
      path: join(workspaceUnderTest.root, 'moved.txt'),
    })).target
    await expect(execute(workspaceUnderTest, { op: FS_OP_MOVE, source, destination, options: {} }))
      .rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
  })

  it('forwards a guarded move with hunks', async () => {
    const workspaceUnderTest = workspace()
    const source = join(workspaceUnderTest.root, 'a.txt')
    writeFileSync(source, 'one\n')
    const sourceTarget = resolveResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_RESOLVE, path: source })).target
    const destinationTarget = resolveResponseSchema.parse(await execute(workspaceUnderTest, {
      op: FS_OP_RESOLVE,
      path: join(workspaceUnderTest.root, 'b.txt'),
    })).target
    const moved = await execute(workspaceUnderTest, {
      op: FS_OP_MOVE,
      source: sourceTarget,
      destination: destinationTarget,
      options: {
        hunks: [{ lineNumber: 1, oldLines: ['one'], newLines: ['ONE'], isEndOfFile: false }],
        expectedSource: {
          version: String(statResponseSchema.parse(
            await execute(workspaceUnderTest, { op: FS_OP_STAT, target: sourceTarget }),
          ).info?.version),
        },
        expectedDestination: { kind: 'createIfAbsent' },
      },
    })
    expect(moved).toMatchObject({ sourceDeleted: true })
    expect(readFileSync(join(workspaceUnderTest.root, 'b.txt'), 'utf8')).toBe('ONE\n')
  })

  it.skipIf(process.platform === 'win32')('reports a source that could not be removed', async () => {
    const workspaceUnderTest = workspace()
    const sourceDir = join(workspaceUnderTest.root, 'holder')
    mkdirSync(sourceDir)
    const source = join(sourceDir, 'a.txt')
    writeFileSync(source, 'one\n')
    const sourceTarget = resolveResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_RESOLVE, path: source })).target
    const destinationTarget = resolveResponseSchema.parse(await execute(workspaceUnderTest, {
      op: FS_OP_RESOLVE,
      path: join(workspaceUnderTest.root, 'b.txt'),
    })).target
    chmodSync(sourceDir, 0o500)
    try {
      const moved = await execute(workspaceUnderTest, {
        op: FS_OP_MOVE,
        source: sourceTarget,
        destination: destinationTarget,
        options: {},
      })
      expect(moved).toMatchObject({ sourceDeleted: false })
    } finally {
      chmodSync(sourceDir, 0o700)
    }
  })
})

describe('endpoint filesystem helper cache and disposal', () => {
  it('disposes the local provider after a request created it', async () => {
    const workspaceUnderTest = workspace()
    await execute(workspaceUnderTest, { op: FS_OP_RESOLVE, path: workspaceUnderTest.root })
    workspaceUnderTest.extension.dispose?.()
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    workspaceUnderTest.extension.dispose?.()
  })

  it('reports an absent target probe', async () => {
    const workspaceUnderTest = workspace()
    const target = resolveResponseSchema.parse(await execute(workspaceUnderTest, {
      op: FS_OP_RESOLVE,
      path: join(workspaceUnderTest.root, 'missing.txt'),
    })).target
    const answer = statResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_STAT, target }))
    expect(answer.info).toBeNull()
  })

  it('rejects a byte write larger than the endpoint carries', async () => {
    const workspaceUnderTest = workspace()
    const file = join(workspaceUnderTest.root, 'a.bin')
    writeFileSync(file, Buffer.from([1]))
    const target = resolveResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_RESOLVE, path: file })).target
    await expect(execute(workspaceUnderTest, {
      op: FS_OP_WRITE_BYTES,
      target,
      data: Buffer.alloc(8 * 1024 * 1024 + 1).toString('base64'),
    })).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
  })

  it('reports a removal without a text basis for a binary file', async () => {
    const workspaceUnderTest = workspace()
    const binary = join(workspaceUnderTest.root, 'a.bin')
    writeFileSync(binary, Buffer.from([0, 1, 2]))
    const target = resolveResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_RESOLVE, path: binary })).target
    const removed = deleteResponseSchema.parse(await execute(workspaceUnderTest, { op: FS_OP_DELETE, target }))
    expect(removed.before).toBeNull()
  })

  it('bounds a move by an oversized destination', async () => {
    const workspaceUnderTest = workspace()
    const source = join(workspaceUnderTest.root, 'a.txt')
    const destination = join(workspaceUnderTest.root, 'b.txt')
    writeFileSync(source, 'one\n')
    writeFileSync(destination, 'a'.repeat(2 * 1024 * 1024 + 1))
    const sourceTarget = resolveResponseSchema.parse(
      await execute(workspaceUnderTest, { op: FS_OP_RESOLVE, path: source }),
    ).target
    const destinationTarget = resolveResponseSchema.parse(
      await execute(workspaceUnderTest, { op: FS_OP_RESOLVE, path: destination }),
    ).target
    await expect(execute(workspaceUnderTest, {
      op: FS_OP_MOVE,
      source: sourceTarget,
      destination: destinationTarget,
      options: {},
    })).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
  })
})
