/**
 * Filesystem primitives over the real TLS endpoint: the shared connection service authenticates the
 * channel, the helper extension runs the shipping local provider, and the request/response family
 * crosses the wire. The provider's allowed roots are host policy and are exercised in the provider
 * suite; this suite pins the wire half end to end.
 */
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { EndpointConnection } from '@deepseek-ai/dsh-endpoint'
import {
  attachEndpointHelper,
  listenEndpointServer,
  type EndpointServer,
} from '@deepseek-ai/dsh-windows-endpoint'
import { createFileSystemExtension } from '../src/helper.ts'
import {
  FS_OP_LIST,
  FS_OP_MKDIR,
  FS_OP_READ_TEXT,
  FS_OP_RESOLVE,
  listResponseSchema,
  mkdirResponseSchema,
  readTextResponseSchema,
  resolveResponseSchema,
} from '../src/wire.ts'

/** Secret every test connection uses. */
const TEST_SECRET = '12'.repeat(32)

const cleanups: Array<() => Promise<void>> = []
const directories: string[] = []

afterEach(async () => {
  const owned = cleanups.splice(0)
  for (const cleanup of owned.reverse()) await cleanup()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe('endpoint filesystem over TLS', () => {
  it('resolves, lists, reads, and creates through the shared connection', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-fs-endpoint-tls-'))
    directories.push(directory)
    writeFileSync(join(directory, 'a.txt'), 'remote\n')
    const server: EndpointServer = await listenEndpointServer({
      secret: TEST_SECRET,
      onConnection: (channel) => {
        attachEndpointHelper({ channel, extensions: [createFileSystemExtension()] })
      },
    })
    cleanups.push(async () => { await server.close() })
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await ctx.plugin(EndpointConnection, {
      host: '127.0.0.1',
      port: server.port,
      secret: TEST_SECRET,
    })
    const session = await ctx.endpoint.connect()
    const answer = await session.call({ op: FS_OP_RESOLVE, path: directory })
    if (!answer.ok) throw new Error(`resolve failed: ${answer.message}`)
    const resolved = resolveResponseSchema.parse(answer.value).target
    expect(resolved.targetKey).toBe(realpathSync(directory))
    const listedAnswer = await session.call({ op: FS_OP_LIST, target: resolved })
    if (!listedAnswer.ok) throw new Error(`list failed: ${listedAnswer.message}`)
    const listed = listResponseSchema.parse(listedAnswer.value)
    expect(listed.entries.map(entry => entry.name)).toEqual(['a.txt'])
    const fileAnswer = await session.call({
      op: FS_OP_RESOLVE,
      path: join(directory, 'a.txt'),
    })
    if (!fileAnswer.ok) throw new Error(`resolve failed: ${fileAnswer.message}`)
    const file = resolveResponseSchema.parse(fileAnswer.value).target
    const textAnswer = await session.call({ op: FS_OP_READ_TEXT, target: file })
    if (!textAnswer.ok) throw new Error(`read failed: ${textAnswer.message}`)
    const text = readTextResponseSchema.parse(textAnswer.value)
    expect(Buffer.from(text.text, 'base64').toString('utf8')).toBe('remote\n')
    const childAnswer = await session.call({ op: FS_OP_RESOLVE, path: join(directory, 'created') })
    if (!childAnswer.ok) throw new Error(`resolve failed: ${childAnswer.message}`)
    const child = resolveResponseSchema.parse(childAnswer.value).target
    const mkdirAnswer = await session.call({ op: FS_OP_MKDIR, target: child })
    if (!mkdirAnswer.ok) throw new Error(`mkdir failed: ${mkdirAnswer.message}`)
    expect(mkdirResponseSchema.parse(mkdirAnswer.value)).toEqual({})
    expect(statSync(join(directory, 'created')).isDirectory()).toBe(true)
    const repeated = await session.call({ op: FS_OP_MKDIR, target: child })
    if (repeated.ok) throw new Error('the second creation succeeded')
    expect(repeated.code).toBe('FS_ALREADY_EXISTS')
  })
})
