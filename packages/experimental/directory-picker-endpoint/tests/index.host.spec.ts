/** Remote-root listing and local delegation of the endpoint browse backend. */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { FS_OP_LIST, FS_OP_RESOLVE } from '@deepseek-ai/dsh-fs-endpoint/wire'
import type { EndpointCallAnswer, EndpointCallRequest } from '@deepseek-ai/dsh-windows-endpoint'
import { afterEach, describe, expect, it } from 'vitest'
import EndpointDirectoryPicker from '../src/index.ts'

const roots = ['C:\\projects']

/** One wire target for the remote fixtures. */
function target(displayPath: string) {
  return { targetKey: displayPath.replace(/\\/gu, '/').toLowerCase(), displayPath }
}

/** A listing answer carrying the supplied entries. */
function listed(entries: Array<{ name: string; type: 'directory' | 'file' }>): EndpointCallAnswer {
  return {
    ok: true,
    value: {
      entries: entries.map(entry => ({
        name: entry.name,
        type: entry.type,
        target: target(`C:\\projects\\foo\\${entry.name}`),
      })),
    },
  }
}

const contexts: Context[] = []
const tempDirs: string[] = []

/**
 * Mount the provider over a fake endpoint that answers by request op.
 * @param answers - per-op answers, optional failures, and the recorded calls.
 * @param config - remote roots and listing bound.
 * @returns the mounted context and its browse capability.
 */
async function mount(
  answers: {
    resolve: EndpointCallAnswer
    list?: EndpointCallAnswer
    calls?: EndpointCallRequest[]
    connectError?: unknown
    callError?: unknown
  },
  config: { remoteRoots?: string[]; maxEntries?: number } = {},
) {
  const ctx = new Context()
  contexts.push(ctx)
  const calls = answers.calls ?? []
  const rootPaths = config.remoteRoots ?? roots
  ctx.provide('endpoint', {
    connect: async () => {
      if (answers.connectError !== undefined) throw answers.connectError
      return {
        call: async (request: EndpointCallRequest) => {
          calls.push(request)
          if (answers.callError !== undefined) throw answers.callError
          if (request.op === FS_OP_RESOLVE) {
            // Resolve a configured root to its own canonical spelling; every other path uses the
            // fixture's resolve answer so a junction target can point anywhere.
            const requested = request.path
            if (typeof requested === 'string' && rootPaths.includes(requested)) {
              return { ok: true, value: { target: target(requested) } }
            }
            return answers.resolve
          }
          return answers.list
        },
      }
    },
  } as never)
  await ctx.plugin(EndpointDirectoryPicker, {
    remoteRoots: config.remoteRoots ?? roots,
    maxEntries: config.maxEntries ?? 1000,
  })
  const capability = ctx.directoryPicker.capability()
  if (capability.kind !== 'browse') throw new Error('expected the browse capability')
  return { ctx, capability }
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('remote listing', () => {
  it('lists a remote root level, keeps child directories, and bounds the level', async () => {
    const calls: EndpointCallRequest[] = []
    const { capability } = await mount({
      resolve: { ok: true, value: { target: target('C:\\projects\\foo') } },
      list: listed([
        { name: 'beta', type: 'directory' },
        { name: 'alpha.txt', type: 'file' },
        { name: 'alpha', type: 'directory' },
        { name: '.git', type: 'directory' },
      ]),
      calls,
    }, { maxEntries: 2 })

    const listing = await capability.list('C:\\projects\\foo')

    expect(calls.map(call => call.op)).toEqual([FS_OP_RESOLVE, FS_OP_RESOLVE, FS_OP_LIST])
    expect(listing).toEqual({
      path: 'C:\\projects\\foo',
      home: 'C:\\projects',
      crumbs: [
        { name: 'C:\\', path: 'C:\\', hidden: false },
        { name: 'projects', path: 'C:\\projects', hidden: false },
        { name: 'foo', path: 'C:\\projects\\foo', hidden: false },
      ],
      entries: [
        { name: '.git', path: 'C:\\projects\\foo\\.git', hidden: true },
        { name: 'alpha', path: 'C:\\projects\\foo\\alpha', hidden: false },
      ],
      truncated: true,
    })
  })

  it('refuses a resolution that leaves every configured root', async () => {
    const calls: EndpointCallRequest[] = []
    const { capability } = await mount({
      resolve: { ok: true, value: { target: target('C:\\Users\\79019') } },
      calls,
    })

    await expect(capability.list('C:\\projects\\link')).rejects.toMatchObject({
      code: 'directory-unreadable',
      message: expect.stringContaining('outside every configured remote root'),
    })
    expect(calls.map(call => call.op)).toEqual([FS_OP_RESOLVE, FS_OP_RESOLVE])
  })

  it('refuses a junction whose canonical target leaves every configured root', async () => {
    const { capability } = await mount({
      resolve: { ok: true, value: { target: { targetKey: 'c:/outside/secret', displayPath: 'C:\\projects\\link' } } },
    })

    await expect(capability.list('C:\\projects\\link')).rejects.toMatchObject({
      code: 'directory-unreadable',
      message: expect.stringContaining('outside every configured remote root'),
    })
  })

  it('reports a failed resolution and a failed listing as unreadable', async () => {
    const failedResolve = await mount({ resolve: { ok: false, code: 'FS_IO_ERROR', message: 'no such directory' } })
    await expect(failedResolve.capability.list('C:\\projects\\foo')).rejects.toMatchObject({
      code: 'directory-unreadable',
      message: expect.stringContaining('no such directory'),
    })

    const failedList = await mount({
      resolve: { ok: true, value: { target: target('C:\\projects\\foo') } },
      list: { ok: false, code: 'FS_IO_ERROR', message: 'listing denied' },
    })
    await expect(failedList.capability.list('C:\\projects\\foo')).rejects.toMatchObject({
      code: 'directory-unreadable',
      message: expect.stringContaining('listing denied'),
    })
  })

  it('maps a connection or send failure to the unreadable vocabulary', async () => {
    const refused = await mount({ resolve: { ok: false, code: undefined, message: '' } }, {})
    expect(refused.capability.kind).toBe('browse')

    const unreachable = await mount({ resolve: { ok: false, code: undefined, message: '' }, connectError: 'boom' })
    await expect(unreachable.capability.list('C:\\projects')).rejects.toMatchObject({
      code: 'directory-unreadable',
      message: expect.stringContaining('boom'),
    })

    const sendFailure = await mount({ resolve: { ok: false, code: undefined, message: '' }, callError: new Error('channel closed') })
    await expect(sendFailure.capability.list('C:\\projects')).rejects.toMatchObject({
      code: 'directory-unreadable',
      message: expect.stringContaining('channel closed'),
    })
  })

  it('surfaces the caller abort reason instead of a listing failure', async () => {
    const controller = new AbortController()
    const reason = new Error('departed')
    controller.abort(reason)
    const { capability } = await mount({ resolve: { ok: false, code: undefined, message: '' }, callError: new Error('aborted') })
    await expect(capability.list('C:\\projects', controller.signal)).rejects.toBe(reason)
  })

  it('refuses child creation under a remote root', async () => {
    const { capability } = await mount({ resolve: { ok: false, code: undefined, message: '' } })
    await expect(capability.createDirectory('C:\\projects\\foo', 'child')).rejects.toMatchObject({
      code: 'directory-create-failed',
      message: expect.stringContaining('no create-directory operation'),
    })
  })

  it('rejects a configuration without a usable remote root', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    ctx.provide('endpoint', { connect: async () => ({ call: async () => ({ ok: false, code: undefined, message: '' }) }) } as never)
    await expect(ctx.plugin(EndpointDirectoryPicker, { remoteRoots: [], maxEntries: 10 }))
      .rejects.toThrow('remoteRoots must name at least one directory')
    const invalid = new Context()
    contexts.push(invalid)
    invalid.provide('endpoint', { connect: async () => ({ call: async () => ({ ok: false, code: undefined, message: '' }) }) } as never)
    await expect(invalid.plugin(EndpointDirectoryPicker, { remoteRoots: ['/posix'], maxEntries: 10 }))
      .rejects.toThrow('is not a fully qualified Windows directory')
  })
})

describe('local delegation', () => {
  it('lists a host directory through the built-in primitives', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-picker-endpoint-'))
    tempDirs.push(dir)
    await mkdir(join(dir, 'child'))
    const { capability } = await mount({ resolve: { ok: false, code: undefined, message: '' } })

    const listing = await capability.list(dir)

    expect(listing.path).toBe(dir)
    expect(listing.home).toBe(homedir())
    expect(listing.entries.map(entry => entry.name)).toEqual(['child'])
  })

  it('lists the host home directory when no path is supplied', async () => {
    const { capability } = await mount({ resolve: { ok: false, code: undefined, message: '' } })
    const listing = await capability.list()
    expect(listing.path).toBe(homedir())
  })

  it('refuses a Windows path outside every remote root through the local fence', async () => {
    const { capability } = await mount({ resolve: { ok: false, code: undefined, message: '' } })
    await expect(capability.list('C:\\other')).rejects.toMatchObject({ code: 'directory-unreadable' })
  })

  it('creates a directory on the host', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-picker-endpoint-'))
    tempDirs.push(dir)
    const { capability } = await mount({ resolve: { ok: false, code: undefined, message: '' } })
    await expect(capability.createDirectory(dir, 'created')).resolves.toBe(join(dir, 'created'))
  })
})
