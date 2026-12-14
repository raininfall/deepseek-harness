/**
 * Endpoint browse backend booted through the Loader: the real endpoint service, a real TLS helper,
 * and real Windows files. The remote world is a temporary directory on the Windows runner, so the
 * Windows-only suite is the composition the deployment actually serves.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import EndpointConnection from '@deepseek-ai/dsh-endpoint'
import { createFileSystemExtension } from '@deepseek-ai/dsh-fs-endpoint/helper'
import {
  attachEndpointHelper, listenEndpointServer, type EndpointServer,
} from '@deepseek-ai/dsh-windows-endpoint'
import { afterEach, describe, expect, it } from 'vitest'
import EndpointDirectoryPicker from '../src/index.ts'

/** Secret the test channel uses. */
const SECRET = '5c'.repeat(32)

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

// The picker's remote path rules are Windows rules; a POSIX helper would resolve the same
// spelling as one literal relative name instead of a directory tree.
describe.runIf(process.platform === 'win32')('endpoint browse backend through the Loader', () => {
  it('lists and creates over the composed endpoint service', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-picker-loader-'))
    cleanups.push(async () => { await rm(directory, { recursive: true, force: true }) })
    const root = join(directory, 'projects')
    await mkdir(root)
    const server: EndpointServer = await listenEndpointServer({
      secret: SECRET,
      onConnection: (channel) => {
        attachEndpointHelper({ channel, extensions: [createFileSystemExtension({ cwd: directory })] })
      },
    })
    cleanups.push(async () => { await server.close() })
    const configPath = join(directory, 'composition.yml')
    await writeFile(configPath, [
      '- id: endpoint',
      '  name: cordis:endpoint',
      '  config:',
      '    host: 127.0.0.1',
      `    port: ${server.port}`,
      `    secret: ${SECRET}`,
      '- id: picker',
      '  name: cordis:picker',
      '  config:',
      `    remoteRoots: [${JSON.stringify(root)}]`,
      '',
    ].join('\n'))
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    ctx.baseUrl = `${pathToFileURL(directory).href}/`
    await ctx.plugin(Loader)
    Object.assign(ctx.loader.builtins, { include: Include, endpoint: EndpointConnection, picker: EndpointDirectoryPicker })
    await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
    await ctx.loader.await()
    const entry = [...ctx.loader.entries()].find(candidate => candidate.options.id === 'picker')
    if (entry?.fiber === undefined) throw new Error('Loader did not activate the endpoint browse backend')
    await entry.fiber.await()

    const capability = ctx.directoryPicker.capability()
    if (capability.kind !== 'browse') throw new Error('expected the browse capability')
    expect((await capability.list(root)).entries).toEqual([])
    await expect(capability.createDirectory(root, 'created')).resolves.toBe(join(root, 'created'))
    expect((await capability.list(root)).entries.map(child => child.name)).toEqual(['created'])
  })
})
