import { describe, expect, it } from 'vitest'
import {
  Win32JobError,
  assignProcessToJob,
  bindJobApi,
  closeJob,
  createJobHost,
  createKillOnCloseJob,
  loadWin32JobApi,
  loadWindowsJobHost,
  terminateJob,
  type JobHandle,
  type Win32JobApi,
  type Win32Library,
} from '../src/win32-job.ts'

/** Brand one stand-in Job handle; native handles are opaque, so any value identifies one. */
const job = (value: bigint): JobHandle => value as JobHandle

/** Calls one fake binding table recorded. */
interface RecordedCalls {
  readonly calls: Array<{ readonly name: string; readonly args: readonly unknown[] }>
}

/**
 * Build a library whose bindings run the supplied behavior.
 * @param behaviors - one function per bound Win32 name.
 * @returns calls the bindings received plus the stand-in library.
 */
function fakeLibrary(
  behaviors: Readonly<Record<string, (...args: never[]) => unknown>>,
): Win32Library & RecordedCalls {
  const calls: Array<{ readonly name: string; readonly args: readonly unknown[] }> = []
  return {
    calls,
    func: (definition: string) => {
      const name = /(\w+)\(/.exec(definition)?.[1] ?? definition
      const behavior = behaviors[name]
      if (behavior === undefined) throw new Error(`unexpected binding ${definition}`)
      return (...args: never[]) => {
        calls.push({ name, args })
        return behavior(...args)
      }
    },
  }
}

/** A binding table whose Job creation and configuration succeed. */
function workingApi(overrides: Partial<Win32JobApi> = {}): Win32JobApi {
  return {
    createJobObjectW: () => job(1n),
    setInformationJobObject: () => 1,
    openProcess: () => job(2n),
    assignProcessToJobObject: () => 1,
    terminateJobObject: () => 1,
    closeHandle: () => 1,
    getLastError: () => 87,
    ...overrides,
  }
}

describe('Win32 Job binding table', () => {
  it('binds the kernel32 calls the Job lifecycle uses', () => {
    const names: string[] = []
    const library: Win32Library = {
      func: (definition: string) => {
        names.push(definition)
        return () => 0
      },
    }
    const api = bindJobApi(library)
    expect(Object.keys(api).sort()).toEqual([
      'assignProcessToJobObject',
      'closeHandle',
      'createJobObjectW',
      'getLastError',
      'openProcess',
      'setInformationJobObject',
      'terminateJobObject',
    ])
    expect(names.some(definition => definition.startsWith('void *CreateJobObjectW'))).toBe(true)
  })
})

describe('kill-on-close Job creation', () => {
  it('creates a Job and enables KILL_ON_JOB_CLOSE in its extended limit record', () => {
    let information: Buffer | undefined
    let class_ = -1
    const api = workingApi({
      setInformationJobObject: (_job, informationClass, record, length) => {
        class_ = informationClass
        information = record.subarray(0, length)
        return 1
      },
    })
    const created = createKillOnCloseJob(api)
    expect(created).toBe(job(1n))
    expect(class_).toBe(9)
    expect(information?.length).toBe(144)
    expect(information?.readUInt32LE(16)).toBe(0x2000)
  })

  it('reports a failed Job creation with its Win32 code', () => {
    const api = workingApi({ createJobObjectW: () => null, getLastError: () => 5 })
    let failure: unknown
    try {
      createKillOnCloseJob(api)
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(Win32JobError)
    expect(failure).toMatchObject({ code: 'JOB_CREATE', win32Code: 5 })
  })

  it('closes the Job when its limit record cannot be applied', () => {
    const closed: JobHandle[] = []
    const api = workingApi({
      setInformationJobObject: () => 0,
      closeHandle: (value) => {
        closed.push(value)
        return 1
      },
      getLastError: () => 8,
    })
    expect(() => createKillOnCloseJob(api)).toThrow(expect.objectContaining({
      code: 'JOB_CONFIGURE',
      win32Code: 8,
    }))
    expect(closed).toEqual([job(1n)])
  })
})

describe('Job process assignment', () => {
  it('opens the process for quota access, assigns it, and closes the handle', () => {
    const calls: string[] = []
    const assigned: JobHandle[] = []
    const closed: JobHandle[] = []
    const api = workingApi({
      openProcess: (access, inherit, pid) => {
        calls.push(`open ${access} ${inherit} ${pid}`)
        return job(2n)
      },
      assignProcessToJobObject: (target, process) => {
        calls.push('assign')
        assigned.push(target, process)
        return 1
      },
      closeHandle: (value) => {
        calls.push('close')
        closed.push(value)
        return 1
      },
    })
    assignProcessToJob(api, job(1n), 4242)
    expect(calls).toEqual(['open 257 0 4242', 'assign', 'close'])
    expect(assigned).toEqual([job(1n), job(2n)])
    expect(closed).toEqual([job(2n)])
  })

  it('reports a process that cannot be opened, such as one that already exited', () => {
    const api = workingApi({ openProcess: () => null, getLastError: () => 87 })
    expect(() => { assignProcessToJob(api, job(1n), 9) }).toThrow(expect.objectContaining({
      code: 'PROCESS_OPEN',
      win32Code: 87,
    }))
  })

  it('closes the process handle when assignment is refused', () => {
    const closed: JobHandle[] = []
    const api = workingApi({
      assignProcessToJobObject: () => 0,
      closeHandle: (value) => {
        closed.push(value)
        return 1
      },
      getLastError: () => 5,
    })
    expect(() => { assignProcessToJob(api, job(1n), 9) }).toThrow(expect.objectContaining({
      code: 'JOB_ASSIGN',
      win32Code: 5,
    }))
    expect(closed).toEqual([job(2n)])
  })
})

describe('Job termination and closure', () => {
  it('terminates every process in the Job', () => {
    const seen: Array<[JobHandle, number]> = []
    const api = workingApi({
      terminateJobObject: (target, exitCode) => {
        seen.push([target, exitCode])
        return 1
      },
    })
    terminateJob(api, job(3n), 7)
    expect(seen).toEqual([[job(3n), 7]])
  })

  it('reports a failed Job termination', () => {
    const api = workingApi({ terminateJobObject: () => 0, getLastError: () => 6 })
    expect(() => { terminateJob(api, job(3n), 7) }).toThrow(expect.objectContaining({
      code: 'JOB_TERMINATE',
      win32Code: 6,
    }))
  })

  it('closes the Job handle and reports a failure to do so', () => {
    let closeRefuses = false
    const closed: JobHandle[] = []
    const api = workingApi({
      closeHandle: (value) => {
        closed.push(value)
        return closeRefuses ? 0 : 1
      },
      getLastError: () => 6,
    })
    closeJob(api, job(4n))
    expect(closed).toEqual([job(4n)])
    closeRefuses = true
    expect(() => { closeJob(api, job(5n)) }).toThrow(expect.objectContaining({
      code: 'JOB_CLOSE',
      win32Code: 6,
    }))
  })
})

describe('Job host composition', () => {
  it('delegates each host operation to its binding table', () => {
    const calls: string[] = []
    const api = workingApi({
      createJobObjectW: () => job(1n),
      openProcess: () => job(2n),
      assignProcessToJobObject: () => {
        calls.push('assign')
        return 1
      },
      terminateJobObject: () => {
        calls.push('terminate')
        return 1
      },
      closeHandle: () => {
        calls.push('close')
        return 1
      },
    })
    const host = createJobHost(api)
    const created = host.create()
    host.assign(created, 5)
    host.terminate(created, 1)
    host.close(created)
    expect(calls).toEqual(['assign', 'close', 'terminate', 'close'])
  })

  it('resolves kernel32 only on Windows', () => {
    let failure: unknown
    try {
      loadWin32JobApi(undefined, 'darwin')
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(Win32JobError)
    expect(failure).toMatchObject({ code: 'WIN32_UNAVAILABLE' })
  })

  it('binds Koffi from the supplied module resolver on Windows', () => {
    const library = fakeLibrary({
      CreateJobObjectW: () => job(1n),
      SetInformationJobObject: () => 1,
      OpenProcess: () => job(2n),
      AssignProcessToJobObject: () => 1,
      TerminateJobObject: () => 1,
      CloseHandle: () => 1,
      GetLastError: () => 0,
    })
    const loaded: string[] = []
    const api = loadWin32JobApi(() => {
      loaded.push('koffi')
      return {
        load: (name: string) => {
          loaded.push(name)
          return library
        },
      }
    }, 'win32')
    expect(loaded).toEqual(['koffi', 'kernel32.dll'])
    expect(api.createJobObjectW(null, null)).toBe(job(1n))
  })

  it('refuses to load the Job host off Windows', () => {
    expect(() => { loadWindowsJobHost() }).toThrow(expect.objectContaining({
      code: 'WIN32_UNAVAILABLE',
    }))
  })
})
