import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { splitCommandLine } from '@deepseek-ai/dsh-windows-endpoint'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_SERVICE_TASK_NAME,
  HelperServiceError,
  SERVICE_REPETITION_INTERVAL,
  installHelperService,
  renderServiceTaskXml,
  serviceTaskFromEndpoint,
  taskNameProblem,
  uninstallHelperService,
  type HelperServiceTask,
} from '../src/service.ts'

const temporaryDirectories: string[] = []

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/**
 * Create one temporary directory that the test teardown removes.
 * @returns the absolute directory path.
 */
function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-endpoint-helper-service-'))
  temporaryDirectories.push(directory)
  return directory
}

/**
 * Move the platform temporary directory to `path` for one call.
 *
 * `os.tmpdir()` reads `TMPDIR` on POSIX and `TMP` then `TEMP` on Windows, so each name is set and
 * the caller restores all three.
 * @param path - directory the temporary lookup must return.
 * @returns the function that restores the previous values.
 */
function setTemporaryDirectory(path: string): () => void {
  const previous = { TMPDIR: process.env['TMPDIR'], TMP: process.env['TMP'], TEMP: process.env['TEMP'] }
  process.env['TMPDIR'] = path
  process.env['TMP'] = path
  process.env['TEMP'] = path
  return () => {
    restoreEnvironment('TMPDIR', previous.TMPDIR)
    restoreEnvironment('TMP', previous.TMP)
    restoreEnvironment('TEMP', previous.TEMP)
  }
}

/**
 * Restore one environment name, removing it when it was absent before.
 * @param name - one of the three names the platform temporary lookup reads.
 * @param value - value the name held before the test changed it.
 */
function restoreEnvironment(name: 'TMPDIR' | 'TMP' | 'TEMP', value: string | undefined): void {
  if (value !== undefined) {
    process.env[name] = value
    return
  }
  if (name === 'TMPDIR') delete process.env['TMPDIR']
  if (name === 'TMP') delete process.env['TMP']
  if (name === 'TEMP') delete process.env['TEMP']
}

/**
 * Run one call and return the supervision failure it threw.
 * @param call - call expected to fail.
 * @returns the typed failure.
 * @throws Error when the call succeeds.
 */
function serviceFailure(call: () => void): HelperServiceError {
  try {
    call()
  } catch (error) {
    if (error instanceof HelperServiceError) return error
    throw error
  }
  throw new Error('expected the supervision call to fail')
}

/**
 * Install a stand-in `schtasks` ahead of every real PATH entry.
 *
 * The default runner is the real platform command, so a POSIX shell script stands in for the
 * Windows binary the way the secret suites stand in for `icacls`.
 * @param directory - temporary directory that owns the script.
 * @param script - shell body that runs as the command.
 * @returns the function that restores PATH.
 */
function installFakeSchtasks(directory: string, script: string): { readonly restore: () => void } {
  const bin = join(directory, 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'schtasks'), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  const previous = process.env['PATH']
  process.env['PATH'] = `${bin}:${previous ?? ''}`
  return {
    restore: () => {
      if (previous === undefined) delete process.env['PATH']
      else process.env['PATH'] = previous
    },
  }
}

/** The supervised start a deployment registers: an install directory and a Node path with a space. */
const TASK: HelperServiceTask = {
  taskName: 'harness-endpoint',
  command: 'C:\\Program Files\\nodejs\\node.exe',
  args: [
    'C:\\dsh-endpoint\\lib\\bin.js',
    '--port', '3082',
    '--bind', '127.0.0.1',
    '--secret-file', 'C:\\dsh endpoint\\secret',
  ],
  workingDirectory: 'C:\\dsh-endpoint\\lib',
  startBoundary: '2026-12-13T17:35:30',
}

describe('endpoint helper supervision', () => {
  it('repeats the listener settings in the supervised start', () => {
    const task = serviceTaskFromEndpoint(
      { port: 4000, bind: '127.0.0.2', secretFile: '/opt/dsh-endpoint/secret' },
      {
        taskName: 'harness-endpoint',
        binPath: '/opt/dsh-endpoint/bin.js',
        execPath: '/usr/bin/node',
        now: new Date(2026, 11, 13, 17, 34, 30),
      },
    )
    expect(task).toEqual({
      taskName: 'harness-endpoint',
      command: '/usr/bin/node',
      args: [
        '/opt/dsh-endpoint/bin.js',
        '--port', '4000',
        '--bind', '127.0.0.2',
        '--secret-file', '/opt/dsh-endpoint/secret',
      ],
      workingDirectory: '/opt/dsh-endpoint',
      startBoundary: '2026-12-13T17:35:30',
    })
    expect(taskNameProblem(task.taskName)).toBeUndefined()
  })

  it('runs the Node executable that installs the task when none is named', () => {
    const task = serviceTaskFromEndpoint(
      { port: 3082, bind: '127.0.0.1', secretFile: '/opt/dsh-endpoint/secret' },
      { taskName: 'harness-endpoint', binPath: '/opt/dsh-endpoint/bin.js', now: new Date(2026, 11, 13, 17, 34, 30) },
    )
    expect(task.command).toBe(process.execPath)
  })

  it('repeats the reverse SSH tunnel settings in the supervised start', () => {
    const withOptionals = serviceTaskFromEndpoint(
      {
        port: 4000,
        bind: '127.0.0.2',
        secretFile: '/opt/dsh-endpoint/secret',
        reverseSsh: {
          program: 'C:\\OpenSSH\\ssh.exe',
          host: 'mac.local',
          port: 2222,
          user: 'rain',
          identityFile: 'C:\\keys\\id_ed25519',
          remoteBind: '127.0.0.2',
          remotePort: 3082,
          retryDelayMs: 2500,
        },
      },
      { taskName: 'harness-endpoint', binPath: '/opt/dsh-endpoint/bin.js', now: new Date(2026, 11, 13, 17, 34, 30) },
    )
    expect(withOptionals.args).toEqual([
      '/opt/dsh-endpoint/bin.js',
      '--port', '4000',
      '--bind', '127.0.0.2',
      '--secret-file', '/opt/dsh-endpoint/secret',
      '--reverse-ssh-program', 'C:\\OpenSSH\\ssh.exe',
      '--reverse-ssh-host', 'mac.local',
      '--reverse-ssh-port', '2222',
      '--reverse-ssh-user', 'rain',
      '--reverse-ssh-identity-file', 'C:\\keys\\id_ed25519',
      '--reverse-ssh-remote-bind', '127.0.0.2',
      '--reverse-ssh-remote-port', '3082',
      '--reverse-ssh-retry-ms', '2500',
    ])

    const minimal = serviceTaskFromEndpoint(
      {
        port: 3082,
        bind: '127.0.0.1',
        secretFile: '/opt/dsh-endpoint/secret',
        reverseSsh: {
          program: 'ssh',
          host: 'mac.local',
          remoteBind: '127.0.0.1',
          remotePort: 3082,
          retryDelayMs: 5000,
        },
      },
      { taskName: 'harness-endpoint', binPath: '/opt/dsh-endpoint/bin.js', now: new Date(2026, 11, 13, 17, 34, 30) },
    )
    expect(minimal.args).toEqual([
      '/opt/dsh-endpoint/bin.js',
      '--port', '3082',
      '--bind', '127.0.0.1',
      '--secret-file', '/opt/dsh-endpoint/secret',
      '--reverse-ssh-program', 'ssh',
      '--reverse-ssh-host', 'mac.local',
      '--reverse-ssh-remote-bind', '127.0.0.1',
      '--reverse-ssh-remote-port', '3082',
      '--reverse-ssh-retry-ms', '5000',
    ])
  })

  it('renders a repeating task for one interactive-token account without a restart policy', () => {
    const xml = renderServiceTaskXml(TASK)

    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-16"?>')).toBe(true)
    expect(xml).toContain('<TimeTrigger>')
    expect(xml).toContain(`<Interval>${SERVICE_REPETITION_INTERVAL}</Interval>`)
    expect(xml).toContain(`<StartBoundary>${TASK.startBoundary}</StartBoundary>`)
    expect(xml).not.toContain('<LogonTrigger>')
    expect(xml).toContain('<LogonType>InteractiveToken</LogonType>')
    expect(xml).toContain('<RunLevel>LeastPrivilege</RunLevel>')
    expect(xml).toContain('<StartWhenAvailable>true</StartWhenAvailable>')
    expect(xml).toContain('<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>')
    expect(xml).toContain('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>')
    expect(xml).not.toContain('<RestartOnFailure>')
    expect(xml).toContain('<Enabled>true</Enabled>')
    expect(xml).toContain(`<Command>${TASK.command}</Command>`)
    expect(xml).toContain(`<WorkingDirectory>${TASK.workingDirectory}</WorkingDirectory>`)
    expect(xml.endsWith('</Task>\n')).toBe(true)
  })

  it('quotes the action arguments so the wire splitter recovers them', () => {
    const xml = renderServiceTaskXml(TASK)
    const line = /<Arguments>(.*)<\/Arguments>/u.exec(xml)?.[1]
    const split = splitCommandLine(line ?? '')

    expect(line).toBeDefined()
    expect(split.program).toBe(TASK.args[0])
    expect(split.args).toEqual(TASK.args.slice(1))
    // The secret path holds a space, so the action line quotes it for the task's own split.
    expect(line).toContain('"C:\\dsh endpoint\\secret"')
  })

  it('escapes XML metacharacters instead of closing the action element', () => {
    const xml = renderServiceTaskXml({
      ...TASK,
      command: 'C:\\node&tools\\node.exe',
      args: ['C:\\work<1>\\bin.js'],
    })

    expect(xml).toContain('<Command>C:\\node&amp;tools\\node.exe</Command>')
    expect(xml).toContain('<Arguments>C:\\work&lt;1&gt;\\bin.js</Arguments>')
  })

  it('rejects a task name Task Scheduler cannot store', () => {
    expect(taskNameProblem('')).toBe('the task name must not be empty')
    expect(taskNameProblem('-leading')).toContain('must start with a letter or a digit')
    expect(taskNameProblem('a&b')).toContain('may contain letters')
    expect(taskNameProblem('trailing\\')).toContain('must not end with a backslash or a space')
    expect(taskNameProblem('trailing ')).toContain('must not end with a backslash or a space')
    expect(taskNameProblem('harness\\endpoint')).toBeUndefined()

    const error = serviceFailure(() => { renderServiceTaskXml({ ...TASK, taskName: 'a<b' }) })
    expect(error.code).toBe('SERVICE_TASK_NAME_INVALID')
    expect(error.message).toContain('a<b')
  })

  it('writes the task as UTF-16 with a byte-order mark and removes it afterwards', () => {
    let path = ''
    let bytes: Buffer = Buffer.alloc(0)

    installHelperService(TASK, {
      platform: 'win32',
      run: (args) => {
        path = args[4] ?? ''
        bytes = readFileSync(path)
      },
    })

    expect(path).toMatch(/dsh-endpoint-helper-[0-9a-f-]+\.xml$/u)
    expect(bytes[0]).toBe(0xff)
    expect(bytes[1]).toBe(0xfe)
    expect(bytes.toString('utf16le').slice(1)).toBe(renderServiceTaskXml(TASK))
    expect(existsSync(path)).toBe(false)
  })

  it('removes the written task when schtasks rejects it', () => {
    let path = ''

    expect(() => {
      installHelperService(TASK, {
        platform: 'win32',
        run: (args) => {
          path = args[4] ?? ''
          throw new Error('access denied')
        },
      })
    }).toThrow('access denied')
    expect(existsSync(path)).toBe(false)
  })

  it('reports a task file that cannot be written', () => {
    const directory = temporaryDirectory()
    const missing = join(directory, 'missing')
    // POSIX reads TMPDIR while Windows reads TMP and then TEMP, so every name moves.
    const restore = setTemporaryDirectory(missing)
    try {
      const error = serviceFailure(() => { installHelperService(TASK, { platform: 'win32', run: () => {} }) })
      expect(error.code).toBe('SERVICE_TASK_FILE_FAILED')
      expect(error.message).toContain('could not write the task XML')
    } finally {
      restore()
    }
  })

  it('keeps a successful registration when the task file cannot be removed', () => {
    const calls: string[][] = []

    installHelperService(TASK, {
      platform: 'win32',
      run: (args) => { calls.push([...args]) },
      writeTaskFile: () => 'C:\\temp\\task.xml',
      removeTaskFile: () => { throw new Error('file is locked') },
    })

    expect(calls).toHaveLength(1)
  })

  it('raises the runner failure when the task file also cannot be removed', () => {
    expect(() => {
      installHelperService(TASK, {
        platform: 'win32',
        run: () => { throw new Error('access denied') },
        writeTaskFile: () => 'C:\\temp\\task.xml',
        removeTaskFile: () => { throw new Error('file is locked') },
      })
    }).toThrow('access denied')
  })

  it('deletes a registered task', () => {
    const calls: string[][] = []

    uninstallHelperService('harness-endpoint', {
      platform: 'win32',
      run: (args) => { calls.push([...args]) },
    })

    expect(calls).toEqual([['/Delete', '/TN', 'harness-endpoint', '/F']])
  })

  it('rejects both actions on a platform without Task Scheduler', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const install = serviceFailure(() => { installHelperService(TASK, { platform }) })
      expect(install.code).toBe('SERVICE_UNSUPPORTED')
      expect(install.message).toContain('Task Scheduler')

      const uninstall = serviceFailure(() => { uninstallHelperService('harness-endpoint', { platform }) })
      expect(uninstall.code).toBe('SERVICE_UNSUPPORTED')
    }
  })

  it.skipIf(process.platform === 'win32')('applies the running platform when none is named', () => {
    const error = serviceFailure(() => { installHelperService(TASK) })
    expect(error.code).toBe('SERVICE_UNSUPPORTED')
  })

  it.skipIf(process.platform === 'win32')('runs schtasks with the create arguments', () => {
    const directory = temporaryDirectory()
    const calls = join(directory, 'calls.txt')
    const fake = installFakeSchtasks(directory, `printf '%s\\n' "$@" > '${calls}'`)

    try {
      installHelperService(TASK, { platform: 'win32' })
    } finally {
      fake.restore()
    }

    const recorded = readFileSync(calls, 'utf8').trim().split('\n')
    expect(recorded.slice(0, 4)).toEqual(['/Create', '/TN', TASK.taskName, '/XML'])
    expect(recorded[4]).toMatch(/dsh-endpoint-helper-[0-9a-f-]+\.xml$/u)
    expect(recorded[5]).toBe('/F')
  })

  it.skipIf(process.platform === 'win32')('reports the schtasks failure detail', () => {
    const directory = temporaryDirectory()

    const withStderr = installFakeSchtasks(directory, 'echo access denied >&2\nexit 3')
    try {
      const error = serviceFailure(() => { installHelperService(TASK, { platform: 'win32' }) })
      expect(error.code).toBe('SERVICE_TASK_FAILED')
      expect(error.message).toContain('access denied')
    } finally {
      withStderr.restore()
    }

    const withStdout = installFakeSchtasks(directory, 'echo ERROR: bad task\nexit 3')
    try {
      const error = serviceFailure(() => { installHelperService(TASK, { platform: 'win32' }) })
      expect(error.message).toContain('ERROR: bad task')
    } finally {
      withStdout.restore()
    }

    const silent = installFakeSchtasks(directory, 'exit 3')
    try {
      const error = serviceFailure(() => { installHelperService(TASK, { platform: 'win32' }) })
      expect(error.message).toContain('exit code 3')
    } finally {
      silent.restore()
    }
  })

  it.skipIf(process.platform === 'win32')('reports an unavailable schtasks', () => {
    const directory = temporaryDirectory()
    const bin = join(directory, 'empty-bin')
    mkdirSync(bin, { recursive: true })
    const previous = process.env['PATH']
    process.env['PATH'] = bin

    try {
      const error = serviceFailure(() => { installHelperService(TASK, { platform: 'win32' }) })
      expect(error.code).toBe('SERVICE_TASK_FAILED')
      expect(error.message).toContain('could not run schtasks')
    } finally {
      if (previous === undefined) delete process.env['PATH']
      else process.env['PATH'] = previous
    }
  })

  it('defaults the task name to the documented one', () => {
    expect(DEFAULT_SERVICE_TASK_NAME).toBe('dsh-endpoint-helper')
    expect(taskNameProblem(DEFAULT_SERVICE_TASK_NAME)).toBeUndefined()
  })
})
