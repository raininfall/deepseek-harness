/** Remote-root listing and creation plus local delegation for the endpoint browse backend. */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { FS_OP_LIST, FS_OP_MKDIR, FS_OP_RESOLVE } from '@deepseek-ai/dsh-fs-endpoint/wire'
import { DirectoryPickerError } from '@deepseek-ai/dsh-host-directory-picker'
import type { DirectoryPickerErrorCode } from '@deepseek-ai/dsh-host-directory-picker'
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
    root?: EndpointCallAnswer
    rootSendError?: unknown
    list?: EndpointCallAnswer
    mkdir?: EndpointCallAnswer
    mkdirSendError?: unknown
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
              if (answers.rootSendError !== undefined) throw answers.rootSendError
              return answers.root ?? { ok: true, value: { target: target(requested) } }
            }
            return answers.resolve
          }
          if (request.op === FS_OP_MKDIR) {
            if (answers.mkdirSendError !== undefined) throw answers.mkdirSendError
            return answers.mkdir ?? { ok: true, value: {} }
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

/**
 * Await one expected picker failure and check its seam code and message.
 * @param run - promise expected to reject.
 * @param code - expected failure code.
 * @param message - text the failure message must contain.
 * @throws Error when the call succeeds or rejects with another error type.
 */
async function expectPickerFailure(run: Promise<unknown>, code: DirectoryPickerErrorCode, message: string): Promise<void> {
  try {
    await run
  } catch (error) {
    if (!(error instanceof DirectoryPickerError)) throw error
    expect(error.code).toBe(code)
    expect(error.message).toContain(message)
    return
  }
  throw new Error(`expected the directory picker to fail with ${code}`)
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

  it('reuses the canonical roots across operations', async () => {
    const calls: EndpointCallRequest[] = []
    const { capability } = await mount({
      resolve: { ok: true, value: { target: target('C:\\projects\\foo') } },
      list: listed([]),
      calls,
    })

    await capability.list('C:\\projects\\foo')
    await capability.list('C:\\projects\\foo')

    expect(calls.filter(call => call.op === FS_OP_RESOLVE && call.path === 'C:\\projects')).toHaveLength(1)
  })

  it('reports an unresolvable root and retries the resolution on the next operation', async () => {
    const calls: EndpointCallRequest[] = []
    const { capability } = await mount({
      resolve: { ok: true, value: { target: target('C:\\projects\\foo') } },
      root: { ok: false, code: 'FS_IO_ERROR', message: 'root gone' },
      calls,
    })

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expectPickerFailure(capability.list('C:\\projects\\foo'), 'directory-unreadable', 'root gone')
    }
    expect(calls.filter(call => call.op === FS_OP_RESOLVE && call.path === 'C:\\projects')).toHaveLength(2)
  })

  it('reports a root resolution transport failure', async () => {
    const { capability } = await mount({
      resolve: { ok: true, value: { target: target('C:\\projects\\foo') } },
      rootSendError: new Error('channel closed'),
    })
    await expectPickerFailure(
      capability.list('C:\\projects\\foo'),
      'directory-unreadable',
      "cannot read 'C:\\projects'",
    )
  })

  it('refuses a resolution that leaves every configured root', async () => {
    const calls: EndpointCallRequest[] = []
    const { capability } = await mount({
      resolve: { ok: true, value: { target: target('C:\\Users\\79019') } },
      calls,
    })

    await expectPickerFailure(capability.list('C:\\projects\\link'), 'directory-unreadable', 'outside every configured remote root')
    expect(calls.map(call => call.op)).toEqual([FS_OP_RESOLVE, FS_OP_RESOLVE])
  })

  it('refuses a junction whose canonical target leaves every configured root', async () => {
    const { capability } = await mount({
      resolve: { ok: true, value: { target: { targetKey: 'c:/outside/secret', displayPath: 'C:\\projects\\link' } } },
    })

    await expectPickerFailure(capability.list('C:\\projects\\link'), 'directory-unreadable', 'outside every configured remote root')
  })

  it('reports a failed resolution and a failed listing as unreadable', async () => {
    const failedResolve = await mount({ resolve: { ok: false, code: 'FS_IO_ERROR', message: 'no such directory' } })
    await expectPickerFailure(failedResolve.capability.list('C:\\projects\\foo'), 'directory-unreadable', 'no such directory')

    const failedList = await mount({
      resolve: { ok: true, value: { target: target('C:\\projects\\foo') } },
      list: { ok: false, code: 'FS_IO_ERROR', message: 'listing denied' },
    })
    await expectPickerFailure(failedList.capability.list('C:\\projects\\foo'), 'directory-unreadable', 'listing denied')
  })

  it('maps a connection or send failure to the unreadable vocabulary', async () => {
    const refused = await mount({ resolve: { ok: false, code: undefined, message: '' } }, {})
    expect(refused.capability.kind).toBe('browse')

    const unreachable = await mount({ resolve: { ok: false, code: undefined, message: '' }, connectError: 'boom' })
    await expectPickerFailure(unreachable.capability.list('C:\\projects'), 'directory-unreadable', 'boom')

    const sendFailure = await mount({ resolve: { ok: false, code: undefined, message: '' }, callError: new Error('channel closed') })
    await expectPickerFailure(sendFailure.capability.list('C:\\projects'), 'directory-unreadable', 'channel closed')
  })

  it('surfaces the caller abort reason instead of a listing failure', async () => {
    const controller = new AbortController()
    const reason = new Error('departed')
    controller.abort(reason)
    const { capability } = await mount({ resolve: { ok: false, code: undefined, message: '' }, callError: new Error('aborted') })
    await expect(capability.list('C:\\projects', controller.signal)).rejects.toBe(reason)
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

describe('remote creation', () => {
  it('creates one child under a remote root and returns the resolved target', async () => {
    const calls: EndpointCallRequest[] = []
    const { capability } = await mount({
      resolve: { ok: true, value: { target: target('C:\\Projects\\foo\\child') } },
      calls,
    })

    await expect(capability.createDirectory('C:\\projects\\foo', 'child')).resolves.toBe('C:\\Projects\\foo\\child')
    expect(calls.at(-1)).toMatchObject({ op: FS_OP_MKDIR, target: target('C:\\Projects\\foo\\child') })
    expect(calls.filter(call => call.op === FS_OP_MKDIR)).toHaveLength(1)
    expect(calls.some(call => call.op === FS_OP_RESOLVE && call.path === 'C:\\projects\\foo\\child')).toBe(true)
  })

  it('creates under a root that resolves to a different canonical spelling', async () => {
    const calls: EndpointCallRequest[] = []
    const { capability } = await mount({
      root: { ok: true, value: { target: target('C:\\real\\projects') } },
      resolve: { ok: true, value: { target: target('C:\\real\\projects\\child') } },
      calls,
    })

    await expect(capability.createDirectory('C:\\projects', 'child')).resolves.toBe('C:\\real\\projects\\child')
    expect(calls.at(-1)).toMatchObject({ op: FS_OP_MKDIR, target: target('C:\\real\\projects\\child') })
  })

  it('refuses a name that is not one path segment without a request', async () => {
    const calls: EndpointCallRequest[] = []
    const { capability } = await mount({
      resolve: { ok: true, value: { target: target('C:\\projects\\foo\\child') } },
      calls,
    })

    for (const name of ['', '  ', '.', '..', 'a/b', 'a\\b']) {
      await expectPickerFailure(
        capability.createDirectory('C:\\projects\\foo', name),
        'directory-create-failed',
        'is not a single path segment',
      )
    }
    expect(calls).toEqual([])
  })

  it('reports an existing child as directory-exists', async () => {
    const { capability } = await mount({
      resolve: { ok: true, value: { target: target('C:\\projects\\foo\\child') } },
      mkdir: {
        ok: false,
        code: 'FS_ALREADY_EXISTS',
        message: 'cannot create "C:\\projects\\foo\\child": it already exists',
      },
    })

    await expectPickerFailure(capability.createDirectory('C:\\projects\\foo', 'child'), 'directory-exists', 'already exists')
  })

  it('reports a failed resolution and a failed creation', async () => {
    const failedResolve = await mount({ resolve: { ok: false, code: 'FS_IO_ERROR', message: 'no such parent' } })
    await expectPickerFailure(
      failedResolve.capability.createDirectory('C:\\projects\\foo', 'child'),
      'directory-create-failed',
      'no such parent',
    )

    const failedCreate = await mount({
      resolve: { ok: true, value: { target: target('C:\\projects\\foo\\child') } },
      mkdir: { ok: false, code: 'FS_NOT_FOUND', message: 'parent vanished' },
    })
    await expectPickerFailure(
      failedCreate.capability.createDirectory('C:\\projects\\foo', 'child'),
      'directory-create-failed',
      'parent vanished',
    )
  })

  it('refuses a creation whose resolved target leaves every configured root', async () => {
    const calls: EndpointCallRequest[] = []
    const { capability } = await mount({
      resolve: { ok: true, value: { target: target('C:\\Users\\79019\\child') } },
      calls,
    })
    await expectPickerFailure(
      capability.createDirectory('C:\\projects\\foo', 'child'),
      'directory-create-failed',
      'outside every configured remote root',
    )
    expect(calls.map(call => call.op)).toEqual([FS_OP_RESOLVE, FS_OP_RESOLVE])
  })

  it('reports an unresolvable root as a creation failure', async () => {
    const { capability } = await mount({
      resolve: { ok: true, value: { target: target('C:\\projects\\foo\\child') } },
      root: { ok: false, code: 'FS_IO_ERROR', message: 'root gone' },
    })
    await expectPickerFailure(
      capability.createDirectory('C:\\projects\\foo', 'child'),
      'directory-create-failed',
      'root gone',
    )
  })

  it('reports a malformed creation answer as an unconfirmed creation', async () => {
    const { capability } = await mount({
      resolve: { ok: true, value: { target: target('C:\\projects\\foo\\child') } },
      mkdir: { ok: true, value: { unexpected: 'field' } },
    })
    await expectPickerFailure(
      capability.createDirectory('C:\\projects\\foo', 'child'),
      'directory-create-failed',
      'malformed answer',
    )
  })

  it('reports a connection or pre-send failure as a definite creation failure', async () => {
    const unreachable = await mount({ resolve: { ok: false, code: undefined, message: '' }, connectError: 'boom' })
    await expectPickerFailure(
      unreachable.capability.createDirectory('C:\\projects\\foo', 'child'),
      'directory-create-failed',
      'boom',
    )

    const sendFailure = await mount({ resolve: { ok: false, code: undefined, message: '' }, callError: new Error('channel closed') })
    await expectPickerFailure(
      sendFailure.capability.createDirectory('C:\\projects\\foo', 'child'),
      'directory-create-failed',
      'channel closed',
    )
  })

  it('reports a lost creation answer as an unconfirmed creation', async () => {
    const { capability } = await mount({
      resolve: { ok: true, value: { target: target('C:\\projects\\foo\\child') } },
      mkdirSendError: new Error('channel closed'),
    })
    await expectPickerFailure(
      capability.createDirectory('C:\\projects\\foo', 'child'),
      'directory-create-failed',
      "cannot confirm creation of 'C:\\projects\\foo\\child'",
    )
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
