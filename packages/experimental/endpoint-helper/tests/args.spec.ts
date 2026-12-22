import { describe, expect, it } from 'vitest'
import {
  DEFAULT_HELPER_BIND,
  DEFAULT_HELPER_PORT,
  HelperArgumentError,
  helperUsage,
  parseHelperArgs,
} from '../src/args.ts'
import { defaultSecretPath } from '../src/secret.ts'

/**
 * Parse one rejected command line and return its typed failure.
 * @param argv - arguments to parse.
 * @returns the failure the parser threw.
 * @throws Error when the command line is accepted.
 */
function rejection(argv: readonly string[]): HelperArgumentError {
  try {
    parseHelperArgs(argv)
  } catch (error) {
    if (error instanceof HelperArgumentError) return error
    throw error
  }
  throw new Error(`expected ${JSON.stringify(argv)} to be rejected`)
}

describe('endpoint helper arguments', () => {
  it('uses the documented defaults', () => {
    expect(parseHelperArgs([])).toEqual({
      port: 3082,
      bind: '127.0.0.1',
      secretFile: defaultSecretPath(),
      showSecret: false,
      serviceAction: undefined,
      serviceTaskName: 'dsh-endpoint-helper',
      reverseSsh: undefined,
      help: false,
    })
    expect(DEFAULT_HELPER_PORT).toBe(3082)
    expect(DEFAULT_HELPER_BIND).toBe('127.0.0.1')
  })

  it('accepts a separated value and a joined value for every valued option', () => {
    expect(parseHelperArgs(['--port', '4000', '--bind', '127.0.0.2', '--secret-file', '/tmp/secret'])).toEqual({
      port: 4000,
      bind: '127.0.0.2',
      secretFile: '/tmp/secret',
      showSecret: false,
      serviceAction: undefined,
      serviceTaskName: 'dsh-endpoint-helper',
      reverseSsh: undefined,
      help: false,
    })
    expect(parseHelperArgs(['--port=4001', '--bind=127.0.0.3', '--secret-file=/tmp/other'])).toEqual({
      port: 4001,
      bind: '127.0.0.3',
      secretFile: '/tmp/other',
      showSecret: false,
      serviceAction: undefined,
      serviceTaskName: 'dsh-endpoint-helper',
      reverseSsh: undefined,
      help: false,
    })
  })

  it('parses reverse SSH options and keeps the OpenSSH defaults when they are omitted', () => {
    expect(parseHelperArgs([
      '--reverse-ssh-host', 'mac.local',
      '--reverse-ssh-port', '2222',
      '--reverse-ssh-user', 'rain',
      '--reverse-ssh-identity-file', 'C:\\keys\\id_ed25519',
      '--reverse-ssh-program', 'C:\\OpenSSH\\ssh.exe',
      '--reverse-ssh-remote-bind', '127.0.0.2',
      '--reverse-ssh-remote-port', '3082',
      '--reverse-ssh-retry-ms', '2500',
    ]).reverseSsh).toEqual({
      program: 'C:\\OpenSSH\\ssh.exe',
      host: 'mac.local',
      port: 2222,
      user: 'rain',
      identityFile: 'C:\\keys\\id_ed25519',
      remoteBind: '127.0.0.2',
      remotePort: 3082,
      retryDelayMs: 2500,
    })
    expect(parseHelperArgs([
      '--reverse-ssh-host', 'mac.local',
      '--reverse-ssh-remote-port', '3082',
    ]).reverseSsh).toEqual({
      program: 'ssh',
      host: 'mac.local',
      remoteBind: '127.0.0.1',
      remotePort: 3082,
      retryDelayMs: 5000,
    })
  })

  it('rejects reverse SSH settings that lack a destination or forwarded port', () => {
    for (const option of [
      '--reverse-ssh-port',
      '--reverse-ssh-user',
      '--reverse-ssh-identity-file',
      '--reverse-ssh-program',
      '--reverse-ssh-remote-bind',
      '--reverse-ssh-remote-port',
      '--reverse-ssh-retry-ms',
    ]) {
      const args = option === '--reverse-ssh-retry-ms' ? [option, '1000'] : option === '--reverse-ssh-port' || option === '--reverse-ssh-remote-port'
        ? [option, '3082']
        : [option, 'value']
      const error = rejection(args)
      expect(error.code, option).toBe('INCOMPLETE_REVERSE_SSH')
      expect(error.message).toContain('requires --reverse-ssh-host')
    }
    const missingRemotePort = rejection(['--reverse-ssh-host', 'mac.local'])
    expect(missingRemotePort.code).toBe('INCOMPLETE_REVERSE_SSH')
    expect(missingRemotePort.message).toContain('--reverse-ssh-remote-port')
  })

  it('rejects unsafe reverse SSH destinations, bad ports, and bad retry delays', () => {
    for (const host of ['-oProxyCommand=bad', 'has space', 'line\nbreak']) {
      const error = rejection(['--reverse-ssh-host', host, '--reverse-ssh-remote-port', '3082'])
      expect(error.code, host).toBe('INVALID_REVERSE_SSH_HOST')
      expect(error.message).toContain('--reverse-ssh-host')
    }
    for (const option of ['--reverse-ssh-port', '--reverse-ssh-remote-port']) {
      const error = rejection(['--reverse-ssh-host', 'mac.local', '--reverse-ssh-remote-port', '3082', option, '0'])
      expect(error.code, option).toBe('INVALID_PORT')
      expect(error.message).toContain(option)
    }
    for (const value of ['-1', 'abc', '0', '2147483648']) {
      const error = rejection(['--reverse-ssh-host', 'mac.local', '--reverse-ssh-remote-port', '3082', '--reverse-ssh-retry-ms', value])
      expect(error.code, value).toBe('INVALID_RETRY_DELAY')
      expect(error.message).toContain('--reverse-ssh-retry-ms')
    }
  })

  it('accepts the boolean options without a value', () => {
    expect(parseHelperArgs(['--show-secret'])).toMatchObject({ showSecret: true, help: false })
    expect(parseHelperArgs(['--help'])).toMatchObject({ help: true, showSecret: false })
  })

  it('rejects unknown options and positional arguments', () => {
    const unknown = rejection(['--verbose'])
    expect(unknown.code).toBe('UNKNOWN_OPTION')
    expect(unknown.message).toContain('unknown option --verbose')

    const positional = rejection(['3082'])
    expect(positional.code).toBe('UNEXPECTED_ARGUMENT')
    expect(positional.message).toContain('unexpected argument')
  })

  it('rejects a valued option with no value', () => {
    for (const argv of [['--port'], ['--bind'], ['--secret-file'], ['--port', '--bind', '127.0.0.1']] as const) {
      const error = rejection(argv)
      expect(error.code, argv.join(' ')).toBe('MISSING_VALUE')
      expect(error.message).toContain('requires a value')
    }
  })

  it('rejects an empty value', () => {
    for (const argv of [['--bind='], ['--secret-file='], ['--port', '']] as const) {
      const error = rejection(argv)
      expect(error.code, argv.join(' ')).toBe('EMPTY_VALUE')
      expect(error.message).toContain('non-empty')
    }
  })

  it('rejects ports outside the TCP range and non-integer ports', () => {
    for (const value of ['0', '65536', '3.5', '40a', '-1', '9007199254740993']) {
      const error = rejection(['--port', value])
      expect(error.code, value).toBe('INVALID_PORT')
      expect(error.message).toContain('1 to 65535')
      expect(error.message).toContain(value)
    }
  })

  it('rejects a value written after a boolean option', () => {
    const error = rejection(['--show-secret=yes'])
    expect(error.code).toBe('UNEXPECTED_VALUE')
    expect(error.message).toContain('takes no value')
  })

  it('selects the supervised mode without listening', () => {
    expect(parseHelperArgs(['--install-service'])).toMatchObject({
      serviceAction: 'install',
      serviceTaskName: 'dsh-endpoint-helper',
    })
    expect(parseHelperArgs(['--uninstall-service', '--service-task-name', 'harness\\endpoint'])).toMatchObject({
      serviceAction: 'uninstall',
      serviceTaskName: 'harness\\endpoint',
    })
    expect(parseHelperArgs(['--install-service', '--service-task-name=harness-endpoint', '--port', '4000']))
      .toMatchObject({ serviceAction: 'install', serviceTaskName: 'harness-endpoint', port: 4000 })
  })

  it('rejects combinations the supervised mode cannot honour', () => {
    const both = rejection(['--install-service', '--uninstall-service'])
    expect(both.code).toBe('CONFLICTING_OPTIONS')
    expect(both.message).toContain('--install-service')

    const secret = rejection(['--install-service', '--show-secret'])
    expect(secret.code).toBe('CONFLICTING_OPTIONS')
    expect(secret.message).toContain('--show-secret')

    const reversed = rejection(['--uninstall-service', '--install-service'])
    expect(reversed.code).toBe('CONFLICTING_OPTIONS')
    expect(reversed.message).toContain('--uninstall-service')

    const unused = rejection(['--service-task-name', 'other'])
    expect(unused.code).toBe('CONFLICTING_OPTIONS')
    expect(unused.message).toContain('--service-task-name requires')

    const unusedDefault = rejection(['--service-task-name', 'dsh-endpoint-helper'])
    expect(unusedDefault.code).toBe('CONFLICTING_OPTIONS')
    expect(unusedDefault.message).toContain('--service-task-name requires')
  })

  it('rejects a task name Task Scheduler cannot store', () => {
    for (const name of ['harness&endpoint', '-leading', 'trailing\\', 'spaced ', 'a<b']) {
      const error = rejection(['--install-service', '--service-task-name', name])
      expect(error.code, name).toBe('INVALID_TASK_NAME')
      expect(error.message).toContain(name)
    }
  })

  it('mentions every option in the help text', () => {
    const usage = helperUsage()
    for (const option of [
      '--port',
      '--bind',
      '--secret-file',
      '--show-secret',
      '--install-service',
      '--uninstall-service',
      '--service-task-name',
      '--reverse-ssh-host',
      '--reverse-ssh-remote-port',
      '--help',
    ]) {
      expect(usage).toContain(option)
    }
    expect(usage.endsWith('\n')).toBe(true)
  })
})
