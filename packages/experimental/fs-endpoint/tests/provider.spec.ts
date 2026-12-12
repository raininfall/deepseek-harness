/**
 * Provider behavior over a scripted connection: request mapping, response conversion, allowed-root
 * enforcement, size bounds, and failure translation. The session is a fake, so the suite pins the
 * wire each operation sends without a network round trip; the helper suite and the integration suite
 * exercise the real filesystem and the real TLS channel.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { FsError, FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { EndpointConnection } from '@deepseek-ai/dsh-endpoint'
import {
  EndpointExecutionError,
  type EndpointCallAnswer,
  type EndpointCallRequest,
  type EndpointClose,
  type EndpointSessionApi,
  type ExitResult,
  type EndpointHandle,
  type KillAnswer,
  type OutputStream,
  type SpawnAnswer,
  type SpawnFields,
  type StreamAnswer,
} from '@deepseek-ai/dsh-windows-endpoint'
import { EndpointFileSystem } from '../src/index.ts'
import { MAX_FS_BYTES, MAX_FS_TEXT_BYTES } from '../src/wire.ts'
import { FS_OP_DELETE, FS_OP_EDIT, FS_OP_LIST, FS_OP_LSTAT, FS_OP_MOVE, FS_OP_PATCH, FS_OP_READ_BYTES, FS_OP_READ_RANGE, FS_OP_READ_TEXT, FS_OP_RESOLVE, FS_OP_STAT, FS_OP_STREAM_CLOSE, FS_OP_STREAM_NEXT, FS_OP_STREAM_OPEN, FS_OP_WRITE, FS_OP_WRITE_BYTES } from '../src/wire.ts'

/** One scripted answer to a filesystem request. */
type Handler = (request: EndpointCallRequest, signal: AbortSignal | undefined) => EndpointCallAnswer | Promise<EndpointCallAnswer>

/** A connection whose session answers requests from a script. */
class FakeSession implements EndpointSessionApi {
  readonly requests: EndpointCallRequest[] = []
  handler: Handler = request => request.op === FS_OP_RESOLVE
    ? resolveEcho(request)
    : { ok: true, value: null }
  /** Never settles; these suites end the provider rather than the channel. */
  readonly closed: Promise<EndpointClose> = new Promise<EndpointClose>(() => {})
  readonly isOpen = true

  register(_handle: EndpointHandle, _accept: (result: ExitResult) => void): () => void {
    return () => {}
  }

  spawn(_fields: SpawnFields): Promise<SpawnAnswer> {
    return Promise.reject(new Error('this session starts no processes'))
  }

  read(_handle: EndpointHandle, _stream: OutputStream, _maxBytes: number): Promise<StreamAnswer> {
    return Promise.reject(new Error('this session reads no output'))
  }

  kill(_handle: EndpointHandle): Promise<KillAnswer> {
    return Promise.reject(new Error('this session kills no processes'))
  }

  async call(request: EndpointCallRequest, signal?: AbortSignal): Promise<EndpointCallAnswer> {
    this.requests.push(request)
    if (signal?.aborted === true) {
      throw new EndpointExecutionError('cancelled', 'ENDPOINT_CANCELLED')
    }
    return this.handler(request, signal)
  }

  dispose(): void {}
}

/** The shared connection service replaced by a scripted session. */
class FakeConnection extends EndpointConnection {
  constructor(ctx: Context, readonly fake: FakeSession) {
    super(ctx, { host: '127.0.0.1', port: 1, secret: '00'.repeat(32), connectTimeoutMs: 1_000 })
  }

  override connect(): Promise<EndpointSessionApi> {
    return Promise.resolve(this.fake)
  }
}

/** One harnessed provider and its scripted session. */
interface Harness {
  readonly ctx: Context
  readonly fs: EndpointFileSystem
  readonly session: FakeSession
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  const owned = cleanups.splice(0)
  for (const cleanup of owned.reverse()) await cleanup()
})

/**
 * Load one provider over a scripted session.
 * @param allowedRoots - provider roots.
 * @param cwd - default working directory.
 * @returns the harness.
 */
async function harness(allowedRoots: readonly string[] = ['C:\\work'], cwd?: string): Promise<Harness> {
  const session = new FakeSession()
  const ctx = new Context()
  cleanups.push(async () => { await ctx.fiber.dispose() })
  new FakeConnection(ctx, session)
  await ctx.plugin(EndpointFileSystem, {
    allowedRoots: [...allowedRoots],
    ...cwd === undefined ? {} : { cwd },
  })
  return { ctx, fs: ctx.fs as EndpointFileSystem, session }
}

/**
 * Render one request field for a diagnostic.
 * @param value - JSON field value.
 * @returns its text.
 */
function fieldText(value: JsonValue | undefined): string {
  return typeof value === 'string' ? value : JSON.stringify(value) ?? 'undefined'
}

/**
 * Answer a resolve request with the request path as its own canonical target.
 * @param request - recorded request.
 * @returns the success answer.
 */
function resolveEcho(request: EndpointCallRequest): EndpointCallAnswer {
  const path = fieldText(request.path)
  return { ok: true, value: { target: { targetKey: path, displayPath: path } } }
}

describe('endpoint filesystem', () => {
  it('resolves through the helper and authorizes the canonical target', async () => {
    const { fs, session } = await harness()
    session.handler = (request) => {
      if (request.op === FS_OP_RESOLVE) {
        if (request.path === 'C:\\work') return resolveEcho(request)
        return { ok: true, value: { target: { targetKey: 'C:\\work\\src\\a.ts', displayPath: 'C:\\work\\src\\a.ts' } } }
      }
      throw new Error(`unexpected ${fieldText(request.op)}`)
    }
    const target = await fs.resolve('C:\\work\\src\\a.ts')
    expect(target).toEqual({ targetKey: 'C:\\work\\src\\a.ts', displayPath: 'C:\\work\\src\\a.ts' })
    expect(fs.processPath(target)).toBe('C:\\work\\src\\a.ts')
    expect(fs.contains(await fs.resolve('C:\\work'), target)).toBe(true)
    expect(fs.fileUrl(target)).toBe('file:///C:/work/src/a.ts')
    expect(session.requests).toHaveLength(3)
    expect(session.requests.every(request => request.op === FS_OP_RESOLVE)).toBe(true)
  })

  it('denies a canonical target outside every allowed root', async () => {
    const { fs, session } = await harness()
    session.handler = (request) => {
      if (request.path === 'C:\\work') return resolveEcho(request)
      return { ok: true, value: { target: { targetKey: 'C:\\Users\\other\\secret.txt', displayPath: 'C:\\Users\\other\\secret.txt' } } }
    }
    await expect(fs.resolve('..\\..\\Users\\other\\secret.txt', { cwd: 'C:\\work' }))
      .rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
  })

  it('compares allowed roots case-insensitively and on path boundaries', async () => {
    const { fs, session } = await harness()
    session.handler = (request) => {
      if (request.path === 'C:\\work') return resolveEcho(request)
      return { ok: true, value: { target: { targetKey: 'c:\\WORK2\\a.txt', displayPath: 'C:\\work2\\a.txt' } } }
    }
    await expect(fs.resolve('C:\\work2\\a.txt')).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    session.handler = (request) => {
      if (request.path === 'C:\\work') return resolveEcho(request)
      return { ok: true, value: { target: { targetKey: 'c:\\WORK\\a.txt', displayPath: 'C:\\work\\a.txt' } } }
    }
    await expect(fs.resolve('C:\\work\\a.txt')).resolves.toMatchObject({ targetKey: 'c:\\WORK\\a.txt' })
  })

  it('lstat authorizes the path and forwards the non-following probe', async () => {
    const { fs, session } = await harness()
    session.handler = (request) => {
      if (request.op === FS_OP_RESOLVE) return resolveEcho(request)
      if (request.op === FS_OP_LSTAT) {
        return { ok: true, value: { info: { version: 'v1', type: 'symlink', size: 4 } } }
      }
      throw new Error(`unexpected ${fieldText(request.op)}`)
    }
    await expect(fs.lstat('C:\\work\\link', { cwd: 'C:\\work' }))
      .resolves.toEqual({ version: 'v1', type: 'symlink', size: 4 })
    expect(session.requests).toHaveLength(3)
    expect(session.requests.at(-1)?.op).toBe(FS_OP_LSTAT)
  })

  it('converts stat, list, and text reads', async () => {
    const { fs, session } = await harness()
    const target = { targetKey: 'C:\\work\\a.txt', displayPath: 'C:\\work\\a.txt' }
    const resolved = await fs.resolve('C:\\work')
    session.handler = (request) => {
      if (request.op === FS_OP_STAT) return { ok: true, value: { info: { version: 'v1', type: 'file', size: 3 } } }
      if (request.op === FS_OP_LIST) {
        return {
          ok: true,
          value: {
            entries: [{ name: 'a.txt', type: 'file', target, version: 'v1', size: 3 }],
          },
        }
      }
      if (request.op === FS_OP_READ_TEXT) return { ok: true, value: { text: Buffer.from('hi\n', 'utf8').toString('base64') } }
      if (request.op === FS_OP_READ_BYTES) return { ok: true, value: { data: Buffer.from([1, 2, 3]).toString('base64') } }
      if (request.op === FS_OP_READ_RANGE) return { ok: true, value: { data: Buffer.from([2]).toString('base64') } }
      throw new Error(`unexpected ${fieldText(request.op)}`)
    }
    expect(await fs.stat(resolved)).toEqual({ version: 'v1', type: 'file', size: 3 })
    expect(await fs.listDir(resolved)).toEqual([{ name: 'a.txt', type: 'file', target, version: 'v1', size: 3 }])
    expect(await fs.readText(resolved)).toBe('hi\n')
    expect(await fs.readBytes(resolved, undefined, 4)).toEqual(Buffer.from([1, 2, 3]))
    expect(await fs.readByteRange(resolved, { offset: 1, length: 1 })).toEqual(Buffer.from([2]))
  })

  it('derives the normalized new content of a write and decodes the previous one', async () => {
    const { fs, session } = await harness()
    const target = await fs.resolve('C:\\work')
    session.handler = (request) => {
      if (request.op === FS_OP_WRITE) {
        expect(request.content).toBe(Buffer.from('a\r\nb', 'utf8').toString('base64'))
        return { ok: true, value: { operation: 'update', version: 'v2', before: Buffer.from('old', 'utf8').toString('base64') } }
      }
      throw new Error(`unexpected ${fieldText(request.op)}`)
    }
    const outcome = await fs.writeText(target, 'a\r\nb')
    expect(outcome).toEqual({ operation: 'update', version: 'v2', before: 'old', after: 'a\nb' })
  })

  it('maps edit, patch, delete, and move answers into seam outcomes', async () => {
    const { fs, session } = await harness()
    const target = await fs.resolve('C:\\work')
    const encode = (text: string): string => Buffer.from(text, 'utf8').toString('base64')
    session.handler = (request) => {
      if (request.op === FS_OP_EDIT || request.op === FS_OP_PATCH) {
        return { ok: true, value: { version: 'v2', before: encode('old'), after: encode('new') } }
      }
      if (request.op === FS_OP_DELETE) return { ok: true, value: { before: encode('gone') } }
      if (request.op === FS_OP_WRITE_BYTES) return { ok: true, value: { operation: 'create', version: 'v3' } }
      if (request.op === FS_OP_MOVE) {
        return {
          ok: true,
          value: {
            sourceBefore: encode('src'),
            destination: { operation: 'create', version: 'v4', before: null, after: encode('dst') },
            sourceDeleted: true,
          },
        }
      }
      throw new Error(`unexpected ${fieldText(request.op)}`)
    }
    expect(await fs.editText(target, { oldString: 'old', newString: 'new', replaceAll: false }))
      .toEqual({ version: 'v2', before: 'old', after: 'new' })
    expect(await fs.patchText(target, [])).toEqual({ version: 'v2', before: 'old', after: 'new' })
    expect(await fs.deleteFile(target)).toEqual({ before: 'gone' })
    expect(await fs.writeBytes(target, new Uint8Array([1]))).toEqual({ operation: 'create', version: 'v3' })
    expect(await fs.moveFile(target, { targetKey: FsTargetKey('C:\\work\\b'), displayPath: 'C:\\work\\b' }, {}))
      .toEqual({
        sourceBefore: 'src',
        destination: { operation: 'create', version: 'v4', before: null, after: 'dst' },
        sourceDeleted: true,
      })
  })

  it('translates helper failures by their stable code', async () => {
    const { fs, session } = await harness()
    const target = await fs.resolve('C:\\work')
    session.handler = () => ({ ok: false, code: 'FS_NOT_FOUND', message: 'missing' })
    await expect(fs.readText(target)).rejects.toMatchObject({ code: 'FS_NOT_FOUND', message: 'missing' })
    session.handler = () => ({ ok: false, code: 'SOMETHING_ELSE', message: 'odd' })
    await expect(fs.readText(target)).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    session.handler = () => ({ ok: false, code: undefined, message: 'unknown' })
    await expect(fs.readText(target)).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    session.handler = () => ({ ok: true, value: { text: 7 } })
    await expect(fs.readText(target)).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
  })

  it('reports caller cancellation as FS_ABORTED', async () => {
    const { fs, session } = await harness()
    const target = await fs.resolve('C:\\work')
    const controller = new AbortController()
    session.handler = (_request, signal) => new Promise<EndpointCallAnswer>((_resolve, reject) => {
      signal?.addEventListener('abort', () => {
        reject(new EndpointExecutionError('cancelled', 'ENDPOINT_CANCELLED'))
      }, { once: true })
    })
    const pending = fs.readText(target, controller.signal)
    controller.abort()
    await expect(pending).rejects.toBeInstanceOf(FsError)
    await expect(pending).rejects.toMatchObject({ code: 'FS_ABORTED' })
  })

  it('refuses a write larger than the endpoint carries before sending it', async () => {
    const { fs, session } = await harness()
    const target = await fs.resolve('C:\\work')
    const before = session.requests.length
    await expect(fs.writeText(target, 'a'.repeat(4 * 1024 * 1024 + 1))).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
    expect(session.requests).toHaveLength(before)
  })

  it('narrows an oversized whole-byte read bound to the endpoint cap', async () => {
    const { fs, session } = await harness()
    const target = await fs.resolve('C:\\work')
    session.handler = (request) => {
      if (request.op !== FS_OP_READ_BYTES) throw new Error(`unexpected ${fieldText(request.op)}`)
      return { ok: true, value: { data: Buffer.from([1]).toString('base64') } }
    }
    await expect(fs.readBytes(target, undefined, 64 * 1024 * 1024)).resolves.toEqual(Buffer.from([1]))
    expect(session.requests.at(-1)).toMatchObject({ op: FS_OP_READ_BYTES, maxBytes: 8 * 1024 * 1024 })
  })

  it('rejects configuration the provider cannot run with', async () => {
    const cases: Array<{ allowedRoots: string[]; cwd?: string }> = [
      { allowedRoots: [] },
      { allowedRoots: ['relative\\dir'] },
      { allowedRoots: ['/posix/root'] },
      { allowedRoots: ['C:\\work'], cwd: 'C:\\elsewhere' },
    ]
    for (const config of cases) {
      const ctx = new Context()
      cleanups.push(async () => { await ctx.fiber.dispose() })
      new FakeConnection(ctx, new FakeSession())
      await expect(ctx.plugin(EndpointFileSystem, config)).rejects.toThrow()
    }
  })

  it('defaults cwd to the first allowed root', async () => {
    const { fs, session } = await harness(['C:\\one', 'C:\\two'])
    session.handler = (request) => {
      if (request.op !== FS_OP_RESOLVE) throw new Error(`unexpected ${fieldText(request.op)}`)
      const path = fieldText(request.path)
      return {
        ok: true,
        value: { target: { targetKey: path.startsWith('C:\\') ? path : `C:\\one\\${path}`, displayPath: path } },
      }
    }
    await fs.resolve('file.txt')
    expect(session.requests.find(request => request.path === 'file.txt'))
      .toMatchObject({ op: FS_OP_RESOLVE, path: 'file.txt', cwd: 'C:\\one' })
  })
})

describe('endpoint filesystem optional paths', () => {
  it('reports absent metadata and metadata without a size', async () => {
    const { fs, session } = await harness()
    const target = await fs.resolve('C:\\work')
    session.handler = (request) => {
      if (request.op === FS_OP_RESOLVE) return resolveEcho(request)
      if (request.op === FS_OP_STAT || request.op === FS_OP_LSTAT) return { ok: true, value: { info: null } }
      throw new Error(`unexpected ${fieldText(request.op)}`)
    }
    await expect(fs.stat(target)).resolves.toBeUndefined()
    await expect(fs.lstat('C:\\work\\a.txt')).resolves.toBeUndefined()
    session.handler = (request) => {
      if (request.op === FS_OP_RESOLVE) return resolveEcho(request)
      if (request.op === FS_OP_STAT) return { ok: true, value: { info: { version: 'v1', type: 'file' } } }
      if (request.op === FS_OP_LSTAT) return { ok: true, value: { info: { version: 'v2', type: 'symlink' } } }
      throw new Error(`unexpected ${fieldText(request.op)}`)
    }
    await expect(fs.stat(target)).resolves.toEqual({ version: 'v1', type: 'file' })
    await expect(fs.lstat('C:\\work\\a.txt', { cwd: 'C:\\work' })).resolves.toEqual({ version: 'v2', type: 'symlink' })
  })

  it('lists entries without a version or size', async () => {
    const { fs, session } = await harness()
    const target = await fs.resolve('C:\\work')
    const child = { targetKey: 'C:\\work\\a.txt', displayPath: 'C:\\work\\a.txt' }
    session.handler = (request) => {
      if (request.op !== FS_OP_LIST) throw new Error(`unexpected ${fieldText(request.op)}`)
      return { ok: true, value: { entries: [{ name: 'a.txt', type: 'file', target: child }] } }
    }
    await expect(fs.listDir(target)).resolves.toEqual([{ name: 'a.txt', type: 'file', target: child }])
  })

  it('pulls a text stream to its end and closes it remotely', async () => {
    const { fs, session } = await harness()
    const target = await fs.resolve('C:\\work')
    const chunks = ['a', '', 'b']
    let next = 0
    session.handler = (request) => {
      if (request.op === FS_OP_STREAM_OPEN) return { ok: true, value: { stream: 5 } }
      if (request.op === FS_OP_STREAM_NEXT) {
        const chunk = chunks[next]
        next += 1
        return { ok: true, value: { done: next > chunks.length, data: Buffer.from(chunk ?? '', 'utf8').toString('base64') } }
      }
      if (request.op === FS_OP_STREAM_CLOSE) return { ok: true, value: {} }
      throw new Error(`unexpected ${fieldText(request.op)}`)
    }
    const collected: string[] = []
    for await (const chunk of await fs.streamText(target)) collected.push(chunk)
    expect(collected).toEqual(['a', 'b'])
    // A stream pulled to its end needs no close request.
    expect(session.requests.some(request => request.op === FS_OP_STREAM_CLOSE)).toBe(false)
  })

  it('reports an aborted text stream as FS_ABORTED', async () => {
    const { fs, session } = await harness()
    const target = await fs.resolve('C:\\work')
    session.handler = (request) => {
      if (request.op === FS_OP_STREAM_OPEN) return { ok: true, value: { stream: 9 } }
      if (request.op === FS_OP_STREAM_CLOSE) return { ok: true, value: {} }
      throw new Error(`unexpected ${fieldText(request.op)}`)
    }
    const controller = new AbortController()
    const iterator = (await fs.streamText(target, controller.signal))[Symbol.asyncIterator]()
    controller.abort()
    await expect(iterator.next()).rejects.toMatchObject({ code: 'FS_ABORTED' })
    expect(session.requests.some(request => request.op === FS_OP_STREAM_CLOSE)).toBe(true)
  })

  it('closes a text stream the consumer stops reading', async () => {
    const { fs, session } = await harness()
    const target = await fs.resolve('C:\\work')
    session.handler = (request) => {
      if (request.op === FS_OP_STREAM_OPEN) return { ok: true, value: { stream: 6 } }
      if (request.op === FS_OP_STREAM_NEXT) {
        return { ok: true, value: { done: false, data: Buffer.from('x').toString('base64') } }
      }
      if (request.op === FS_OP_STREAM_CLOSE) return { ok: true, value: {} }
      throw new Error(`unexpected ${fieldText(request.op)}`)
    }
    const iterator = (await fs.streamText(target))[Symbol.asyncIterator]()
    await iterator.next()
    await iterator.return?.()
    expect(session.requests.some(request => request.op === FS_OP_STREAM_CLOSE)).toBe(true)
  })

  it('sends both guarded write intents and reports a create without a previous text', async () => {
    const { fs, session } = await harness()
    const target = await fs.resolve('C:\\work')
    const expected: JsonValue[] = []
    session.handler = (request) => {
      if (request.op !== FS_OP_WRITE) throw new Error(`unexpected ${fieldText(request.op)}`)
      expected.push(request.expected ?? null)
      return { ok: true, value: { operation: 'create', version: 'v1', before: null } }
    }
    const first = await fs.writeText(target, 'one', { kind: 'createIfAbsent' })
    expect(first.before).toBeNull()
    await fs.writeText(target, 'two', { kind: 'replaceIfVersion', version: FsVersion('v0') })
    expect(expected).toEqual([
      { kind: 'createIfAbsent' },
      { kind: 'replaceIfVersion', version: 'v0' },
    ])
  })

  it('bounds byte writes and a byte window', async () => {
    const { fs, session } = await harness()
    const target = await fs.resolve('C:\\work')
    await expect(fs.writeBytes(target, new Uint8Array(MAX_FS_BYTES + 1))).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
    await expect(fs.readByteRange(target, { offset: 0, length: MAX_FS_BYTES + 1 }))
      .rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
    session.handler = (request) => {
      if (request.op === FS_OP_WRITE_BYTES) return { ok: true, value: { operation: 'update', version: 'v1' } }
      throw new Error(`unexpected ${fieldText(request.op)}`)
    }
    await expect(fs.writeBytes(target, new Uint8Array([1]), { kind: 'createIfAbsent' }))
      .resolves.toEqual({ operation: 'update', version: 'v1' })
  })

  it('bounds edit texts and forwards the version guard', async () => {
    const { fs, session } = await harness()
    const target = await fs.resolve('C:\\work')
    await expect(fs.editText(target, { oldString: 'a'.repeat(MAX_FS_TEXT_BYTES + 1), newString: 'b', replaceAll: false }))
      .rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
    session.handler = (request) => {
      if (request.op !== FS_OP_EDIT) throw new Error(`unexpected ${fieldText(request.op)}`)
      expect(request.expected).toEqual({ version: 'v0' })
      return { ok: true, value: { version: 'v1', before: Buffer.from('old').toString('base64'), after: Buffer.from('new').toString('base64') } }
    }
    await expect(fs.editText(target, { oldString: 'old', newString: 'new', replaceAll: true }, { version: FsVersion('v0') }))
      .resolves.toMatchObject({ version: 'v1' })
  })

  it('forwards the patch guard and the delete guard', async () => {
    const { fs, session } = await harness()
    const target = await fs.resolve('C:\\work')
    const seen: JsonValue[] = []
    session.handler = (request) => {
      if (request.op === FS_OP_PATCH) {
        seen.push(request.expected ?? null)
        return { ok: true, value: { version: 'v1', before: Buffer.from('a').toString('base64'), after: Buffer.from('b').toString('base64') } }
      }
      if (request.op === FS_OP_DELETE) {
        seen.push(request.expected ?? null)
        return { ok: true, value: { before: null } }
      }
      throw new Error(`unexpected ${fieldText(request.op)}`)
    }
    await fs.patchText(target, [], { version: FsVersion('v0') })
    await expect(fs.deleteFile(target, { version: FsVersion('v0') })).resolves.toEqual({ before: null })
    expect(seen).toEqual([{ version: 'v0' }, { version: 'v0' }])
  })

  it('rejects a move onto itself', async () => {
    const { fs } = await harness()
    const target = await fs.resolve('C:\\work')
    await expect(fs.moveFile(target, { targetKey: FsTargetKey('C:\\work'), displayPath: 'C:\\work' }, {}))
      .rejects.toMatchObject({ code: 'FS_SAME_TARGET' })
  })

  it('forwards move hunks and both guards, and maps a retained source', async () => {
    const { fs, session } = await harness()
    const source = await fs.resolve('C:\\work')
    const destination = { targetKey: FsTargetKey('C:\\work\\b.txt'), displayPath: 'C:\\work\\b.txt' }
    let options: JsonValue = null
    session.handler = (request) => {
      if (request.op !== FS_OP_MOVE) throw new Error(`unexpected ${fieldText(request.op)}`)
      options = request.options ?? null
      return {
        ok: true,
        value: {
          sourceBefore: null,
          destination: { operation: 'create', version: 'v1', before: null, after: Buffer.from('after').toString('base64') },
          sourceDeleted: false,
          sourceFailure: { code: 'FS_PERMISSION_DENIED', message: 'denied' },
        },
      }
    }
    const outcome = await fs.moveFile(source, destination, {
      hunks: [{ lineNumber: 1, oldLines: ['a'], newLines: ['b'], isEndOfFile: false }],
      expectedSource: { version: FsVersion('s1') },
      expectedDestination: { kind: 'createIfAbsent' },
    })
    expect(outcome).toMatchObject({
      sourceBefore: null,
      sourceDeleted: false,
      sourceFailure: { code: 'FS_PERMISSION_DENIED' },
    })
    expect(options).toMatchObject({
      hunks: [{ lineNumber: 1 }],
      expectedSource: { version: 's1' },
      expectedDestination: { kind: 'createIfAbsent' },
    })
  })

  it('maps an unknown retained-source failure code to FS_IO_ERROR', async () => {
    const { fs, session } = await harness()
    const source = await fs.resolve('C:\\work')
    const destination = { targetKey: FsTargetKey('C:\\work\\b.txt'), displayPath: 'C:\\work\\b.txt' }
    session.handler = (request) => {
      if (request.op !== FS_OP_MOVE) throw new Error(`unexpected ${fieldText(request.op)}`)
      return {
        ok: true,
        value: {
          sourceBefore: null,
          destination: { operation: 'update', version: 'v1', before: null, after: Buffer.from('after').toString('base64') },
          sourceDeleted: false,
          sourceFailure: { code: 'SOMETHING_ELSE', message: 'odd' },
        },
      }
    }
    const outcome = await fs.moveFile(source, destination, {})
    expect(outcome.sourceDeleted).toBe(false)
    if (!outcome.sourceDeleted) expect(outcome.sourceFailure.code).toBe('FS_IO_ERROR')
  })

  it('retries canonical roots after a failed resolution', async () => {
    const { fs, session } = await harness()
    let attempts = 0
    session.handler = (request) => {
      if (request.path === 'C:\\work') {
        attempts += 1
        if (attempts === 1) return { ok: false, code: 'FS_IO_ERROR', message: 'down' }
        return resolveEcho(request)
      }
      return resolveEcho(request)
    }
    await expect(fs.resolve('C:\\work\\a.txt')).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    await expect(fs.resolve('C:\\work\\a.txt')).resolves.toMatchObject({ targetKey: 'C:\\work\\a.txt' })
    expect(attempts).toBe(2)
  })

  it('maps a connection failure and a cancelled connection', async () => {
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    class RejectingConnection extends EndpointConnection {
      constructor() {
        super(ctx, { host: '127.0.0.1', port: 1, secret: '00'.repeat(32), connectTimeoutMs: 1_000 })
      }

      override connect(): Promise<EndpointSessionApi> {
        return Promise.reject(new EndpointExecutionError('endpoint is down', 'ENDPOINT_CLOSED'))
      }
    }
    new RejectingConnection()
    await ctx.plugin(EndpointFileSystem, { allowedRoots: ['C:\\work'] })
    const fs = ctx.fs as EndpointFileSystem
    await expect(fs.resolve('C:\\work\\a.txt')).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    const controller = new AbortController()
    controller.abort()
    await expect(fs.resolve('C:\\work\\a.txt', { signal: controller.signal })).rejects.toMatchObject({ code: 'FS_ABORTED' })
  })

  it('refuses a request whose encoded body exceeds the frame budget', async () => {
    const { fs } = await harness()
    const target = await fs.resolve('C:\\work')
    const hunk = { lineNumber: 1, oldLines: ['a'], newLines: ['b'.repeat(17 * 1024 * 1024)], isEndOfFile: false }
    await expect(fs.patchText(target, [hunk])).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
  })
})

describe('endpoint filesystem remaining branches', () => {
  it('passes a cancellation signal through lstat', async () => {
    const { fs, session } = await harness()
    session.handler = request => request.op === FS_OP_RESOLVE
      ? resolveEcho(request)
      : { ok: true, value: { info: null } }
    const controller = new AbortController()
    await expect(fs.lstat('C:\\work\\a.txt', { cwd: 'C:\\work' }, controller.signal)).resolves.toBeUndefined()
  })

  it('keeps the previous destination text of a move', async () => {
    const { fs, session } = await harness()
    const source = await fs.resolve('C:\\work')
    const destination = { targetKey: FsTargetKey('C:\\work\\b.txt'), displayPath: 'C:\\work\\b.txt' }
    session.handler = (request) => {
      if (request.op !== FS_OP_MOVE) throw new Error(`unexpected ${fieldText(request.op)}`)
      return {
        ok: true,
        value: {
          sourceBefore: Buffer.from('src').toString('base64'),
          destination: { operation: 'update', version: 'v1', before: Buffer.from('old').toString('base64'), after: Buffer.from('new').toString('base64') },
          sourceDeleted: true,
        },
      }
    }
    const outcome = await fs.moveFile(source, destination, {})
    expect(outcome).toMatchObject({ destination: { before: 'old', after: 'new' }, sourceBefore: 'src' })
  })

  it('swallows a rejected close for a stream the connection no longer serves', async () => {
    const { ctx, fs, session } = await harness()
    const target = await fs.resolve('C:\\work')
    session.handler = (request) => {
      if (request.op === FS_OP_STREAM_OPEN) return { ok: true, value: { stream: 8 } }
      if (request.op === FS_OP_STREAM_NEXT) return { ok: true, value: { done: false, data: Buffer.from('x').toString('base64') } }
      if (request.op === FS_OP_STREAM_CLOSE) throw new Error('connection is gone')
      throw new Error(`unexpected ${fieldText(request.op)}`)
    }
    const iterator = (await fs.streamText(target))[Symbol.asyncIterator]()
    await iterator.next()
    await ctx.fiber.dispose()
    expect(session.requests.some(request => request.op === FS_OP_STREAM_CLOSE)).toBe(true)
  })

  it('closes a stream the provider still owns when it unloads', async () => {
    const { ctx, fs, session } = await harness()
    const target = await fs.resolve('C:\\work')
    session.handler = (request) => {
      if (request.op === FS_OP_STREAM_OPEN) return { ok: true, value: { stream: 7 } }
      if (request.op === FS_OP_STREAM_NEXT) return { ok: true, value: { done: false, data: Buffer.from('x').toString('base64') } }
      if (request.op === FS_OP_STREAM_CLOSE) return { ok: true, value: {} }
      throw new Error(`unexpected ${fieldText(request.op)}`)
    }
    const iterator = (await fs.streamText(target))[Symbol.asyncIterator]()
    await iterator.next()
    await ctx.fiber.dispose()
    expect(session.requests.some(request => request.op === FS_OP_STREAM_CLOSE)).toBe(true)
  })

  it.each([
    ['an ordinary error', new Error('boom')],
    ['a non-error value', 'boom'],
  ])('maps %s from the connection to FS_IO_ERROR', async (_label, failure) => {
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    class FailingConnection extends EndpointConnection {
      constructor() {
        super(ctx, { host: '127.0.0.1', port: 1, secret: '00'.repeat(32), connectTimeoutMs: 1_000 })
      }

      override connect(): Promise<EndpointSessionApi> {
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the hostile value is the subject.
        return Promise.reject(failure)
      }
    }
    new FailingConnection()
    await ctx.plugin(EndpointFileSystem, { allowedRoots: ['C:\\work'] })
    await expect((ctx.fs as EndpointFileSystem).resolve('C:\\work\\a.txt')).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
  })

  it('maps an endpoint cancellation from the connection to FS_ABORTED', async () => {
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    class CancelledConnection extends EndpointConnection {
      constructor() {
        super(ctx, { host: '127.0.0.1', port: 1, secret: '00'.repeat(32), connectTimeoutMs: 1_000 })
      }

      override connect(): Promise<EndpointSessionApi> {
        return Promise.reject(new EndpointExecutionError('cancelled', 'ENDPOINT_CANCELLED'))
      }
    }
    new CancelledConnection()
    await ctx.plugin(EndpointFileSystem, { allowedRoots: ['C:\\work'] })
    await expect((ctx.fs as EndpointFileSystem).resolve('C:\\work\\a.txt')).rejects.toMatchObject({ code: 'FS_ABORTED' })
  })

  it('carries a patch hunk context onto the wire', async () => {
    const { fs, session } = await harness()
    const target = await fs.resolve('C:\\work')
    let sent: JsonValue = null
    session.handler = (request) => {
      if (request.op !== FS_OP_PATCH) throw new Error(`unexpected ${fieldText(request.op)}`)
      sent = request.hunks ?? null
      return { ok: true, value: { version: 'v1', before: Buffer.from('a').toString('base64'), after: Buffer.from('b').toString('base64') } }
    }
    await fs.patchText(target, [{ lineNumber: 1, context: 'anchor', oldLines: ['a'], newLines: ['b'], isEndOfFile: false }])
    expect(sent).toEqual([{ lineNumber: 1, context: 'anchor', oldLines: ['a'], newLines: ['b'], isEndOfFile: false }])
  })
})
