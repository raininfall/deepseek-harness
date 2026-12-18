/** Shell execution facts carried by settled tool-result metadata. */

/** Where a recorded shell command ran. */
export type RecordedExecutionLocation = 'host' | 'remote'

/**
 * The execution facts the shell tools record in their result metadata.
 * Old or malformed metadata yields no facts, so the row renders without
 * execution tags.
 */
export interface RecordedExecution {
  /** Where the command ran, when the result recorded a location. */
  readonly location?: RecordedExecutionLocation
  /** The sandbox mode the command ran under, when a sandboxing executor handled it. */
  readonly sandboxMode?: string
}

/**
 * Read the shell execution facts from opaque persisted result metadata.
 * @param meta - tool-owned result metadata from the Session log.
 * @returns the validated facts, or undefined when the metadata carries none.
 */
export function recordedExecution(meta: unknown): RecordedExecution | undefined {
  if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) return undefined
  const record = meta as Record<string, unknown>
  const location = record.location === 'host' || record.location === 'remote' ? record.location : undefined
  const sandbox = record.sandbox
  const mode = sandbox !== null && typeof sandbox === 'object' && !Array.isArray(sandbox)
    ? (sandbox as Record<string, unknown>).mode
    : undefined
  const sandboxMode = typeof mode === 'string' && mode !== '' ? mode : undefined
  if (location === undefined && sandboxMode === undefined) return undefined
  return {
    ...location !== undefined ? { location } : {},
    ...sandboxMode !== undefined ? { sandboxMode } : {},
  }
}
