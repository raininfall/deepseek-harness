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
import {
  DEFAULT_REVERSE_SSH_PROGRAM,
  DEFAULT_REVERSE_SSH_REMOTE_BIND,
  DEFAULT_REVERSE_SSH_RETRY_MS,
  type ReverseSshTunnelOptions,
} from './reverse-ssh.ts'
import { defaultSecretPath } from './secret.ts'
import { DEFAULT_SERVICE_TASK_NAME, taskNameProblem } from './service.ts'

/** TCP port the helper listens on when `--port` is absent. */
export const DEFAULT_HELPER_PORT = 3082

/** Interface the helper binds when `--bind` is absent; loopback keeps it off the network. */
export const DEFAULT_HELPER_BIND = '127.0.0.1'

/** Largest TCP port a listener can bind. */
const MAX_TCP_PORT = 65535

/** Largest delay Node's timer accepts without overflow. */
const MAX_TIMER_DELAY_MS = 2_147_483_647

/** Failure classes command-line parsing reports. */
export type HelperArgumentErrorCode =
  | 'UNEXPECTED_ARGUMENT'
  | 'UNKNOWN_OPTION'
  | 'MISSING_VALUE'
  | 'EMPTY_VALUE'
  | 'INVALID_PORT'
  | 'INVALID_RETRY_DELAY'
  | 'INVALID_REVERSE_SSH_HOST'
  | 'INCOMPLETE_REVERSE_SSH'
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
  /** Reverse SSH tunnel settings; undefined starts no tunnel. */
  readonly reverseSsh: ReverseSshTunnelOptions | undefined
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
  let reverseSshHost: string | undefined
  let reverseSshPort: number | undefined
  let reverseSshUser: string | undefined
  let reverseSshIdentityFile: string | undefined
  let reverseSshProgram = DEFAULT_REVERSE_SSH_PROGRAM
  let reverseSshRemoteBind = DEFAULT_REVERSE_SSH_REMOTE_BIND
  let reverseSshRemotePort: number | undefined
  let reverseSshRetryMs = DEFAULT_REVERSE_SSH_RETRY_MS
  let reverseSshOptionSeen: string | undefined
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
        port = parsePort(value(), option)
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
      case '--reverse-ssh-host': {
        const host = value()
        if (host.startsWith('-') || /\s/u.test(host)) {
          throw new HelperArgumentError(
            `--reverse-ssh-host must not start with "-" or contain whitespace, received ${JSON.stringify(host)}`,
            'INVALID_REVERSE_SSH_HOST',
          )
        }
        reverseSshHost = host
        reverseSshOptionSeen = option
        break
      }
      case '--reverse-ssh-port':
        reverseSshPort = parsePort(value(), option)
        reverseSshOptionSeen = option
        break
      case '--reverse-ssh-user':
        reverseSshUser = value()
        reverseSshOptionSeen = option
        break
      case '--reverse-ssh-identity-file':
        reverseSshIdentityFile = value()
        reverseSshOptionSeen = option
        break
      case '--reverse-ssh-program':
        reverseSshProgram = value()
        reverseSshOptionSeen = option
        break
      case '--reverse-ssh-remote-bind':
        reverseSshRemoteBind = value()
        reverseSshOptionSeen = option
        break
      case '--reverse-ssh-remote-port':
        reverseSshRemotePort = parsePort(value(), option)
        reverseSshOptionSeen = option
        break
      case '--reverse-ssh-retry-ms':
        reverseSshRetryMs = parseRetryDelay(value())
        reverseSshOptionSeen = option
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
  if (reverseSshHost === undefined && reverseSshOptionSeen !== undefined) {
    throw new HelperArgumentError(
      `${reverseSshOptionSeen} requires --reverse-ssh-host`,
      'INCOMPLETE_REVERSE_SSH',
    )
  }
  if (reverseSshHost !== undefined && reverseSshRemotePort === undefined) {
    throw new HelperArgumentError(
      '--reverse-ssh-host requires --reverse-ssh-remote-port',
      'INCOMPLETE_REVERSE_SSH',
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

  const reverseSsh: ReverseSshTunnelOptions | undefined =
    reverseSshHost === undefined || reverseSshRemotePort === undefined
      ? undefined
      : {
        program: reverseSshProgram,
        host: reverseSshHost,
        ...(reverseSshPort === undefined ? {} : { port: reverseSshPort }),
        ...(reverseSshUser === undefined ? {} : { user: reverseSshUser }),
        ...(reverseSshIdentityFile === undefined ? {} : { identityFile: reverseSshIdentityFile }),
        remoteBind: reverseSshRemoteBind,
        remotePort: reverseSshRemotePort,
        retryDelayMs: reverseSshRetryMs,
      }
  return { port, bind, secretFile, showSecret, serviceAction, serviceTaskName, reverseSsh, help }
}

/**
 * Read one TCP port option value.
 * @param value - option text as written.
 * @param option - option name to report.
 * @returns the port number.
 * @throws HelperArgumentError when the text is not a decimal integer between 1 and 65535.
 */
function parsePort(value: string, option: string): number {
  if (!/^[0-9]+$/.test(value)) {
    throw new HelperArgumentError(`${option} must be an integer from 1 to 65535, received ${JSON.stringify(value)}`, 'INVALID_PORT')
  }
  const port = Number(value)
  if (port < 1 || port > MAX_TCP_PORT) {
    throw new HelperArgumentError(`${option} must be an integer from 1 to 65535, received ${JSON.stringify(value)}`, 'INVALID_PORT')
  }
  return port
}

/**
 * Read one retry-delay option value.
 * @param value - option text as written.
 * @returns the delay in milliseconds.
 * @throws HelperArgumentError when the text is not a decimal integer from 1 through Node's timer limit.
 */
function parseRetryDelay(value: string): number {
  if (!/^[0-9]+$/.test(value)) {
    throw new HelperArgumentError(
      `--reverse-ssh-retry-ms must be an integer from 1 to ${String(MAX_TIMER_DELAY_MS)}, received ${JSON.stringify(value)}`,
      'INVALID_RETRY_DELAY',
    )
  }
  const delay = Number(value)
  if (delay < 1 || delay > MAX_TIMER_DELAY_MS) {
    throw new HelperArgumentError(
      `--reverse-ssh-retry-ms must be an integer from 1 to ${String(MAX_TIMER_DELAY_MS)}, received ${JSON.stringify(value)}`,
      'INVALID_RETRY_DELAY',
    )
  }
  return delay
}

/**
 * Render the command's usage text.
 * @returns the complete help text, ending with a newline.
 */
export function helperUsage(): string {
  return `dsh-endpoint-helper — serve the Windows execution endpoint for one Harness host

Usage:
  dsh-endpoint-helper [--port <n>] [--bind <addr>] [--secret-file <path>] [--show-secret]
                      [reverse SSH options] [--help]
  dsh-endpoint-helper --install-service [--service-task-name <name>] [listener options]
  dsh-endpoint-helper --uninstall-service [--service-task-name <name>]

Options:
  --port <n>            TCP port to listen on; defaults to 3082
  --bind <addr>         Interface to bind; defaults to 127.0.0.1, so the helper stays off the network
  --secret-file <path>  Secret file to read or create; defaults to <dsh home>/endpoint/secret
  --show-secret         Print the secret and exit without listening
  --reverse-ssh-host <host>
                        SSH server host or alias; setting it enables a reverse SSH tunnel
  --reverse-ssh-port <n>
                        SSH server port; defaults to the OpenSSH configuration
  --reverse-ssh-user <user>
                        SSH user; defaults to the OpenSSH configuration
  --reverse-ssh-identity-file <path>
                        Private key file; defaults to the OpenSSH configuration
  --reverse-ssh-program <path>
                        OpenSSH client executable; defaults to ssh
  --reverse-ssh-remote-bind <addr>
                        Bind address of the forwarded port; defaults to 127.0.0.1
  --reverse-ssh-remote-port <n>
                        Port opened on the SSH server; required with --reverse-ssh-host
  --reverse-ssh-retry-ms <n>
                        Restart delay after a tunnel process exits; defaults to 5000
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
