// A preset tool that reports which filesystem its own registration context reaches.
// Import-free so the Loader can resolve it through Node's ESM resolver.
export const name = 'realm-tool'
export const inject = ['tools']

export function apply(ctx) {
  ctx.effect(() => ctx.tools.register({
    name: 'realm_probe',
    description: 'fixture tool reporting the filesystem of its registration realm',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    execute: () => Promise.resolve(ctx.get('fs')?.world ?? 'host'),
  }))
}
