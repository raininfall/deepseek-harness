import koffi from 'koffi'
import { describe, expect, it, vi } from 'vitest'
import {
  EXTENDED_STARTUPINFO_PRESENT,
  PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
  SECURITY_CAPABILITIES_SIZE,
  STARTUPINFOEXW_ATTRIBUTE_LIST_OFFSET,
  STARTUPINFOEXW_SIZE,
  STARTUPINFOW_DWFLAGS_OFFSET,
  STARTUPINFOW_HSTD_INPUT_OFFSET,
  STARTUPINFOW_HSTD_OUTPUT_OFFSET,
  STARTUPINFOW_WSHOWWINDOW_OFFSET,
} from '../src/abi.ts'
import { encodeStartupInfoEx, processInformationType } from '../src/ffi.ts'
import {
  spawnAppContainerJobProcess,
  Win32Error,
  type AppContainerProcessBindings,
  type AppContainerProcessSpawnOptions,
  type NativePtr,
} from '../src/index.ts'

function options(overrides: Partial<AppContainerProcessSpawnOptions> = {}): AppContainerProcessSpawnOptions {
  return {
    command: 'probe.exe',
    applicationName: 'C:\\resolved\\probe.exe',
    args: [],
    cwd: 'C:\\work',
    env: {},
    stdio: { stdin: 4, stdout: 5, stderr: 6 },
    appContainerSid: 0x1234n as NativePtr,
    ...overrides,
  }
}

function baseApi(overrides: Partial<AppContainerProcessBindings> = {}): {
  api: AppContainerProcessBindings
  initialize: ReturnType<typeof vi.fn>
  update: ReturnType<typeof vi.fn>
  remove: ReturnType<typeof vi.fn>
  create: ReturnType<typeof vi.fn>
} {
  const initialize = vi.fn((list: NativePtr | null, _count: number, _flags: number, sizeSlot: NativePtr) => {
    if (list === null) {
      koffi.encode(sizeSlot, 'size_t', 64)
      return 0
    }
    return 1
  })
  const update = vi.fn(() => 1)
  const remove = vi.fn()
  const create = vi.fn((_app, _line, _pa, _ta, _inherit, _flags, _env, _cwd, _startup, info) => {
    koffi.encode(info, processInformationType(), {
      hProcess: 60n,
      hThread: 61n,
      dwProcessId: 1234,
      dwThreadId: 5678,
    })
    return 1
  })
  const api = {
    createJobObjectW: vi.fn(() => 50n),
    setInformationJobObject: vi.fn(() => 1),
    assignProcessToJobObject: vi.fn(() => 1),
    resumeThread: vi.fn(() => 0),
    terminateProcess: vi.fn(() => 1),
    terminateJobObject: vi.fn(() => 1),
    waitForSingleObject: vi.fn(() => 0),
    getExitCodeProcess: vi.fn(() => 1),
    closeHandle: vi.fn(() => 1),
    getLastError: vi.fn(() => 5),
    formatMessageW: vi.fn(() => 0),
    getStdHandle: vi.fn((selector: number) => BigInt(100 - selector)),
    uvGetOsfhandle: vi.fn((fileDescriptor: number) => BigInt(100 + fileDescriptor)),
    setHandleInformation: vi.fn(() => 1),
    getFileType: vi.fn(() => 3),
    createPipe: vi.fn(() => 0),
    readFile: vi.fn(() => 0),
    peekNamedPipe: vi.fn(() => 0),
    queryInformationJobObject: vi.fn(() => 1),
    createProcessAsUserW: vi.fn(() => 0),
    createProcessW: vi.fn(() => 0),
    createProcessExW: create,
    initializeProcThreadAttributeList: initialize,
    updateProcThreadAttribute: update,
    deleteProcThreadAttributeList: remove,
    ...overrides,
  } as AppContainerProcessBindings
  return { api, initialize, update, remove, create }
}

describe('spawnAppContainerJobProcess', () => {
  it('launches with SECURITY_CAPABILITIES in an EXTENDED_STARTUPINFO list and releases the attributes', () => {
    const { api, initialize, update, remove, create } = baseApi()
    let listPointer: NativePtr | undefined
    let capabilityPointer: NativePtr | undefined
    const observed: {
      cb?: number
      flags?: number
      showWindow?: number
      hStdIn?: unknown
      hStdOut?: unknown
      hStdErr?: unknown
      attributeList?: unknown
      capabilitySid?: unknown
      creationFlags?: number
      command?: string
      cwd?: string
    } = {}
    create.mockImplementation((_app, _line, _pa, _ta, _inherit, _flags, _env, _cwd, startup: NativePtr, info: NativePtr) => {
      observed.cb = Number(koffi.decode(startup, 0, 'uint32'))
      observed.flags = Number(koffi.decode(startup, STARTUPINFOW_DWFLAGS_OFFSET, 'uint32'))
      observed.showWindow = Number(koffi.decode(startup, STARTUPINFOW_WSHOWWINDOW_OFFSET, 'uint16'))
      observed.hStdIn = koffi.decode(startup, STARTUPINFOW_HSTD_INPUT_OFFSET, 'void *')
      observed.hStdOut = koffi.decode(startup, STARTUPINFOW_HSTD_OUTPUT_OFFSET, 'void *')
      observed.hStdErr = koffi.decode(startup, 96, 'void *')
      observed.attributeList = koffi.decode(startup, STARTUPINFOEXW_ATTRIBUTE_LIST_OFFSET, 'void *')
      observed.capabilitySid = koffi.decode(capabilityPointer, 'void *')
      observed.creationFlags = _flags as number
      observed.command = _line as string
      observed.cwd = _cwd as string
      koffi.encode(info, processInformationType(), {
        hProcess: 60n, hThread: 61n, dwProcessId: 1234, dwThreadId: 5678,
      })
      return 1
    })
    initialize.mockImplementation((list: NativePtr | null, _count: number, _flags: number, sizeSlot: NativePtr) => {
      if (list === null) {
        koffi.encode(sizeSlot, 'size_t', 64)
        return 0
      }
      listPointer = list
      return 1
    })
    update.mockImplementation((list: NativePtr, _flags: number, attribute: number, value: NativePtr, size: number) => {
      expect(list).toBe(listPointer)
      expect(attribute).toBe(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES)
      expect(size).toBe(SECURITY_CAPABILITIES_SIZE)
      capabilityPointer = value
      return 1
    })

    expect(spawnAppContainerJobProcess(api, options())).toEqual({ pid: 1234, process: 60n, job: 50n })

    expect(observed.cb).toBe(STARTUPINFOEXW_SIZE)
    expect(observed.flags).toBe(0x101)
    expect(observed.showWindow).toBe(0)
    expect(observed.hStdIn).toBe(104n)
    expect(observed.hStdOut).toBe(105n)
    expect(observed.hStdErr).toBe(106n)
    expect(observed.attributeList).toBe(listPointer)
    expect(observed.capabilitySid).toBe(0x1234n)
    expect(observed.creationFlags).toBe(EXTENDED_STARTUPINFO_PRESENT | 0x4 | 0x400)
    expect(observed.command).toBe('probe.exe')
    expect(observed.cwd).toBe('C:\\work')
    expect(create).toHaveBeenCalled()
    expect(remove).toHaveBeenCalledWith(listPointer)
  })

  it('refuses the inherited control descriptor for an AppContainer launch', () => {
    const { api, create } = baseApi()
    expect(() => spawnAppContainerJobProcess(api, options({
      stdio: { stdin: 4, stdout: 5, stderr: 6, control: 7 },
    }))).toThrow('AppContainer launch does not support the inherited control descriptor')
    expect(create).not.toHaveBeenCalled()
  })

  it('reports an unusable attribute-list size before allocating a list', () => {
    const { api, create } = baseApi({
      initializeProcThreadAttributeList: vi.fn(() => 0),
    })
    expect(() => spawnAppContainerJobProcess(api, options())).toThrow(/unusable list size/u)
    expect(create).not.toHaveBeenCalled()
  })

  it('reports a failed attribute-list initialization', () => {
    const initialize = vi.fn((list: NativePtr | null, _count: number, _flags: number, sizeSlot: NativePtr) => {
      if (list === null) {
        koffi.encode(sizeSlot, 'size_t', 64)
        return 0
      }
      return 0
    })
    const { api, create } = baseApi({ initializeProcThreadAttributeList: initialize })
    let caught: unknown
    try {
      spawnAppContainerJobProcess(api, options())
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Win32Error)
    expect((caught as Win32Error).api).toBe('InitializeProcThreadAttributeList')
    expect(create).not.toHaveBeenCalled()
  })

  it('reports a failed attribute update and never creates the process', () => {
    const { api, create } = baseApi({
      updateProcThreadAttribute: vi.fn(() => 0),
    })
    let caught: unknown
    try {
      spawnAppContainerJobProcess(api, options())
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Win32Error)
    expect((caught as Win32Error).api).toBe('UpdateProcThreadAttribute')
    expect(create).not.toHaveBeenCalled()
  })
})

describe('encodeStartupInfoEx layout', () => {
  it('writes the attribute list after the STARTUPINFOW fields', () => {
    const pointer = koffi.alloc('uint8', STARTUPINFOEXW_SIZE) as NativePtr
    encodeStartupInfoEx(pointer, {
      cb: STARTUPINFOEXW_SIZE,
      dwFlags: 0x101,
      wShowWindow: 0,
      hStdInput: 1n as NativePtr,
      hStdOutput: 2n as NativePtr,
      hStdError: 3n as NativePtr,
    }, 4n as NativePtr)
    expect(Number(koffi.decode(pointer, 'uint32'))).toBe(STARTUPINFOEXW_SIZE)
    expect(koffi.decode(pointer, STARTUPINFOEXW_ATTRIBUTE_LIST_OFFSET, 'void *')).toBe(4n)
  })
})
