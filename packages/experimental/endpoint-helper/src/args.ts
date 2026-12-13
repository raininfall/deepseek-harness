/**
 * Command-line parsing for `dsh-endpoint-helper`.
 *
 * The parser is a pure function of the argument vector so the bin can print usage and exit codes
 * without binding a port first. It accepts both `--flag value` and `--flag=value`, rejects
 * everything it does not document, and reports the problem it found rather than a generic usage
 * line.
 * @module @deepseek-ai/dsh-endpoint-helper/args
 */
import { HarnessError } from '@deepseek-ai/dsh-error'
import { defaultSecretPath } from './secret.ts'
import { DEFAULT_SERVICE_TASK_NAME, taskNameProblem } from './service.ts'

/** TCP port the helper listens on when `--port` is absent. */
export const DEFAULT_HELPER_PORT = 3082

/** Interface the helper binds when `--bind` is absent; loopback keeps it off the network. */
export const DEFAULT_HELPER_BIND = '127.0.0.1'

/** Largest TCP port a listener can bind. */
const MAX_TCP_PORT = 65535

/** Failure classes command-line parsing reports. */
export type HelperArgumentErrorCode =
  | 'UNEXPECTED_ARGUMENT'
  | 'UNKNOWN_OPTION'
  | 'MISSING_VALUE'
  | 'EMPTY_VALUE'
  | 'INVALID_PORT'
  | 'UNEXPECTED_VALUE'
  | 'CONFLICTING_OPTIONS'
  | 'INVALID_TASK_NAME'

/** A command-line usage failure that names the offending option or value. */
export class HelperArgumentError extends HarnessError {
  /** Stable failure class callers route on rather than parsing the message. */
  declare readonly code: HelperArgumentErrorCode
}

/** The settings one command line selects. */
export interface HelperArguments {
  /** TCP port to listen on; 1 through 65535. */
  readonly port: number
  /** Interface to bind. */
  readonly bind: string
  /** Secret file to read or create. */
  readonly secretFile: string
  /** Print the secret and exit without listening. */
  readonly showSecret: boolean
  /** Scheduled-task action to perform instead of listening; undefined starts the listener. */
  readonly serviceAction: HelperServiceAction | undefined
  /** Scheduled-task name the service actions create or delete. */
  readonly serviceTaskName: string
  /** Print the usage text and exit. */
  readonly help: boolean
}

/** The two supervised modes the command offers. */
export type HelperServiceAction = 'install' | 'uninstall'

/**
 * Parse one `dsh-endpoint-helper` command line.
 * @param argv - arguments after the executable, without the script path.
 * @returns the selected settings, with the documented defaults for omitted options.
 * @throws HelperArgumentError when an option is unknown, a value is missing or empty, a positional
 *   argument appears, or the port is not an integer between 1 and 65535.
 */
export function parseHelperArgs(argv: readonly string[]): HelperArguments {
  let port = DEFAULT_HELPER_PORT
  let bind = DEFAULT_HELPER_BIND
  let secretFile = defaultSecretPath()
  let showSecret = false
  let serviceAction: HelperServiceAction | undefined
  let serviceTaskName = DEFAULT_SERVICE_TASK_NAME
  let serviceTaskNameGiven = false
  let help = false

  const selectAction = (action: HelperServiceAction, option: string): void => {
    if (serviceAction !== undefined) {
      throw new HelperArgumentError(
        `${option} cannot combine with ${serviceAction === 'install' ? '--install-service' : '--uninstall-service'}`,
        'CONFLICTING_OPTIONS',
      )
    }
    serviceAction = action
  }

  for (let index = 0; index < argv.length; index += 1) {
    /* v8 ignore next -- the loop condition guarantees an element at every index */
    const token = argv[index] ?? ''
    if (!token.startsWith('--')) {
      throw new HelperArgumentError(`unexpected argument ${JSON.stringify(token)}`, 'UNEXPECTED_ARGUMENT')
    }
    const separator = token.indexOf('=')
    const option = separator < 0 ? token : token.slice(0, separator)
    const inline = separator < 0 ? undefined : token.slice(separator + 1)

    const value = (): string => {
      if (inline !== undefined) {
        if (inline.length === 0) {
          throw new HelperArgumentError(`${option} requires a non-empty value`, 'EMPTY_VALUE')
        }
        return inline
      }
      const next = argv[index + 1]
      // A following option token means the value is absent; treating it as the value would
      // silently bind an address named after the next flag.
      if (next === undefined || next.startsWith('--')) {
        throw new HelperArgumentError(`${option} requires a value`, 'MISSING_VALUE')
      }
      if (next.length === 0) {
        throw new HelperArgumentError(`${option} requires a non-empty value`, 'EMPTY_VALUE')
      }
      index += 1
      return next
    }

    const noValue = (): void => {
      if (inline !== undefined) {
        throw new HelperArgumentError(`${option} takes no value`, 'UNEXPECTED_VALUE')
      }
    }

    switch (option) {
      case '--port':
        port = parsePort(value())
        break
      case '--bind':
        bind = value()
        break
      case '--secret-file':
        secretFile = value()
        break
      case '--show-secret':
        noValue()
        showSecret = true
        break
      case '--install-service':
        noValue()
        selectAction('install', option)
        break
      case '--uninstall-service':
        noValue()
        selectAction('uninstall', option)
        break
      case '--service-task-name':
        serviceTaskName = value()
        serviceTaskNameGiven = true
        break
      case '--help':
        noValue()
        help = true
        break
      default:
        throw new HelperArgumentError(`unknown option ${option}; run with --help to see the accepted options`, 'UNKNOWN_OPTION')
    }
  }

  if (serviceAction === undefined && serviceTaskNameGiven) {
    throw new HelperArgumentError(
      '--service-task-name requires --install-service or --uninstall-service',
      'CONFLICTING_OPTIONS',
    )
  }
  if (serviceAction !== undefined) {
    if (showSecret) {
      throw new HelperArgumentError(
        '--show-secret cannot combine with --install-service or --uninstall-service',
        'CONFLICTING_OPTIONS',
      )
    }
    const problem = taskNameProblem(serviceTaskName)
    if (problem !== undefined) throw new HelperArgumentError(problem, 'INVALID_TASK_NAME')
  }

  return { port, bind, secretFile, showSecret, serviceAction, serviceTaskName, help }
}

/**
 * Read one TCP port option value.
 * @param value - option text as written.
 * @returns the port number.
 * @throws HelperArgumentError when the text is not a decimal integer between 1 and 65535.
 */
function parsePort(value: string): number {
  if (!/^[0-9]+$/.test(value)) {
    throw new HelperArgumentError(`--port must be an integer from 1 to 65535, received ${JSON.stringify(value)}`, 'INVALID_PORT')
  }
  const port = Number(value)
  if (port < 1 || port > MAX_TCP_PORT) {
    throw new HelperArgumentError(`--port must be an integer from 1 to 65535, received ${JSON.stringify(value)}`, 'INVALID_PORT')
  }
  return port
}

/**
 * Render the command's usage text.
 * @returns the complete help text, ending with a newline.
 */
export function helperUsage(): string {
  return `dsh-endpoint-helper — serve the Windows execution endpoint for one Harness host

Usage:
  dsh-endpoint-helper [--port <n>] [--bind <addr>] [--secret-file <path>] [--show-secret] [--help]
  dsh-endpoint-helper --install-service [--service-task-name <name>] [listener options]
  dsh-endpoint-helper --uninstall-service [--service-task-name <name>]

Options:
  --port <n>            TCP port to listen on; defaults to 3082
  --bind <addr>         Interface to bind; defaults to 127.0.0.1, so the helper stays off the network
  --secret-file <path>  Secret file to read or create; defaults to <dsh home>/endpoint/secret
  --show-secret         Print the secret and exit without listening
  --install-service     Register a scheduled task that starts this helper every five minutes, then
                        exit without listening
  --uninstall-service   Delete that scheduled task and exit without listening
  --service-task-name   Task name the service options create or delete; defaults to
                        ${DEFAULT_SERVICE_TASK_NAME}
  --help                Print this help and exit

The helper prints "secret file: <path>" at startup and a one-time "generated secret: <secret>" line
when it created the file. Put that value into the host's @deepseek-ai/dsh-endpoint configuration as
"secret". The first run restricts the secret file to the deploying account.

--install-service creates the secret first, because the task runs without a console, and prints the
generated value for the host configuration. The task runs as the installing account through an
interactive token, holds no stored credentials, and needs no elevation to register. It starts the
helper every five minutes and ignores a start while one is already running, so a helper that
exited comes back within five minutes and two helpers never share the port. It runs only inside the
installing account's session, so it stops when that account logs off.
`
}
