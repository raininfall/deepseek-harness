/**
 * Adaptive directory picker, Host face. The plugin resolves the host's
 * situation once at boot (remote-authority trust, bind host, SSH launch,
 * display session, chooser binary), mounts the matching backend as an
 * ordinary Loader entry in the in-memory root tree, and advertises the
 * resolved kind to every rendered page. Its browser face
 * (`exports["./client"]`, discovered through the package.json `dsh.client`
 * declaration) reads that advertisement and fills the workspace directory
 * flows with the matching surface Factory; both picking surfaces are always
 * registered in the browser independently of this plugin.
 * @module @deepseek-ai/dsh-host-directory-picker-auto
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
// Empty type imports carry the `connection`, `loader`, and `webServer` Context
// merges for the reads below.
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { launchedThroughSsh, launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import { DIRECTORY_PICKER_BACKEND_KEY, type DirectoryPickerAdvertisement } from './advertisement.ts'
import { canExecute, hasLinuxChooserBinary } from './probe.ts'
import type { DirectoryPickerBackendKind } from './resolve.ts'
import { resolveDirectoryPickerBackend } from './resolve.ts'

export { canExecute, hasLinuxChooserBinary } from './probe.ts'
export type { DirectoryPickerBackendKind, DirectoryPickerEnv, DirectoryPickerHostFacts } from './resolve.ts'
export { resolveDirectoryPickerBackend } from './resolve.ts'

/** Cordis plugin name. */
export const name = 'directory-picker-auto'
/**
 * Required services: HTTP deployment settings (`webServer`), the Connection
 * trust policy (`connection`), and the entry tree the backend mounts into
 * (`loader`).
 */
export const inject = ['webServer', 'connection', 'loader']

/**
 * Host backend package per resolved kind — fixed composition vocabulary, not a
 * tunable. Exported because the reference is a runtime string the static
 * config gate cannot see in a yml row: `verify-cordis-config` requires every
 * app composing this chooser to declare both values as dependencies.
 */
export interface Config {
  /**
   * Interaction to serve instead of resolving one from the host facts. A deployment that serves a
   * remote directory world sets `browse` so its own browse backend is mounted on every host.
   */
  kind?: DirectoryPickerBackendKind
  /**
   * Entry mounted for the browse interaction. Absent mounts the built-in browse backend; a
   * deployment that serves remote roots names the package that routes them, with that package's
   * own configuration.
   */
  browseBackend?: {
    /** Cordis entry name mounted for the browse interaction. */
    name: string
    /** Configuration handed to the mounted entry; the backend validates its own fields. */
    config?: unknown
  }
}

/** Validated plugin configuration; both fields default to host-fact resolution. */
export const Config: z<Config> = z.object({
  kind: z.union([z.const('native'), z.const('browse')]).description('Interaction to serve instead of resolving one from the host facts.'),
  browseBackend: z.object({
    name: z.string().description('Cordis entry name mounted for the browse interaction.'),
    config: z.any().description('Configuration handed to the mounted entry.'),
  }).description('Entry mounted for the browse interaction; absent mounts the built-in browse backend.'),
})

/** Package name of each directory-picker interaction the resolver can mount. */
export const BACKEND_PACKAGES: Record<DirectoryPickerBackendKind, string> = {
  native: '@deepseek-ai/dsh-host-directory-picker-native',
  browse: '@deepseek-ai/dsh-host-directory-picker-browse',
}

/**
 * Resolve the interaction from one boot-time sample, advertise it to every
 * rendered page, and mount its backend as a Loader entry. The effect's
 * disposer removes the entry and joins its fiber's teardown, so unloading
 * this plugin returns only after the backend (and its dependents) quiesced.
 * Browser-side surface registration is not tied to this fiber: both surfaces
 * are always registered Factory providers.
 * @param ctx - cordis context carrying the injected services.
 * @param config - optional interaction and browse-backend overrides.
 */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  const backend = config.kind ?? resolveDirectoryPickerBackend({
    bindHost: ctx.webServer.host,
    allowsRemoteAuthorities: ctx.connection.allowsRemoteAuthorities,
    platform: process.platform,
    ssh: launchedThroughSsh(launchEnvironmentOf(ctx)),
    env: process.env,
    linuxChooser: hasLinuxChooserBinary(process.env.PATH, canExecute),
  })

  // The advertisement is a structured index-injection row: it travels with
  // every rendered page, so the browser face reads it synchronously at
  // activation without a request. It does not wait for the backend to mount.
  const advertisement: DirectoryPickerAdvertisement = { kind: backend }
  ctx.on('webserver/index-inject', (table) => {
    table.push({ kind: 'global', name: DIRECTORY_PICKER_BACKEND_KEY, value: advertisement })
  })

  await ctx.effect(async () => {
    // Root-tree create: the Loader root is in-memory (commit() is a no-op), so
    // the mounted backend row can never be persisted back into a config file.
    const name = backend === 'browse'
      ? config.browseBackend?.name ?? BACKEND_PACKAGES.browse
      : BACKEND_PACKAGES.native
    const entryConfig = backend === 'browse' ? config.browseBackend?.config : undefined
    const id = await ctx.loader.create(entryConfig === undefined ? { name } : { name, config: entryConfig })
    try {
      const entry = ctx.loader.resolve(id)
      if (entry.fiber === undefined) throw new Error(`directory-picker-auto: failed to load ${name}`)
      await entry.fiber.await()
    } catch (cause) {
      // Setup owns the entries it created until it returns the disposer: leaving
      // the backend mounted would make a retry collide with its own
      // directoryPicker registration.
      const disposal = ctx.loader.store[id]?.fiber?.dispose()
      ctx.loader.remove(id)
      await disposal
      throw cause
    }
    return async () => {
      // Tree teardown (group.stop) can have removed the entry already; nothing
      // is left to unmount or await then.
      const entry = ctx.loader.store[id]
      if (entry === undefined) return
      const disposal = entry.fiber?.dispose()
      ctx.loader.remove(id)
      await disposal
    }
  }, 'directory-picker-auto: backend entry')
}
