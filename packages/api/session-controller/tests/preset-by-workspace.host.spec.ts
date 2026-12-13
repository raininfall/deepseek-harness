/** Directory-to-preset matching for a workspace-selected Agent preset. */
import { describe, expect, it } from 'vitest'
import { presetForWorkspace } from '../src/commands.ts'

describe('presetForWorkspace', () => {
  it('matches the directory itself and a directory below it', () => {
    expect(presetForWorkspace('/work', { '/work': 'windows' })).toBe('windows')
    expect(presetForWorkspace('/work/sub', { '/work': 'windows' })).toBe('windows')
  })

  it('ignores a trailing separator on the key and the directory', () => {
    expect(presetForWorkspace('/work/sub/', { '/work/': 'windows' })).toBe('windows')
    expect(presetForWorkspace('/work/', { '/work': 'windows' })).toBe('windows')
  })

  it('prefers the longest matching key so a nested workspace can override its parent', () => {
    expect(presetForWorkspace('/work/sub/deep', { '/work': 'outer', '/work/sub': 'inner' })).toBe('inner')
    expect(presetForWorkspace('/work/other', { '/work': 'outer', '/work/sub': 'inner' })).toBe('outer')
    // A later, shorter match does not displace the longer one.
    expect(presetForWorkspace('/work/sub/deep', { '/work/sub': 'inner', '/work': 'outer' })).toBe('inner')
  })

  it('compares a Windows-style key case-insensitively', () => {
    expect(presetForWorkspace('C:\\Work\\Sub', { 'c:\\work': 'windows' })).toBe('windows')
    expect(presetForWorkspace('\\\\server\\share\\sub', { '\\\\SERVER\\Share': 'windows' })).toBe('windows')
    // An exact match compares case-insensitively too, for both a drive key and a UNC key.
    expect(presetForWorkspace('C:\\Work', { 'c:\\work': 'windows' })).toBe('windows')
    expect(presetForWorkspace('\\\\server\\share', { '\\\\SERVER\\Share': 'windows' })).toBe('windows')
  })

  it('compares a POSIX key case-sensitively', () => {
    expect(presetForWorkspace('/Work', { '/work': 'windows' })).toBeUndefined()
  })

  it('returns undefined for an unmapped directory and skips an empty key', () => {
    expect(presetForWorkspace('/other', { '/work': 'windows' })).toBeUndefined()
    expect(presetForWorkspace('/work', { '': 'windows' })).toBeUndefined()
    expect(presetForWorkspace('/work', {})).toBeUndefined()
  })
})
