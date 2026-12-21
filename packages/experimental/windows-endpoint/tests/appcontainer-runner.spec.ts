import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NativePtr } from '@deepseek-ai/dsh-win32-process'
import {
  aclPermission,
  applyIcaclsGrant,
  APP_CONTAINER_RUNNER_FAILURE_EXIT,
  APP_CONTAINER_RUNNER_SIGNATURE,
  buildAppContainerEnvironment,
  parseAppContainerRunnerArguments,
  runAppContainerRunner,
  type AppContainerLaunchRequest,
  type AppContainerRunnerNative,
} from '../src/appcontainer-runner.ts'

const temporaryDirectories: string[] = []

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-ac-runner-'))
  temporaryDirectories.push(directory)
  return directory
}

function runnerArgv(workspace: string, scratch: string, mode = 'workspace-write'): string[] {
  return [
    '--profile-name', 'dsh-ac-abcd',
    '--profile-sid', 'S-1-15-2-1',
    '--workspace', workspace,
    '--mode', mode,
    '--scratch', scratch,
    '--', 'pwsh', '-Command', 'Write-Output ok',
  ]
}

function fakeNative(overrides: Partial<AppContainerRunnerNative> = {}) {
  const parse = vi.fn(() => 1n as NativePtr)
  const release = vi.fn()
  const launch = vi.fn((_request: AppContainerLaunchRequest) => ({
    pid: 42,
    wait: () => 7,
    close: vi.fn(),
  }))
  return {
    native: { parseSid: parse, releaseSid: release, launch, ...overrides },
    launch,
    release,
    parse,
  }
}

describe('AppContainer runner arguments', () => {
  it('parses every required flag and the wrapped argv', () => {
    expect(parseAppContainerRunnerArguments(runnerArgv('C:\\work', 'C:\\scratch'))).toEqual({
      profileName: 'dsh-ac-abcd',
      profileSid: 'S-1-15-2-1',
      workspace: 'C:\\work',
      mode: 'workspace-write',
      scratch: 'C:\\scratch',
      command: 'pwsh',
      args: ['-Command', 'Write-Output ok'],
    })
  })

  it.each([
    [[], /missing runner argument/u],
    [['--unknown', 'x'], /unknown runner argument/u],
    [['--mode'], /requires a value/u],
    [['--mode', 'read-only', '--mode', 'read-only'], /more than once/u],
    [['--profile-name', 'dsh-ac-abcd', '--profile-sid', 's', '--workspace', 'w', '--mode', 'other', '--scratch', 't', '--', 'cmd'], /unknown confinement mode/u],
    [['--profile-name', 'bad name', '--profile-sid', 's', '--workspace', 'w', '--mode', 'read-only', '--scratch', 't', '--', 'cmd'], /invalid AppContainer profile name/u],
    [['--profile-name', 'dsh-ac-abcd', '--profile-sid', 's', '--workspace', 'w', '--mode', 'read-only', '--scratch', 't'], /missing wrapped command/u],
  ])('rejects malformed arguments %j', (argv, message) => {
    expect(() => parseAppContainerRunnerArguments(argv)).toThrow(message)
  })
})

describe('AppContainer policy translation', () => {
  it('maps the two confined modes to directory permission clauses', () => {
    expect(aclPermission('workspace-write')).toBe('(OI)(CI)(M)')
    expect(aclPermission('read-only')).toBe('(OI)(CI)(RX)')
  })

  it('merges case-insensitive overrides with the override spelling and creates the redirect tree', () => {
    const scratch = join(temporaryDirectory(), 'dsh-ac-abcd')
    const env = buildAppContainerEnvironment({
      Path: 'C:\\Program Files\\nodejs',
      localappdata: 'C:\\Users\\79019\\AppData\\Local',
      Undefined: undefined,
    }, scratch, 'dsh-ac-abcd')
    expect(Object.keys(env).sort()).toEqual([
      'APPDATA', 'DSH_SCRATCH', 'HOME', 'LOCALAPPDATA', 'Path', 'TEMP', 'TMP', 'USERPROFILE',
    ])
    expect(env.Path).toBe('C:\\Program Files\\nodejs')
    expect(env.LOCALAPPDATA).toBe(join(scratch, 'home'))
    expect(env.DSH_SCRATCH).toBe(scratch)
    expect(existsSync(join(scratch, 'home', 'Packages', 'dsh-ac-abcd', 'AC', 'Temp'))).toBe(true)
  })

  it('grants and reads back the SID with icacls', () => {
    const calls: Array<readonly string[]> = []
    applyIcaclsGrant('C:\\work', 'S-1-15-2-1', '(OI)(CI)(M)', (_executable, args) => {
      calls.push(args)
      return { status: 0, stdout: args.length === 1 ? 'dsh-ac S-1-15-2-1:(OI)(CI)(M)' : '', stderr: '' }
    })
    expect(calls).toEqual([
      ['C:\\work', '/grant', '*S-1-15-2-1:(OI)(CI)(M)'],
      ['C:\\work'],
    ])
  })

  it('reports a failed grant, a failed read-back, and a missing SID', () => {
    expect(() => { applyIcaclsGrant('C:\\work', 'S-1-15-2-1', '(OI)(CI)(M)', () => ({ status: 1, stdout: '', stderr: 'denied' })) })
      .toThrow(/icacls grant failed/u)
    expect(() => { applyIcaclsGrant('C:\\work', 'S-1-15-2-1', '(OI)(CI)(M)', (_executable, args) => ({
      status: args.length === 1 ? 1 : 0, stdout: '', stderr: 'read denied',
    })) }).toThrow(/icacls read-back failed/u)
    expect(() => { applyIcaclsGrant('C:\\work', 'S-1-15-2-1', '(OI)(CI)(M)', (_executable, args) => ({
      status: 0, stdout: args.length === 1 ? 'OTHER' : '', stderr: '',
    })) }).toThrow(/did not show S-1-15-2-1/u)
  })
})

describe('runAppContainerRunner', () => {
  it('reports a non-Windows platform without touching the host', () => {
    const lines: string[] = []
    expect(runAppContainerRunner(runnerArgv('C:\\work', 'C:\\scratch'), {
      platform: 'darwin',
      writeError: line => lines.push(line),
    })).toBe(APP_CONTAINER_RUNNER_FAILURE_EXIT)
    expect(lines).toEqual([`${APP_CONTAINER_RUNNER_SIGNATURE}: the AppContainer runner requires Windows, not darwin`])
  })

  it('grants the policy directories, launches the wrapped argv, and mirrors its exit code', () => {
    const workspace = temporaryDirectory()
    const scratch = join(temporaryDirectory(), 'profile', 'scratch')
    const { native, launch, parse, release } = fakeNative()
    const grants: Array<[string, string, string]> = []
    const code = runAppContainerRunner(runnerArgv(workspace, scratch), {
      platform: 'win32',
      env: {},
      grant: (path, sid, permission) => grants.push([path, sid, permission]),
      native,
      writeError: () => { throw new Error('unexpected runner failure') },
    })
    expect(code).toBe(7)
    expect(parse).toHaveBeenCalledWith('S-1-15-2-1')
    expect(release).toHaveBeenCalledWith(1n)
    expect(grants).toEqual([
      [workspace, 'S-1-15-2-1', '(OI)(CI)(M)'],
      [scratch, 'S-1-15-2-1', '(OI)(CI)(M)'],
    ])
    const request = launch.mock.calls[0]?.[0]
    expect(request?.command).toBe('pwsh')
    expect(request?.args).toEqual(['-Command', 'Write-Output ok'])
    expect(request?.cwd).toBe(workspace)
    expect(request?.env.LOCALAPPDATA).toBe(join(scratch, 'home'))
    expect(request?.env.DSH_SCRATCH).toBe(scratch)
    expect(request?.sid).toBe(1n)
  })

  it('skips a verified workspace grant when the marker and DACL still show the SID', () => {
    const workspace = temporaryDirectory()
    const scratch = join(temporaryDirectory(), 'profile', 'scratch')
    const first: Array<[string, string, string]> = []
    expect(runAppContainerRunner(runnerArgv(workspace, scratch), {
      platform: 'win32',
      env: {},
      grant: (path, sid, permission) => first.push([path, sid, permission]),
      native: fakeNative().native,
    })).toBe(7)
    expect(first).toEqual([
      [workspace, 'S-1-15-2-1', '(OI)(CI)(M)'],
      [scratch, 'S-1-15-2-1', '(OI)(CI)(M)'],
    ])
    const second: Array<[string, string, string]> = []
    const checks: Array<[string, string]> = []
    expect(runAppContainerRunner(runnerArgv(workspace, scratch), {
      platform: 'win32',
      env: {},
      grant: (path, sid, permission) => second.push([path, sid, permission]),
      isGranted: (path, sid) => {
        checks.push([path, sid])
        return true
      },
      native: fakeNative().native,
    })).toBe(7)
    expect(checks).toEqual([[workspace, 'S-1-15-2-1']])
    expect(second).toEqual([[scratch, 'S-1-15-2-1', '(OI)(CI)(M)']])
  })

  it('repeats the workspace grant when the marker matches but the read-back does not show the SID', () => {
    const workspace = temporaryDirectory()
    const scratch = join(temporaryDirectory(), 'profile', 'scratch')
    expect(runAppContainerRunner(runnerArgv(workspace, scratch), {
      platform: 'win32',
      env: {},
      grant: () => {},
      native: fakeNative().native,
    })).toBe(7)
    const grants: Array<[string, string, string]> = []
    expect(runAppContainerRunner(runnerArgv(workspace, scratch), {
      platform: 'win32',
      env: {},
      grant: (path, sid, permission) => grants.push([path, sid, permission]),
      isGranted: () => false,
      native: fakeNative().native,
    })).toBe(7)
    expect(grants).toEqual([
      [workspace, 'S-1-15-2-1', '(OI)(CI)(M)'],
      [scratch, 'S-1-15-2-1', '(OI)(CI)(M)'],
    ])
  })

  it.each([
    ['invalid JSON', '{'],
    ['a non-object value', '1'],
    ['null', 'null'],
    ['missing fields', '[]'],
    ['a non-string sid', '{"workspace":"C:\\\\work","sid":1,"permission":"(OI)(CI)(M)"}'],
    ['a non-string permission', '{"workspace":"C:\\\\work","sid":"S-1-15-2-1","permission":1}'],
  ])('treats %s in the marker as a cache miss', (_label, marker) => {
    const workspace = temporaryDirectory()
    const scratch = join(temporaryDirectory(), 'profile', 'scratch')
    mkdirSync(scratch, { recursive: true })
    writeFileSync(join(scratch, 'workspace-grant.json'), marker)
    const grants: Array<[string, string, string]> = []
    expect(runAppContainerRunner(runnerArgv(workspace, scratch), {
      platform: 'win32',
      env: {},
      grant: (path, sid, permission) => grants.push([path, sid, permission]),
      isGranted: () => { throw new Error('an invalid marker must not reach the DACL check') },
      native: fakeNative().native,
    })).toBe(7)
    expect(grants).toEqual([
      [workspace, 'S-1-15-2-1', '(OI)(CI)(M)'],
      [scratch, 'S-1-15-2-1', '(OI)(CI)(M)'],
    ])
  })

  it('re-grants when the cached marker names another workspace, SID, or mode', () => {
    const workspace = temporaryDirectory()
    const sid = 'S-1-15-2-1'
    const permission = '(OI)(CI)(M)'
    for (const marker of [
      { workspace: `${workspace}-other`, sid, permission },
      { workspace, sid: 'S-1-15-2-2', permission },
      { workspace, sid, permission: '(OI)(CI)(RX)' },
    ]) {
      const scratch = join(temporaryDirectory(), 'profile', 'scratch')
      mkdirSync(scratch, { recursive: true })
      writeFileSync(join(scratch, 'workspace-grant.json'), JSON.stringify(marker))
      const grants: Array<[string, string, string]> = []
      expect(runAppContainerRunner(runnerArgv(workspace, scratch), {
        platform: 'win32',
        env: {},
        grant: (path, sidValue, permissionValue) => grants.push([path, sidValue, permissionValue]),
        isGranted: () => { throw new Error('a mismatched marker must not reach the DACL check') },
        native: fakeNative().native,
      })).toBe(7)
      expect(grants).toEqual([
        [workspace, sid, permission],
        [scratch, sid, permission],
      ])
    }
  })

  it('keeps the verified grant when the marker cannot be read or written', () => {
    const workspace = temporaryDirectory()
    const scratch = temporaryDirectory()
    mkdirSync(join(scratch, 'workspace-grant.json'))
    const grants: Array<[string, string, string]> = []
    expect(runAppContainerRunner(runnerArgv(workspace, scratch), {
      platform: 'win32',
      env: {},
      grant: (path, sid, permission) => grants.push([path, sid, permission]),
      isGranted: () => { throw new Error('an unreadable marker must not reach the DACL check') },
      native: fakeNative().native,
    })).toBe(7)
    expect(grants).toEqual([
      [workspace, 'S-1-15-2-1', '(OI)(CI)(M)'],
      [scratch, 'S-1-15-2-1', '(OI)(CI)(M)'],
    ])
  })

  it('accepts read-only and creates a missing scratch root', () => {
    const workspace = temporaryDirectory()
    const scratchRoot = join(temporaryDirectory(), 'missing')
    const { native } = fakeNative()
    const grants: Array<[string, string, string]> = []
    const code = runAppContainerRunner(runnerArgv(workspace, scratchRoot, 'read-only'), {
      platform: 'win32',
      env: {},
      grant: (path, sid, permission) => grants.push([path, sid, permission]),
      native,
    })
    expect(code).toBe(7)
    expect(grants).toEqual([
      [workspace, 'S-1-15-2-1', '(OI)(CI)(RX)'],
      [scratchRoot, 'S-1-15-2-1', '(OI)(CI)(RX)'],
    ])
  })

  it('fails closed on a missing workspace', () => {
    const workspace = temporaryDirectory()
    const lines: string[] = []
    const argv = runnerArgv(join(workspace, 'missing'), temporaryDirectory())
    const code = runAppContainerRunner(argv, {
      platform: 'win32',
      env: {},
      grant: () => {},
      native: fakeNative().native,
      writeError: line => lines.push(line),
    })
    expect(code).toBe(APP_CONTAINER_RUNNER_FAILURE_EXIT)
    expect(lines[0]).toMatch(/--workspace is not an existing directory/u)
  })

  it('reports launch failures and still releases the SID', () => {
    const workspace = temporaryDirectory()
    const scratch = temporaryDirectory()
    const lines: string[] = []
    const release = vi.fn()
    const native: AppContainerRunnerNative = {
      parseSid: () => 1n as NativePtr,
      releaseSid: release,
      launch: () => { throw new Error('launch denied') },
    }
    const code = runAppContainerRunner(runnerArgv(workspace, scratch), {
      platform: 'win32',
      env: {},
      grant: () => {},
      native,
      writeError: line => lines.push(line),
    })
    expect(code).toBe(APP_CONTAINER_RUNNER_FAILURE_EXIT)
    expect(lines).toEqual([`${APP_CONTAINER_RUNNER_SIGNATURE}: launch denied`])
    expect(release).toHaveBeenCalledWith(1n)
  })

  it('keeps the child exit code when launch cleanup fails', () => {
    const workspace = temporaryDirectory()
    const scratch = temporaryDirectory()
    const lines: string[] = []
    const native: AppContainerRunnerNative = {
      parseSid: () => 1n as NativePtr,
      releaseSid: () => { throw new Error('release denied') },
      launch: () => ({ pid: 1, wait: () => 9, close: () => { throw new Error('close denied') } }),
    }
    const code = runAppContainerRunner(runnerArgv(workspace, scratch), {
      platform: 'win32',
      env: {},
      grant: () => {},
      native,
      writeError: line => lines.push(line),
    })
    expect(code).toBe(9)
    expect(lines).toEqual([
      `${APP_CONTAINER_RUNNER_SIGNATURE}: cleanup: close denied`,
      `${APP_CONTAINER_RUNNER_SIGNATURE}: cleanup: release denied`,
    ])
  })

  it('writes the default failure line to standard error', () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      expect(runAppContainerRunner([], { platform: 'darwin' })).toBe(APP_CONTAINER_RUNNER_FAILURE_EXIT)
      expect(write).toHaveBeenCalledWith(`${APP_CONTAINER_RUNNER_SIGNATURE}: the AppContainer runner requires Windows, not darwin\n`)
    } finally {
      write.mockRestore()
    }
  })
})
