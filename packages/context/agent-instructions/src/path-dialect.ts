/**
 * Path arithmetic for the directory a Session's tool calls target.
 *
 * A remote Session's directory keeps its own spelling, so a Windows workspace needs
 * Windows joins, parents, and relatives while a POSIX workspace needs POSIX ones.
 *
 * @module @deepseek-ai/dsh-agent-instructions/path-dialect
 */

import { posix, win32 } from 'node:path'
import { isWindowsAbsolutePath } from '@deepseek-ai/dsh-util-workspace-path'

/** The `node:path` API for one directory's spelling. */
export type SessionPathApi = typeof posix

/**
 * Select the path arithmetic that matches a directory's own spelling.
 * @param directory - the Session working directory or another path in its dialect.
 * @returns the Windows API for a drive or UNC spelling, the POSIX API otherwise.
 */
export function pathApiFor(directory: string): SessionPathApi {
  return isWindowsAbsolutePath(directory) ? win32 : posix
}
