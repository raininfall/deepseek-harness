import { describe, expect, it } from 'vitest'
import { quoteWindowsArgument, splitCommandLine, windowsCommandLine } from '../src/index.ts'

/** Arguments whose quoting the endpoint's splitter must undo exactly. */
const ARGUMENTS = [
  'plain',
  'C:\\Windows\\System32\\cmd.exe',
  'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
  '',
  ' ',
  'two words',
  'tab\tseparated',
  'say "hi"',
  'a\\"b',
  'trailing\\\\',
  'two words\\',
  '\\"',
  'Get-ChildItem | Where-Object { $_.Name -match "dsh" }',
  'Write-Output "unicode: \u4f60\u597d"',
  'line one\nline two',
] as const

describe('Windows command-line quoting', () => {
  it.each(ARGUMENTS)('round-trips %j through the endpoint splitter', (argument) => {
    const line = windowsCommandLine(['pwsh.exe', argument])
    expect(splitCommandLine(line)).toEqual({ program: 'pwsh.exe', args: [argument] })
  })

  it('leaves an argument without spaces, tabs, or quotes untouched', () => {
    expect(quoteWindowsArgument('plain')).toBe('plain')
    expect(quoteWindowsArgument('C:\\dir\\file.txt')).toBe('C:\\dir\\file.txt')
  })

  it('quotes an empty argument and one holding only a space', () => {
    expect(quoteWindowsArgument('')).toBe('""')
    expect(quoteWindowsArgument(' ')).toBe('" "')
  })

  it('escapes an embedded quote and doubles the backslashes before it', () => {
    expect(quoteWindowsArgument('a"b')).toBe('"a\\"b"')
    expect(quoteWindowsArgument('a\\"b')).toBe('"a\\\\\\"b"')
  })

  it('doubles a trailing backslash run so the closing quote stays structural', () => {
    expect(quoteWindowsArgument('two words\\')).toBe('"two words\\\\"')
  })

  it('joins an argument vector with single spaces', () => {
    expect(windowsCommandLine(['pwsh', '-Command', 'Write-Output hi']))
      .toBe('pwsh -Command "Write-Output hi"')
  })
})
