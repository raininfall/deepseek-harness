/**
 * Windows command-line composition for the endpoint.
 *
 * The helper splits a finished command line with the rules `CommandLineToArgvW` applies, so the host
 * joins the argument vector it wants with those same rules; the quoting functions live beside that
 * splitter in `@deepseek-ai/dsh-windows-endpoint`. The flags, encoding preamble, and terminal
 * overrides are imported from `@deepseek-ai/dsh-pwsh-local`, so a local run and an endpoint run
 * compose the same invocation.
 * @module @deepseek-ai/dsh-pwsh-endpoint/command-line
 */
import { ENCODING_PREAMBLE } from '@deepseek-ai/dsh-pwsh-local'

/** Flags that pin one non-interactive, profile-free PowerShell run, matching the local executor. */
const PWSH_FLAGS = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command'] as const

/**
 * The argument vector of one PowerShell run, identical to the local executor's.
 * @param executable - pwsh executable path on the execution machine, or a bare program name.
 * @param command - PowerShell command text the model supplied.
 * @returns the argv to send, with the UTF-8 output preamble ahead of the command.
 */
export function pwshArgv(executable: string, command: string): string[] {
  return [executable, ...PWSH_FLAGS, `${ENCODING_PREAMBLE}${command}`]
}
