/**
 * Per-session AppContainer profile lifecycle for the Windows execution endpoint.
 *
 * A confined Windows process runs under an AppContainer SID. Each session receives one profile
 * derived from its session key and the helper deletes it when the session ends. Profiles that
 * survive an interrupted helper are removed by a startup sweep over the profiles whose names
 * carry this endpoint's prefix, so no profile accumulates across runs.
 *
 * The helper owns the profile lifecycle; the host sends `appcontainer-profile.*` requests over
 * the existing endpoint frame protocol. Profile creation, deletion, and enumeration go through
 * userenv and advapi32, so the binding table stays structural and testable without Windows.
 * @module @deepseek-ai/dsh-windows-endpoint/appcontainer-profile
 */
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { EndpointPrimitiveExtension } from './helper.ts'

/** Prefix every profile created by this endpoint carries, so an orphan sweep can recognize it. */
export const APP_CONTAINER_PROFILE_PREFIX = 'dsh-ac-'

/** Wire `op` that creates or adopts the profile for one session. */
export const APP_CONTAINER_PROFILE_ENSURE = 'appcontainer-profile.ensure'

/** Wire `op` that deletes the profile for one session. */
export const APP_CONTAINER_PROFILE_RELEASE = 'appcontainer-profile.release'

/** Every wire `op` the profile family owns. */
export const APP_CONTAINER_PROFILE_OPS: ReadonlySet<string> = new Set([
  APP_CONTAINER_PROFILE_ENSURE,
  APP_CONTAINER_PROFILE_RELEASE,
])

/** Hex characters of the SHA-256 digest that identifies one session's profile. */
const PROFILE_HASH_CHARS = 32

/** `S_OK` as an unsigned HRESULT. */
const S_OK = 0

/** `HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS)`: the profile already existed before this call. */
const HRESULT_ALREADY_EXISTS = 0x800700b7

/** `ERROR_NO_MORE_ITEMS`: the registry enumeration has no further subkeys. */
const ERROR_NO_MORE_ITEMS = 259

/** `HKEY_CURRENT_USER` as the unsigned registry handle value. */
const HKEY_CURRENT_USER = 0x80000001

/** Read access needed to enumerate the AppContainer mapping subkeys and their values. */
const KEY_READ = 0x20019

/** Maximum UTF-16 code units read from one registry name buffer. */
const REGISTRY_NAME_LIMIT = 256

/** Maximum UTF-16 code units read from one registry value buffer. */
const REGISTRY_VALUE_LIMIT = 512

/** Registry path holding one subkey per AppContainer SID, with its `Moniker` value. */
const MAPPINGS_KEY = 'Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppContainer\\Mappings'

/** Failure classes the profile lifecycle reports. */
export type AppContainerProfileErrorCode =
  | 'WIN32_UNAVAILABLE'
  | 'PROFILE_CREATE'
  | 'PROFILE_DERIVE_SID'
  | 'PROFILE_CONVERT_SID'
  | 'PROFILE_DELETE'
  | 'PROFILE_ENUMERATE'
  | 'INVALID_REQUEST'
  | 'PROFILE_DISPOSED'

/** An AppContainer profile operation that failed, carrying the HRESULT when one was returned. */
export class AppContainerProfileError extends HarnessError {
  /** Stable failure class callers route on rather than parsing the message. */
  declare readonly code: AppContainerProfileErrorCode
  /** HRESULT the failing Win32 call returned, when it returned one. */
  readonly hresult: number | undefined

  /**
   * @param message - what failed and on which operation.
   * @param code - failure class.
   * @param hresult - HRESULT the failing call reported, when available.
   * @param options - standard error options, such as `cause`.
   */
  constructor(message: string, code: AppContainerProfileErrorCode, hresult?: number, options?: ErrorOptions) {
    super(message, code, options)
    this.hresult = hresult
  }
}

/** One live session profile: its Windows profile name and AppContainer SID string. */
export interface AppContainerProfileHandle {
  /** Profile name derived from the session key. */
  readonly name: string
  /** AppContainer SID string, such as `S-1-15-2-...`, used for file-system grants. */
  readonly sid: string
}

/** Result of creating or deriving one profile through the native bindings. */
export interface AppContainerProfileLookup {
  /** Signed HRESULT returned by the Win32 call. */
  readonly hr: number
  /** AppContainer SID string when the call succeeded. */
  readonly sid?: string
}

/** The profile lifecycle calls consumed from userenv32 and advapi32. */
export interface AppContainerProfileBindings {
  /**
   * Create or adopt a profile with the given name.
   * @param name - profile name; the display name and description repeat it.
   * @returns the HRESULT and SID on success.
   */
  create(name: string): AppContainerProfileLookup
  /**
   * Derive the AppContainer SID of an existing profile from its name.
   * @param name - profile name.
   * @returns the HRESULT and SID on success.
   */
  deriveSid(name: string): AppContainerProfileLookup
  /**
   * Delete a profile by name; deleting a missing profile succeeds.
   * @param name - profile name.
   * @returns the HRESULT.
   */
  remove(name: string): number
  /**
   * List the Moniker names of all registered AppContainer mappings.
   * @returns every profile name registered for the current user.
   */
  listNames(): string[]
}

/** Loading surface of the Koffi module used by the native bindings. */
export interface NativeAppContainerKoffi {
  /** Load one system library. */
  load(name: string): NativeAppContainerLibrary
  /** Allocate one native value. */
  alloc(type: string, count: number): NativeAppContainerPointer
  /** Decode one native value at a byte offset. */
  decode(pointer: NativeAppContainerPointer, offset: number, type: string): unknown
  /** Write one native value at a pointer. */
  encode(pointer: NativeAppContainerPointer, type: string, value: unknown): void
  /** Reinterpret a JavaScript value as a native pointer. */
  as(value: unknown, type: string): NativeAppContainerPointer
}

/** A loaded Win32 library as Koffi exposes it. */
export interface NativeAppContainerLibrary {
  /**
   * Bind one exported function.
   * @param definition - Koffi C declaration.
   * @returns the native callable.
   */
  func(definition: string): unknown
}

declare const appContainerPointer: unique symbol

/** Opaque native pointer returned by Koffi. */
export type NativeAppContainerPointer = bigint & {
  readonly [appContainerPointer]: true
}

/** Resolves one module by id, as Node's `createRequire` does. */
export type LoadAppContainerModule = (id: string) => unknown

/**
 * Derive the profile name for a session key.
 * @param sessionKey - stable session identifier supplied by the host.
 * @param prefix - profile name prefix; defaults to {@link APP_CONTAINER_PROFILE_PREFIX}.
 * @returns a valid Windows profile name that starts with the prefix.
 */
export function appContainerProfileName(
  sessionKey: string,
  prefix: string = APP_CONTAINER_PROFILE_PREFIX,
): string {
  const digest = createHash('sha256').update(sessionKey, 'utf8').digest('hex').slice(0, PROFILE_HASH_CHARS)
  return `${prefix}${digest}`
}

/**
 * Format one HRESULT for diagnostics.
 * @param hr - signed HRESULT value.
 * @returns the unsigned hexadecimal form, such as `0x800700b7`.
 */
function hresultText(hr: number): string {
  return `0x${(hr >>> 0).toString(16)}`
}

/**
 * Read one NUL-terminated UTF-16 string from a native pointer.
 * @param koffi - loaded Koffi surface.
 * @param pointer - pointer to the first UTF-16 code unit.
 * @param limit - maximum code units to read before reporting failure.
 * @returns the decoded string.
 */
function decodeWide(koffi: NativeAppContainerKoffi, pointer: NativeAppContainerPointer, limit: number): string {
  let text = ''
  for (let index = 0; index < limit; index += 1) {
    const unit = koffi.decode(pointer, index * 2, 'uint16')
    if (unit === 0) return text
    /* v8 ignore next -- koffi decodes uint16 as a number. */
    text += String.fromCharCode(typeof unit === 'number' ? unit : 0)
  }
  throw new AppContainerProfileError('registry string exceeds its fixed buffer', 'PROFILE_ENUMERATE')
}

/** Bind the userenv, advapi32, and kernel32 calls the profile lifecycle needs. */
interface NativeProfileApi {
  create(name: string): AppContainerProfileLookup
  deriveSid(name: string): AppContainerProfileLookup
  remove(name: string): number
  listNames(): string[]
}

/**
 * Build the profile bindings over one loaded Koffi module.
 * @param koffi - Koffi surface used to bind and call Win32.
 * @returns the native profile API.
 */
function bindNativeProfileApi(koffi: NativeAppContainerKoffi): NativeProfileApi {
  const userenv = koffi.load('userenv.dll')
  const advapi = koffi.load('advapi32.dll')
  const kernel = koffi.load('kernel32.dll')
  const createProfile = userenv.func(
    'int32 __stdcall CreateAppContainerProfile(str16,str16,str16,void *,uint32,void **)',
  ) as (name: string, displayName: string, description: string, capabilities: null, count: number, out: NativeAppContainerPointer) => number
  const deleteProfile = userenv.func('int32 __stdcall DeleteAppContainerProfile(str16)') as (name: string) => number
  const deriveSid = userenv.func(
    'int32 __stdcall DeriveAppContainerSidFromAppContainerName(str16,void **)',
  ) as (name: string, out: NativeAppContainerPointer) => number
  const convertSid = advapi.func('bool __stdcall ConvertSidToStringSidW(void *,void **)') as (
    sid: NativeAppContainerPointer,
    out: NativeAppContainerPointer,
  ) => boolean
  const localFree = kernel.func('void * __stdcall LocalFree(void *)') as (pointer: NativeAppContainerPointer) => unknown
  const regOpen = advapi.func('int32 __stdcall RegOpenKeyExW(void *,void *,uint32,uint32,void *)') as (
    key: NativeAppContainerPointer,
    subkey: NativeAppContainerPointer,
    options: number,
    access: number,
    out: NativeAppContainerPointer,
  ) => number
  const regEnum = advapi.func(
    'int32 __stdcall RegEnumKeyExW(void *,uint32,void *,void *,void *,void *,void *,void *)',
  ) as (
    key: NativeAppContainerPointer,
    index: number,
    name: NativeAppContainerPointer,
    length: NativeAppContainerPointer,
    reserved: null,
    className: null,
    classLength: null,
    lastWrite: null,
  ) => number
  const regQuery = advapi.func('int32 __stdcall RegQueryValueExW(void *,void *,void *,void *,void *,void *)') as (
    key: NativeAppContainerPointer,
    name: NativeAppContainerPointer,
    reserved: null,
    type: null,
    data: NativeAppContainerPointer,
    length: NativeAppContainerPointer,
  ) => number
  const regClose = advapi.func('int32 __stdcall RegCloseKey(void *)') as (key: NativeAppContainerPointer) => number

  const sidText = (sid: NativeAppContainerPointer): string => {
    const out = koffi.alloc('void *', 1)
    if (!convertSid(sid, out)) {
      throw new AppContainerProfileError('ConvertSidToStringSidW failed', 'PROFILE_CONVERT_SID')
    }
    const textPointer = koffi.decode(out, 0, 'void *') as NativeAppContainerPointer
    try {
      return decodeWide(koffi, textPointer, 256)
    } finally {
      localFree(textPointer)
    }
  }

  const lookup = (hr: number, out: NativeAppContainerPointer): AppContainerProfileLookup => {
    if ((hr >>> 0) !== S_OK) return { hr }
    const sid = koffi.decode(out, 0, 'void *') as NativeAppContainerPointer
    return { hr, sid: sidText(sid) }
  }

  return {
    create(name) {
      const out = koffi.alloc('void *', 1)
      return lookup(createProfile(name, name, name, null, 0, out), out)
    },
    deriveSid(name) {
      const out = koffi.alloc('void *', 1)
      return lookup(deriveSid(name, out), out)
    },
    remove(name) {
      return deleteProfile(name)
    },
    listNames() {
      const handle = koffi.alloc('void *', 1)
      const openHr = regOpen(
        koffi.as(HKEY_CURRENT_USER, 'void *'),
        koffi.as(Buffer.from(`${MAPPINGS_KEY}\0`, 'utf16le'), 'void *'),
        0,
        KEY_READ,
        handle,
      )
      if (openHr !== 0) {
        throw new AppContainerProfileError(
          `RegOpenKeyExW could not open the AppContainer mappings key (${hresultText(openHr)})`,
          'PROFILE_ENUMERATE',
          openHr,
        )
      }
      const key = koffi.decode(handle, 0, 'void *') as NativeAppContainerPointer
      const names: string[] = []
      try {
        for (let index = 0; index < 65536; index += 1) {
          const nameBuffer = koffi.alloc('uint16', REGISTRY_NAME_LIMIT)
          const nameLength = koffi.alloc('uint32', 1)
          koffi.encode(nameLength, 'uint32', REGISTRY_NAME_LIMIT - 1)
          const status = regEnum(key, index, nameBuffer, nameLength, null, null, null, null)
          if (status === ERROR_NO_MORE_ITEMS) break
          if (status !== 0) {
            throw new AppContainerProfileError(
              `RegEnumKeyExW failed while enumerating AppContainer mappings (${hresultText(status)})`,
              'PROFILE_ENUMERATE',
              status,
            )
          }
          const valueBuffer = koffi.alloc('uint16', REGISTRY_VALUE_LIMIT)
          const valueLength = koffi.alloc('uint32', 1)
          koffi.encode(valueLength, 'uint32', REGISTRY_VALUE_LIMIT * 2)
          const query = regQuery(
            key,
            koffi.as(Buffer.from('Moniker\0', 'utf16le'), 'void *'),
            null,
            null,
            valueBuffer,
            valueLength,
          )
          if (query === 0) names.push(decodeWide(koffi, valueBuffer, REGISTRY_VALUE_LIMIT))
        }
      } finally {
        regClose(key)
      }
      return names
    },
  }
}

/**
 * Load the native AppContainer profile bindings through Koffi.
 * @param loadModule - module resolver; tests supply a stand-in Koffi.
 * @param platform - platform to bind for; defaults to the current one.
 * @returns the profile bindings for that platform.
 * @throws AppContainerProfileError with code `WIN32_UNAVAILABLE` off Windows.
 */
export function loadAppContainerProfileBindings(
  loadModule: LoadAppContainerModule = createRequire(import.meta.url),
  platform: NodeJS.Platform = process.platform,
): AppContainerProfileBindings {
  if (platform !== 'win32') {
    throw new AppContainerProfileError(
      `AppContainer profiles are unavailable on ${platform}`,
      'WIN32_UNAVAILABLE',
    )
  }
  // Koffi's own module types describe its full surface; the binding table is the typed view.
  const koffi = loadModule('koffi') as NativeAppContainerKoffi
  return bindNativeProfileApi(koffi)
}

/** Settings and test seams for one profile manager. */
export interface AppContainerProfileManagerOptions {
  /** Platform to bind for; defaults to the current one. */
  readonly platform?: NodeJS.Platform
  /** Profile name prefix; defaults to {@link APP_CONTAINER_PROFILE_PREFIX}. */
  readonly prefix?: string
  /** Prebuilt bindings; tests supply a stand-in instead of Koffi. */
  readonly bindings?: AppContainerProfileBindings
  /** Module resolver used when bindings are absent. */
  readonly loadModule?: LoadAppContainerModule
}

/**
 * Own the AppContainer profiles of one endpoint helper.
 *
 * `ensure` creates or adopts the profile for a session and records it as live; `release` deletes
 * one session's profile; `sweepOrphans` deletes every prefixed profile that is not live; and
 * `dispose` releases every remaining live profile. Methods are synchronous because the helper
 * calls them between frame dispatches on its event loop.
 */
export class AppContainerProfileManager {
  private readonly prefix: string
  private readonly live = new Map<string, AppContainerProfileHandle>()
  private readonly platform: NodeJS.Platform
  private readonly loadModule: LoadAppContainerModule
  private bindings: AppContainerProfileBindings | undefined

  /**
   * @param options - platform, prefix, and test seams.
   */
  constructor(options: AppContainerProfileManagerOptions = {}) {
    this.platform = options.platform ?? process.platform
    this.prefix = options.prefix ?? APP_CONTAINER_PROFILE_PREFIX
    this.bindings = options.bindings
    this.loadModule = options.loadModule ?? createRequire(import.meta.url)
  }

  /** Resolve the bindings, loading the native table on first use. */
  private api(): AppContainerProfileBindings {
    if (this.bindings === undefined) {
      this.bindings = loadAppContainerProfileBindings(this.loadModule, this.platform)
    }
    return this.bindings
  }

  /**
   * Create or adopt the profile for one session and record it as live.
   * @param sessionKey - stable session identifier supplied by the host.
   * @returns the live profile's name and SID.
   * @throws AppContainerProfileError when the profile cannot be created or resolved.
   */
  ensure(sessionKey: string): AppContainerProfileHandle {
    if (typeof sessionKey !== 'string' || sessionKey.length === 0) {
      throw new AppContainerProfileError('a profile session key must be a non-empty string', 'INVALID_REQUEST')
    }
    const existing = this.live.get(sessionKey)
    if (existing !== undefined) return existing
    const name = appContainerProfileName(sessionKey, this.prefix)
    const api = this.api()
    const created = api.create(name)
    let sid: string | undefined
    if ((created.hr >>> 0) === S_OK) {
      sid = created.sid
    } else if ((created.hr >>> 0) === HRESULT_ALREADY_EXISTS) {
      const derived = api.deriveSid(name)
      if ((derived.hr >>> 0) !== S_OK || derived.sid === undefined) {
        throw new AppContainerProfileError(
          `DeriveAppContainerSidFromAppContainerName failed for ${name} (${hresultText(derived.hr)})`,
          'PROFILE_DERIVE_SID',
          derived.hr,
        )
      }
      sid = derived.sid
    } else {
      throw new AppContainerProfileError(
        `CreateAppContainerProfile failed for ${name} (${hresultText(created.hr)})`,
        'PROFILE_CREATE',
        created.hr,
      )
    }
    if (sid === undefined || sid.length === 0) {
      throw new AppContainerProfileError(
        `CreateAppContainerProfile returned no SID for ${name}`,
        'PROFILE_CREATE',
        created.hr,
      )
    }
    const handle: AppContainerProfileHandle = { name, sid }
    this.live.set(sessionKey, handle)
    return handle
  }

  /**
   * Delete one session's live profile and forget it.
   * @param sessionKey - session identifier whose profile should be removed.
   * @returns true when a live profile existed and was deleted.
   * @throws AppContainerProfileError when deletion fails; the profile stays live for retry.
   */
  release(sessionKey: string): boolean {
    const handle = this.live.get(sessionKey)
    if (handle === undefined) return false
    this.deleteProfile(handle.name)
    this.live.delete(sessionKey)
    return true
  }

  /**
   * Delete every prefixed profile that is not live in this manager.
   * @returns the profile names that were removed.
   * @throws AppContainerProfileError when enumeration or deletion fails.
   */
  sweepOrphans(): string[] {
    const api = this.api()
    const liveNames = new Set([...this.live.values()].map(handle => handle.name))
    const orphans = api.listNames().filter(name => name.startsWith(this.prefix) && !liveNames.has(name))
    for (const name of orphans) this.deleteProfile(name)
    return orphans
  }

  /**
   * Delete every live profile; continues past failures and throws the first one.
   * @throws AppContainerProfileError when any deletion fails.
   */
  dispose(): void {
    const handles = [...this.live.entries()]
    this.live.clear()
    let firstError: unknown
    let failed = false
    for (const [, handle] of handles) {
      try {
        this.deleteProfile(handle.name)
      } catch (error) {
        if (!failed) {
          failed = true
          firstError = error
        }
      }
    }
    if (failed) throw firstError
  }

  /** Delete one named profile and translate a failed HRESULT into a typed error. */
  private deleteProfile(name: string): void {
    const hr = this.api().remove(name)
    if (hr < 0) {
      throw new AppContainerProfileError(
        `DeleteAppContainerProfile failed for ${name} (${hresultText(hr)})`,
        'PROFILE_DELETE',
        hr,
      )
    }
  }
}

/** Options for one helper-side AppContainer profile extension. */
export interface AppContainerProfileHelperOptions {
  /** Manager shared by the helper's channels. */
  readonly manager: AppContainerProfileManager
}

/** Request shape for the `appcontainer-profile.*` wire family. */
type ProfileRequest = {
  readonly id: number
  readonly op: typeof APP_CONTAINER_PROFILE_ENSURE | typeof APP_CONTAINER_PROFILE_RELEASE
  readonly sessionKey: string
}

/**
 * Parse one `appcontainer-profile.*` request payload.
 * @param payload - JSON body of a request frame.
 * @returns the validated request.
 * @throws AppContainerProfileError with code `INVALID_REQUEST` when the fields are invalid.
 */
function parseProfileRequest(payload: JsonValue): ProfileRequest {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new AppContainerProfileError('request body must be a JSON object', 'INVALID_REQUEST')
  }
  const id = payload.id
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) {
    throw new AppContainerProfileError('request id must be an integer of at least 1', 'INVALID_REQUEST')
  }
  const op = payload.op
  if (op !== APP_CONTAINER_PROFILE_ENSURE && op !== APP_CONTAINER_PROFILE_RELEASE) {
    throw new AppContainerProfileError('request op is not an AppContainer profile operation', 'INVALID_REQUEST')
  }
  const sessionKey = payload.sessionKey
  if (typeof sessionKey !== 'string' || sessionKey.length === 0) {
    throw new AppContainerProfileError('sessionKey must be a non-empty string', 'INVALID_REQUEST')
  }
  return { id, op, sessionKey }
}

/**
 * Create the helper-side AppContainer profile extension for one endpoint channel.
 * @param options - manager that owns the helper's profiles.
 * @returns the extension to pass to `attachEndpointHelper`.
 */
export function createAppContainerProfileExtension(
  options: AppContainerProfileHelperOptions,
): AppContainerProfileExtension {
  return new AppContainerProfileExtension(options.manager)
}

/** AppContainer profile request family served on one endpoint channel. */
class AppContainerProfileExtension implements EndpointPrimitiveExtension {
  private readonly manager: AppContainerProfileManager
  /** Sessions this channel prepared; only those are released when this channel closes. */
  private readonly owned = new Set<string>()
  private disposed = false

  /**
   * @param manager - manager that owns the helper's profiles.
   */
  constructor(manager: AppContainerProfileManager) {
    this.manager = manager
  }

  /**
   * @param op - request op the helper received.
   * @returns whether this extension owns the request.
   */
  handles(op: string): boolean {
    return APP_CONTAINER_PROFILE_OPS.has(op)
  }

  /**
   * Execute one AppContainer profile request.
   * @param payload - JSON body of the request frame.
   * @returns the response body echoing the request id.
   */
  execute(payload: JsonValue, _signal?: AbortSignal): Promise<JsonValue> {
    return Promise.resolve().then(() => {
      if (this.disposed) {
        throw new AppContainerProfileError('the AppContainer profile extension was disposed', 'PROFILE_DISPOSED')
      }
      const request = parseProfileRequest(payload)
      if (request.op === APP_CONTAINER_PROFILE_ENSURE) {
        const profile = this.manager.ensure(request.sessionKey)
        this.owned.add(request.sessionKey)
        return {
          id: request.id,
          ok: true,
          value: { profile: { name: profile.name, sid: profile.sid } },
        }
      }
      const released = this.manager.release(request.sessionKey)
      if (released) this.owned.delete(request.sessionKey)
      return { id: request.id, ok: true, value: { released } }
    })
  }

  /** Delete every profile this channel prepared; continues past failures and throws the first. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    let firstError: unknown
    let failed = false
    for (const sessionKey of [...this.owned]) {
      try {
        this.manager.release(sessionKey)
        this.owned.delete(sessionKey)
      } catch (error) {
        if (!failed) {
          failed = true
          firstError = error
        }
      }
    }
    if (failed) throw firstError
  }
}
