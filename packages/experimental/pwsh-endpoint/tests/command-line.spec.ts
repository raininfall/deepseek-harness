import { describe, expect, it } from 'vitest'
import { ENCODING_PREAMBLE } from '@deepseek-ai/dsh-pwsh-local'
import { splitCommandLine, windowsCommandLine } from '@deepseek-ai/dsh-windows-endpoint'
import { pwshArgv } from '../src/command-line.ts'

describe('PowerShell invocation', () => {
  it('composes the local executor invocation, preamble included', () => {
    expect(pwshArgv('pwsh', 'Get-ChildItem')).toEqual([
      'pwsh',
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `${ENCODING_PREAMBLE}Get-ChildItem`,
    ])
  })

  it('survives the wire as the same argument vector', () => {
    const argv = pwshArgv('C:\\Program Files\\PowerShell\\7\\pwsh.exe', 'Write-Output "a b"')
    const { program, args } = splitCommandLine(windowsCommandLine(argv))
    expect(program).toBe(argv[0])
    expect(args).toEqual(argv.slice(1))
  })
})
