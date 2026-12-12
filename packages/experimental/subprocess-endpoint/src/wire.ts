/**
 * Subprocess request payloads carried over the Windows execution endpoint.
 *
 * The process primitives (`spawn`, `read-stream`, `kill`) already cross the wire; this family carries
 * the remaining facts the `ctx.subprocess` seam needs from the machine that owns the processes: an
 * executable lookup in that machine's `PATH`, and the shell-selection facts of its execution world.
 * Both are request/response frames beside the primitives, answered by the extension the deployment
 * attaches to each channel.
 * @module @deepseek-ai/dsh-subprocess-endpoint/wire
 */
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { z } from 'zod'

/** Wire `op` of an executable lookup in the helper's execution world. */
export const SUBPROCESS_OP_RESOLVE_EXECUTABLE = 'subprocess.resolve-executable'

/** Wire `op` of the helper's shell-selection facts. */
export const SUBPROCESS_OP_ENVIRONMENT = 'subprocess.environment'

/** Every request `op` this family owns. */
export const SUBPROCESS_OPS: ReadonlySet<string> = new Set([
  SUBPROCESS_OP_RESOLVE_EXECUTABLE,
  SUBPROCESS_OP_ENVIRONMENT,
])

/** One executable lookup. */
const resolveExecutableRequestSchema = z.object({
  id: z.number().int().positive(),
  op: z.literal(SUBPROCESS_OP_RESOLVE_EXECUTABLE),
  command: z.string().min(1),
  env: z.record(z.string(), z.string()).optional(),
}).strict()

/** One shell-selection fact request. */
const environmentRequestSchema = z.object({
  id: z.number().int().positive(),
  op: z.literal(SUBPROCESS_OP_ENVIRONMENT),
}).strict()

/** Every request this family serves. */
const requestSchema = z.discriminatedUnion('op', [resolveExecutableRequestSchema, environmentRequestSchema])

/** One parsed request of this family. */
export type SubprocessRequest = z.infer<typeof requestSchema>

/** The helper's answer to one executable lookup. */
export const resolvedExecutableSchema = z.object({ path: z.string().min(1) }).strict()

/** The helper's shell-selection facts. */
export const environmentFactsSchema = z.object({
  platform: z.enum(['posix', 'windows']),
  defaultShell: z.string().min(1).optional(),
}).strict()

/**
 * Parse the body of one request frame this family owns.
 * @param payload - JSON body of the request frame.
 * @returns the validated request.
 * @throws ZodError when the payload is not a request this family serves.
 */
export function parseSubprocessRequest(payload: JsonValue): SubprocessRequest {
  return requestSchema.parse(payload)
}
