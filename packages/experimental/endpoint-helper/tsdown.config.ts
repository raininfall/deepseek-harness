import { readFileSync } from 'node:fs'
import { defineConfig } from 'tsdown'
// The stage-3 decorators other workspace packages use must be lowered while bundling their source.
import { decoratorPlugin } from '../../typert/generator/lib/types/tsdown-plugin.js'

const { name, version } = JSON.parse(readFileSync(new URL('package.json', import.meta.url), 'utf8')) as { name: string; version: string }
const { engines } = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { engines: { node: string } }
const binBanner = `// ${name} ${JSON.stringify({ version, node: engines.node })}`

const shared = { outDir: 'lib', format: ['esm'], platform: 'node', target: 'es2024', fixedExtension: false, dts: false, clean: false } as const

export default defineConfig([
  { ...shared, entry: { index: 'lib/types/index.js' } },
  // The bin is copied alone to the Windows machine, so it bundles every dependency except Koffi.
  // Koffi stays external because its native binary belongs to the machine that installs it: the
  // bundled windows-endpoint helper loads it through createRequire, and the bundled fs-local
  // Windows ACL path imports it by name, which `external` keeps as a runtime import.
  {
    ...shared,
    entry: { bin: 'lib/types/bin.js' },
    noExternal: [/.*/],
    external: ['koffi'],
    plugins: [decoratorPlugin()],
    outputOptions: { inlineDynamicImports: true, banner: binBanner },
  },
])
