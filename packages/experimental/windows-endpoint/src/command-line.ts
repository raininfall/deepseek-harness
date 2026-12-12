/**
 * Host-side command-line composition for the endpoint wire.
 *
 * The helper splits a finished command line with the rules `CommandLineToArgvW` applies (see
 * `splitCommandLine`), so every host provider joins the argument vector it wants with those same
 * rules: a token containing a space, a tab, or a quote is wrapped and its backslashes and quotes
 * are escaped. Quoting stays host-owned because the same argument vector reaches the child.
 * @module @deepseek-ai/dsh-windows-endpoint/command-line
 */

/** Characters that force a token to be quoted; the splitter separates tokens on space and tab only. */
const QUOTING_CHARACTER = /[\t "]/

/**
 * Quote one argument so the Windows command-line splitter recovers it unchanged.
 *
 * An argument with no space, tab, or quote is passed through verbatim; every other argument is
 * wrapped in quotes, a quote inside it is escaped with a backslash, and the backslash run before a
 * quote or the closing quote is doubled so the splitter reads it as literal text.
 * @param argument - one argument value.
 * @returns the command-line text for that argument.
 */
export function quoteWindowsArgument(argument: string): string {
  if (argument.length > 0 && !QUOTING_CHARACTER.test(argument)) return argument
  let quoted = '"'
  let backslashes = 0
  for (const character of argument) {
    if (character === '\\') {
      backslashes += 1
      continue
    }
    if (character === '"') {
      quoted += `${'\\'.repeat(backslashes * 2 + 1)}"`
      backslashes = 0
      continue
    }
    quoted += `${'\\'.repeat(backslashes)}${character}`
    backslashes = 0
  }
  return `${quoted}${'\\'.repeat(backslashes * 2)}"`
}

/**
 * Join one argument vector into a finished Windows command line.
 * @param argv - executable and arguments, in order; `argv[0]` is the program.
 * @returns the line the helper splits back into the same vector.
 */
export function windowsCommandLine(argv: readonly string[]): string {
  return argv.map(argument => quoteWindowsArgument(argument)).join(' ')
}
