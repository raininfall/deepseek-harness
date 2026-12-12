// A filesystem provider standing in for a preset's isolated execution world.
// Import-free so the Loader can resolve it through Node's ESM resolver.
export const name = 'realm-fs'

export function apply(ctx) {
  ctx.provide('fs', { world: 'realm' })
}
