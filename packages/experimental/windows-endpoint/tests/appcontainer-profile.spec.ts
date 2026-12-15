import { describe, expect, it } from 'vitest'
import {
  APP_CONTAINER_PROFILE_ENSURE,
  APP_CONTAINER_PROFILE_PREFIX,
  APP_CONTAINER_PROFILE_RELEASE,
  AppContainerProfileError,
  AppContainerProfileManager,
  appContainerProfileName,
  createAppContainerProfileExtension,
  loadAppContainerProfileBindings,
  type AppContainerProfileBindings,
  type AppContainerProfileHandle,
  type AppContainerProfileLookup,
  type NativeAppContainerKoffi,
  type NativeAppContainerPointer,
} from '../src/appcontainer-profile.ts'

/** Build a binding table whose calls record their names and run the supplied behavior. */
function fakeBindings(overrides: Partial<AppContainerProfileBindings> = {}): {
  readonly bindings: AppContainerProfileBindings
  readonly calls: Array<{ readonly name: string; readonly args: readonly unknown[] }>
} {
  const calls: Array<{ readonly name: string; readonly args: readonly unknown[] }> = []
  const record = <A extends unknown[], R>(
    name: string,
    behavior: (...args: A) => R,
  ): ((...args: A) => R) => (...args: A): R => {
    calls.push({ name, args })
    return behavior(...args)
  }
  const bindings: AppContainerProfileBindings = {
    create: record('create', overrides.create ?? (() => ({ hr: 0, sid: 'S-1-15-2-a' }))),
    deriveSid: record('deriveSid', overrides.deriveSid ?? ((): AppContainerProfileLookup => ({ hr: 0, sid: 'S-1-15-2-d' }))),
    remove: record('remove', overrides.remove ?? (() => 0)),
    listNames: record('listNames', overrides.listNames ?? (() => [])),
  }
  return { bindings, calls }
}

/** A copy of one handle array for assertions. */
function names(handles: readonly AppContainerProfileHandle[]): string[] {
  return handles.map(handle => handle.name)
}

describe('AppContainer profile naming', () => {
  it('derives a stable, prefix-carrying Windows profile name from a session key', () => {
    const first = appContainerProfileName('session-one')
    expect(first).toBe(appContainerProfileName('session-one'))
    expect(first.startsWith(APP_CONTAINER_PROFILE_PREFIX)).toBe(true)
    expect(first).toMatch(/^dsh-ac-[0-9a-f]{32}$/)
    expect(first.length).toBeLessThanOrEqual(64)
    expect(first).not.toContain('.')
    expect(appContainerProfileName('session-two')).not.toBe(first)
    expect(appContainerProfileName('session-one', 'custom-').startsWith('custom-')).toBe(true)
  })
})

describe('AppContainer profile manager', () => {
  it('creates one profile per session and reuses it while live', () => {
    const { bindings, calls } = fakeBindings()
    const manager = new AppContainerProfileManager({ bindings })
    const first = manager.ensure('session-a')
    const second = manager.ensure('session-a')
    expect(first).toEqual({ name: appContainerProfileName('session-a'), sid: 'S-1-15-2-a' })
    expect(second).toBe(first)
    expect(calls.filter(call => call.name === 'create')).toHaveLength(1)
  })

  it('adopts a profile that already exists by deriving its SID', () => {
    const { bindings, calls } = fakeBindings({
      create: () => ({ hr: -2147024713 }),
    })
    const manager = new AppContainerProfileManager({ bindings })
    const handle = manager.ensure('session-a')
    expect(handle.sid).toBe('S-1-15-2-d')
    expect(calls.some(call => call.name === 'deriveSid')).toBe(true)
  })

  it('reports profile creation failure with its HRESULT', () => {
    const { bindings } = fakeBindings({ create: () => ({ hr: -2147024891 }) })
    const manager = new AppContainerProfileManager({ bindings })
    expect(() => manager.ensure('session-a')).toThrow(expect.objectContaining({
      code: 'PROFILE_CREATE',
      hresult: -2147024891,
    }))
  })

  it('reports SID derivation failure when an existing profile has no derivable SID', () => {
    const { bindings } = fakeBindings({
      create: () => ({ hr: -2147024713 }),
      deriveSid: () => ({ hr: -2147024891 }),
    })
    const manager = new AppContainerProfileManager({ bindings })
    expect(() => manager.ensure('session-a')).toThrow(expect.objectContaining({
      code: 'PROFILE_DERIVE_SID',
    }))
  })

  it('rejects creation that reports success without a SID and empty session keys', () => {
    const { bindings } = fakeBindings({ create: () => ({ hr: 0 }) })
    const manager = new AppContainerProfileManager({ bindings })
    expect(() => manager.ensure('session-a')).toThrow(expect.objectContaining({ code: 'PROFILE_CREATE' }))
    expect(() => manager.ensure('')).toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }))
  })

  it('releases a live profile once and tolerates an absent session', () => {
    const { bindings, calls } = fakeBindings()
    const manager = new AppContainerProfileManager({ bindings })
    manager.ensure('session-a')
    expect(manager.release('missing')).toBe(false)
    expect(manager.release('session-a')).toBe(true)
    expect(manager.release('session-a')).toBe(false)
    expect(calls.filter(call => call.name === 'remove')).toHaveLength(1)
  })

  it('keeps a profile live when deletion fails so a later release can retry', () => {
    let fail = true
    const { bindings, calls } = fakeBindings({
      remove: () => fail ? -2147024891 : 0,
    })
    const manager = new AppContainerProfileManager({ bindings })
    manager.ensure('session-a')
    expect(() => manager.release('session-a')).toThrow(expect.objectContaining({
      code: 'PROFILE_DELETE',
      hresult: -2147024891,
    }))
    fail = false
    expect(manager.release('session-a')).toBe(true)
    expect(calls.filter(call => call.name === 'remove')).toHaveLength(2)
  })

  it('sweeps only prefixed profiles that are not live', () => {
    const live = appContainerProfileName('session-a')
    const { bindings, calls } = fakeBindings({
      listNames: () => ['dsh-ac-old', 'other-app', live],
    })
    const manager = new AppContainerProfileManager({ bindings })
    manager.ensure('session-a')
    expect(manager.sweepOrphans()).toEqual(['dsh-ac-old'])
    expect(calls.filter(call => call.name === 'remove').map(call => call.args)).toEqual([['dsh-ac-old']])
  })

  it('disposes every live profile and throws the first deletion failure after continuing', () => {
    const removed: string[] = []
    const { bindings } = fakeBindings({
      remove: (name) => {
        removed.push(name)
        return name === appContainerProfileName('session-a') || name === appContainerProfileName('session-b') ? -1 : 0
      },
    })
    const manager = new AppContainerProfileManager({ bindings })
    manager.ensure('session-a')
    manager.ensure('session-b')
    expect(() => { manager.dispose() }).toThrow(expect.objectContaining({ code: 'PROFILE_DELETE' }))
    expect(removed.sort()).toEqual([appContainerProfileName('session-a'), appContainerProfileName('session-b')].sort())
    manager.dispose()
  })

  it('loads native bindings lazily when none were supplied and refuses non-Windows platforms', () => {
    const manager = new AppContainerProfileManager({ platform: 'darwin' })
    expect(() => manager.ensure('session-a')).toThrow(expect.objectContaining({ code: 'WIN32_UNAVAILABLE' }))
    expect(() => { loadAppContainerProfileBindings(undefined, 'darwin') }).toThrow(expect.objectContaining({
      code: 'WIN32_UNAVAILABLE',
    }))
  })
})

/** One fake Koffi memory slot. */
type FakeSlot =
  | { readonly kind: 'ptr'; readonly value: bigint }
  | { readonly kind: 'wide'; readonly value: string }
  | { readonly kind: 'uint32'; readonly value: number }
  | { readonly kind: 'text'; readonly value: string }
  | { readonly kind: 'raw' }

/** Test double for the Koffi calls the native profile bindings use. */
interface FakeNative {
  readonly koffi: NativeAppContainerKoffi
  readonly slots: Map<bigint, FakeSlot>
  pointer(): NativeAppContainerPointer
  writePtr(slot: NativeAppContainerPointer, value: NativeAppContainerPointer): void
  writeWide(slot: NativeAppContainerPointer, value: string): void
  makeWide(value: string): NativeAppContainerPointer
  textOf(slot: NativeAppContainerPointer): string | undefined
  readonly loaded: string[]
  readonly bound: string[]
}

/**
 * Build one fake Koffi surface whose bound functions dispatch to the supplied handlers.
 * @param overrides - handlers replacing the default successes.
 * @returns the fake Koffi module plus slot helpers.
 */
function fakeNative(
  overrides: Readonly<Record<string, (...args: unknown[]) => unknown>> = {},
): FakeNative {
  const slots = new Map<bigint, FakeSlot>()
  let next = 1n
  const pointer = (): NativeAppContainerPointer => {
    const value = next
    next += 1n
    slots.set(value, { kind: 'raw' })
    return value as NativeAppContainerPointer
  }
  const writePtr = (slot: NativeAppContainerPointer, value: NativeAppContainerPointer): void => {
    slots.set(slot, { kind: 'ptr', value })
  }
  const writeWide = (slot: NativeAppContainerPointer, value: string): void => {
    slots.set(slot, { kind: 'wide', value })
  }
  const makeWide = (value: string): NativeAppContainerPointer => {
    const p = pointer()
    slots.set(p, { kind: 'wide', value })
    return p
  }
  const textOf = (slot: NativeAppContainerPointer): string | undefined => {
    const entry = slots.get(slot)
    return entry?.kind === 'text' ? entry.value : undefined
  }
  const loaded: string[] = []
  const bound: string[] = []
  let handlers: Record<string, (...args: unknown[]) => unknown> = {}
  const koffi: NativeAppContainerKoffi = {
    load(name) {
      loaded.push(name)
      return {
        func(definition) {
          const name = /(\w+)\(/.exec(definition)?.[1] ?? definition
          bound.push(name)
          const handler = handlers[name]
          if (handler === undefined) throw new Error(`unexpected binding ${definition}`)
          return handler
        },
      }
    },
    alloc(type, count) {
      const p = pointer()
      if (type === 'uint32') slots.set(p, { kind: 'uint32', value: 0 })
      else if (type === 'uint16') slots.set(p, { kind: 'wide', value: '' })
      void count
      return p
    },
    decode(slot, offset, type) {
      const entry = slots.get(slot)
      if (type === 'uint16') {
        const text = entry?.kind === 'wide' ? entry.value : ''
        const index = offset / 2
        return index < text.length ? text.charCodeAt(index) : 0
      }
      if (type === 'void *') return entry?.kind === 'ptr' ? entry.value : 0n
      if (type === 'uint32') return entry?.kind === 'uint32' ? entry.value : 0
      return 0
    },
    encode(slot, type, value) {
      if (type === 'uint32') slots.set(slot, { kind: 'uint32', value: typeof value === 'number' ? value : 0 })
    },
    as(value, _type) {
      const p = pointer()
      const text = typeof value === 'number'
        ? String(value)
        : Buffer.isBuffer(value) ? value.toString('utf16le').replace(/\0+$/, '') : ''
      slots.set(p, { kind: 'text', value: text })
      return p
    },
  }
  const fake: FakeNative = { koffi, slots, pointer, writePtr, writeWide, makeWide, textOf, loaded, bound }
  handlers = {
    CreateAppContainerProfile: (...args: unknown[]) => {
      fake.writePtr(args[5] as NativeAppContainerPointer, fake.pointer())
      return 0
    },
    DeleteAppContainerProfile: () => 0,
    DeriveAppContainerSidFromAppContainerName: (...args: unknown[]) => {
      fake.writePtr(args[1] as NativeAppContainerPointer, fake.pointer())
      return 0
    },
    ConvertSidToStringSidW: (...args: unknown[]) => {
      fake.writePtr(args[1] as NativeAppContainerPointer, fake.makeWide('S-1-15-2-native'))
      return true
    },
    LocalFree: () => 0n,
    RegOpenKeyExW: (...args: unknown[]) => {
      fake.writePtr(args[4] as NativeAppContainerPointer, fake.pointer())
      return 0
    },
    RegEnumKeyExW: () => 259,
    RegQueryValueExW: () => 0,
    RegCloseKey: () => 0,
    ...overrides,
  }
  return fake
}

describe('native AppContainer profile bindings', () => {
  it('binds userenv, advapi32, and kernel32 and converts created and derived SIDs to strings', () => {
    const fake = fakeNative()
    const bindings = loadAppContainerProfileBindings(() => fake.koffi, 'win32')
    expect(fake.loaded).toEqual(['userenv.dll', 'advapi32.dll', 'kernel32.dll'])
    expect(fake.bound).toContain('CreateAppContainerProfile')
    expect(fake.bound).toContain('RegEnumKeyExW')
    expect(bindings.create('dsh-ac-x')).toEqual({ hr: 0, sid: 'S-1-15-2-native' })
    expect(bindings.deriveSid('dsh-ac-x')).toEqual({ hr: 0, sid: 'S-1-15-2-native' })
    expect(bindings.remove('dsh-ac-x')).toBe(0)
  })

  it('reports creation and derivation failures without converting a SID', () => {
    const fake = fakeNative({
      CreateAppContainerProfile: () => -1,
      DeriveAppContainerSidFromAppContainerName: () => -2,
    })
    const bindings = loadAppContainerProfileBindings(() => fake.koffi, 'win32')
    expect(bindings.create('x')).toEqual({ hr: -1 })
    expect(bindings.deriveSid('x')).toEqual({ hr: -2 })
  })

  it('reports a SID conversion failure', () => {
    const fake = fakeNative({ ConvertSidToStringSidW: () => false })
    const bindings = loadAppContainerProfileBindings(() => fake.koffi, 'win32')
    expect(() => bindings.create('x')).toThrow(expect.objectContaining({ code: 'PROFILE_CONVERT_SID' }))
  })

  it('enumerates mapping Moniker names and skips entries without a Moniker value', () => {
    const names = ['dsh-ac-one', 'dsh-ac-two']
    let index = 0
    const fake = fakeNative({
      RegEnumKeyExW: () => {
        const current = index
        index += 1
        return current < names.length ? 0 : 259
      },
      RegQueryValueExW: (...args: unknown[]) => {
        const current = index - 1
        const valueSlot = args[4] as NativeAppContainerPointer
        fake.writeWide(valueSlot, current === 0 ? 'dsh-ac-one' : 'dsh-ac-two')
        return 0
      },
    })
    const bindings = loadAppContainerProfileBindings(() => fake.koffi, 'win32')
    expect(bindings.listNames()).toEqual(names)
    const missing = fakeNative({
      RegEnumKeyExW: () => 0,
      RegQueryValueExW: () => 2,
    })
    expect(loadAppContainerProfileBindings(() => missing.koffi, 'win32').listNames()).toEqual([])
  })

  it('reports registry open, enumeration, and oversized-name failures', () => {
    const openFailure = fakeNative({ RegOpenKeyExW: () => 5 })
    expect(() => loadAppContainerProfileBindings(() => openFailure.koffi, 'win32').listNames()).toThrow(
      expect.objectContaining({ code: 'PROFILE_ENUMERATE', hresult: 5 }),
    )
    const enumFailure = fakeNative({ RegEnumKeyExW: () => 5 })
    expect(() => loadAppContainerProfileBindings(() => enumFailure.koffi, 'win32').listNames()).toThrow(
      expect.objectContaining({ code: 'PROFILE_ENUMERATE', hresult: 5 }),
    )
    const longName = 'x'.repeat(600)
    const oversized = fakeNative({
      RegEnumKeyExW: () => 0,
      RegQueryValueExW: (...args: unknown[]) => {
        oversized.writeWide(args[4] as NativeAppContainerPointer, longName)
        return 0
      },
    })
    expect(() => loadAppContainerProfileBindings(() => oversized.koffi, 'win32').listNames()).toThrow(
      expect.objectContaining({ code: 'PROFILE_ENUMERATE' }),
    )
  })
})

describe('AppContainer profile extension', () => {
  it('owns only profile ops and answers ensure and release requests', async () => {
    const { bindings } = fakeBindings()
    const manager = new AppContainerProfileManager({ bindings })
    const extension = createAppContainerProfileExtension({ manager })
    expect(extension.handles(APP_CONTAINER_PROFILE_ENSURE)).toBe(true)
    expect(extension.handles(APP_CONTAINER_PROFILE_RELEASE)).toBe(true)
    expect(extension.handles('fs.stat')).toBe(false)
    const ensured = await extension.execute({ id: 1, op: APP_CONTAINER_PROFILE_ENSURE, sessionKey: 's' }, new AbortController().signal)
    expect(ensured).toEqual({
      id: 1,
      ok: true,
      value: { profile: { name: appContainerProfileName('s'), sid: 'S-1-15-2-a' } },
    })
    const released = await extension.execute({ id: 2, op: APP_CONTAINER_PROFILE_RELEASE, sessionKey: 's' }, new AbortController().signal)
    expect(released).toEqual({ id: 2, ok: true, value: { released: true } })
    const absent = await extension.execute({ id: 3, op: APP_CONTAINER_PROFILE_RELEASE, sessionKey: 's' }, new AbortController().signal)
    expect(absent).toEqual({ id: 3, ok: true, value: { released: false } })
  })

  it('rejects malformed profile requests with INVALID_REQUEST', async () => {
    const { bindings } = fakeBindings()
    const extension = createAppContainerProfileExtension({
      manager: new AppContainerProfileManager({ bindings }),
    })
    const cases: unknown[] = [
      null,
      [],
      { id: 0, op: APP_CONTAINER_PROFILE_ENSURE, sessionKey: 's' },
      { id: 1, op: 'other', sessionKey: 's' },
      { id: 1, op: APP_CONTAINER_PROFILE_ENSURE, sessionKey: '' },
    ]
    for (const payload of cases) {
      await expect(extension.execute(payload as never, new AbortController().signal)).rejects.toMatchObject({
        code: 'INVALID_REQUEST',
      })
    }
  })

  it('releases only its own profiles on dispose and reports failures after trying the rest', async () => {
    const removed: string[] = []
    let failName: string | undefined = appContainerProfileName('a')
    const { bindings } = fakeBindings({
      remove: (name) => {
        removed.push(name)
        return failName !== undefined && (name === failName || name === appContainerProfileName('b')) ? -1 : 0
      },
    })
    const manager = new AppContainerProfileManager({ bindings })
    const extension = createAppContainerProfileExtension({ manager })
    const other = createAppContainerProfileExtension({ manager })
    await extension.execute({ id: 1, op: APP_CONTAINER_PROFILE_ENSURE, sessionKey: 'a' }, new AbortController().signal)
    await extension.execute({ id: 2, op: APP_CONTAINER_PROFILE_ENSURE, sessionKey: 'b' }, new AbortController().signal)
    await other.execute({ id: 3, op: APP_CONTAINER_PROFILE_ENSURE, sessionKey: 'c' }, new AbortController().signal)
    expect(() => { extension.dispose() }).toThrow(expect.objectContaining({ code: 'PROFILE_DELETE' }))
    expect(removed.sort()).toEqual([appContainerProfileName('a'), appContainerProfileName('b')].sort())
    extension.dispose()
    expect(names([manager.ensure('c')])).toEqual([appContainerProfileName('c')])
    failName = undefined
    other.dispose()
    manager.dispose()
  })

  it('fails a disposed extension with PROFILE_DISPOSED', async () => {
    const { bindings } = fakeBindings()
    const extension = createAppContainerProfileExtension({
      manager: new AppContainerProfileManager({ bindings }),
    })
    extension.dispose?.()
    await expect(extension.execute({ id: 1, op: APP_CONTAINER_PROFILE_ENSURE, sessionKey: 's' }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'PROFILE_DISPOSED' })
  })

  it('reports the disposal error class through the profile error constructor', () => {
    const error = new AppContainerProfileError('failed', 'PROFILE_DELETE', 5)
    expect(error.hresult).toBe(5)
    expect(error.name).toBe('AppContainerProfileError')
  })
})
