/**
 * Per-process kill-on-close Job Objects for the Windows execution endpoint.
 *
 * The helper creates one unnamed Job per spawned process, marks it `KILL_ON_JOB_CLOSE`, and
 * assigns the new process before the host learns its handle. Closing the Job — because the host
 * killed the process, the channel dropped, or the helper itself exited — terminates every process
 * the command spawned, so no process outlives the transport that started it.
 *
 * Node has no Job Object API, so this module binds the six kernel32 calls through Koffi. The
 * binding table is structural: tests drive it with a stand-in library, and the Win32-aware suite
 * runs it against kernel32 on Windows.
 * @module @deepseek-ai/dsh-windows-endpoint/win32-job
 */
import { createRequire } from 'node:module'
import { HarnessError } from '@deepseek-ai/dsh-error'

/** `SetInformationJobObject` class carrying the extended limit record. */
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9

/** Limit bit that terminates the Job's processes when its last handle closes. */
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000

/** Size in bytes of the 64-bit `JOBOBJECT_EXTENDED_LIMIT_INFORMATION` record. */
const JOBOBJECT_EXTENDED_LIMIT_SIZE = 144

/** Offset of `BasicLimitInformation.LimitFlags` in that record. */
const JOBOBJECT_EXTENDED_LIMIT_FLAGS_OFFSET = 16

/** `PROCESS_TERMINATE` access right used for Job membership. */
const PROCESS_TERMINATE = 0x0001

/** `PROCESS_SET_QUOTA` access right required by `AssignProcessToJobObject`. */
const PROCESS_SET_QUOTA = 0x0100

/** `OpenProcess` rights that both Job assignment and Job termination require. */
const JOB_PROCESS_ACCESS = PROCESS_SET_QUOTA | PROCESS_TERMINATE

declare const jobHandle: unique symbol

/** An open Win32 Job Object handle; native handles are opaque and only passed back to kernel32. */
export type JobHandle = bigint & {
  readonly [jobHandle]: true
}

/** A loaded Win32 library as Koffi exposes it. */
export interface Win32Library {
  /**
   * Bind one exported function.
   * @param definition - Koffi C declaration, such as `int Foo(void *)`.
   * @returns the native callable, which `Win32JobApi` narrows to each call's signature.
   */
  func(definition: string): unknown
}

/** The part of Koffi this module uses. */
export interface Win32Ffi {
  /**
   * Load one system library.
   * @param name - DLL name, such as `kernel32.dll`.
   * @returns the loaded library.
   */
  load(name: string): Win32Library
}

/** The kernel32 calls that own one Job's lifetime. */
export interface Win32JobApi {
  /**
   * Create an unnamed Job handle.
   * @param attributes - null, so the handle is not inheritable.
   * @param name - null, so the Job stays unnamed and private.
   * @returns the new handle, or null when creation failed.
   */
  createJobObjectW(attributes: null, name: null): JobHandle | null
  /**
   * Apply the extended limit record to a Job.
   * @param job - Job handle to configure.
   * @param informationClass - record class; always {@link JOB_OBJECT_EXTENDED_LIMIT_INFORMATION}.
   * @param information - encoded record bytes.
   * @param length - byte length of `information`.
   * @returns nonzero on success.
   */
  setInformationJobObject(
    job: JobHandle,
    informationClass: number,
    information: Buffer,
    length: number,
  ): number
  /**
   * Open a process for Job assignment.
   * @param access - requested access rights; always {@link JOB_PROCESS_ACCESS}.
   * @param inherit - 0, because the handle is not inherited.
   * @param pid - process id to open.
   * @returns the process handle, or null when the process is gone or access was denied.
   */
  openProcess(access: number, inherit: number, pid: number): JobHandle | null
  /**
   * Add a process to a Job.
   * @param job - Job that receives the process.
   * @param process - process handle opened for Job assignment.
   * @returns nonzero on success.
   */
  assignProcessToJobObject(job: JobHandle, process: JobHandle): number
  /**
   * Terminate every process in a Job.
   * @param job - Job to terminate.
   * @param exitCode - exit code assigned to the processes it terminates.
   * @returns nonzero on success.
   */
  terminateJobObject(job: JobHandle, exitCode: number): number
  /**
   * Close one handle.
   * @param handle - handle to close.
   * @returns nonzero on success.
   */
  closeHandle(handle: JobHandle): number
  /**
   * Read the calling thread's last Win32 error code.
   * @returns the error code left by the preceding failed call.
   */
  getLastError(): number
}

/** Failure classes a Job operation reports. */
export type Win32JobErrorCode =
  | 'WIN32_UNAVAILABLE'
  | 'JOB_CREATE'
  | 'JOB_CONFIGURE'
  | 'PROCESS_OPEN'
  | 'JOB_ASSIGN'
  | 'JOB_TERMINATE'
  | 'JOB_CLOSE'

/** A Win32 Job operation that failed, carrying the API name and its error code. */
export class Win32JobError extends HarnessError {
  /** Stable failure class callers route on rather than parsing the message. */
  declare readonly code: Win32JobErrorCode
  /** Win32 error code the failing call reported, when it reported one. */
  readonly win32Code: number | undefined

  /**
   * @param message - what failed and on which API.
   * @param code - failure class.
   * @param win32Code - Win32 error code from `GetLastError`, when the call left one.
   * @param options - standard error options, such as `cause`.
   */
  constructor(message: string, code: Win32JobErrorCode, win32Code?: number, options?: ErrorOptions) {
    super(message, code, options)
    this.win32Code = win32Code
  }
}

/** The Job operations a helper needs to own one process tree. */
export interface EndpointJobHost {
  /**
   * Open one kill-on-close Job.
   * @returns the Job handle the caller must eventually close.
   */
  create(): JobHandle
  /**
   * Place a running process in a Job, so its children inherit the Job.
   * @param job - Job that receives the process.
   * @param pid - process to add.
   */
  assign(job: JobHandle, pid: number): void
  /**
   * Terminate every process in a Job.
   * @param job - Job to terminate.
   * @param exitCode - exit code assigned to the terminated processes.
   */
  terminate(job: JobHandle, exitCode: number): void
  /**
   * Close a Job handle; with `KILL_ON_JOB_CLOSE`, this also ends any surviving process.
   * @param job - handle to close.
   */
  close(job: JobHandle): void
}

/**
 * Build the binding table over one loaded kernel32 library.
 * @param kernel32 - library the Job calls come from.
 * @returns the typed binding table.
 */
export function bindJobApi(kernel32: Win32Library): Win32JobApi {
  return {
    createJobObjectW: kernel32.func('void *CreateJobObjectW(void *attributes, void *name)') as (
      Win32JobApi['createJobObjectW']
    ),
    setInformationJobObject: kernel32.func(
      'int SetInformationJobObject(void *job, int informationClass, void *information, uint32_t length)',
    ) as Win32JobApi['setInformationJobObject'],
    openProcess: kernel32.func('void *OpenProcess(uint32_t access, int inherit, uint32_t pid)') as (
      Win32JobApi['openProcess']
    ),
    assignProcessToJobObject: kernel32.func('int AssignProcessToJobObject(void *job, void *process)') as (
      Win32JobApi['assignProcessToJobObject']
    ),
    terminateJobObject: kernel32.func('int TerminateJobObject(void *job, uint32_t exitCode)') as (
      Win32JobApi['terminateJobObject']
    ),
    closeHandle: kernel32.func('int CloseHandle(void *handle)') as Win32JobApi['closeHandle'],
    getLastError: kernel32.func('uint32_t GetLastError()') as Win32JobApi['getLastError'],
  }
}

/** Resolves one module by id, as Node's `createRequire` does. */
export type LoadKoffiModule = (id: string) => unknown

/**
 * Load kernel32 through Koffi and bind the Job calls.
 * @param loadModule - module resolver; tests supply a stand-in that returns a fake Koffi.
 * @param platform - platform to bind for; defaults to the current one.
 * @returns the binding table for that platform.
 * @throws Win32JobError with code `WIN32_UNAVAILABLE` off Windows.
 */
export function loadWin32JobApi(
  loadModule: LoadKoffiModule = createRequire(import.meta.url),
  platform: NodeJS.Platform = process.platform,
): Win32JobApi {
  if (platform !== 'win32') {
    throw new Win32JobError(
      `Windows Job Objects are unavailable on ${platform}`,
      'WIN32_UNAVAILABLE',
    )
  }
  // Koffi's own module types describe its full surface; this binding table is the typed view.
  const ffi = loadModule('koffi') as Win32Ffi
  return bindJobApi(ffi.load('kernel32.dll'))
}

/**
 * Create an unnamed Job that kills its processes when the last handle closes.
 * @param api - binding table to call.
 * @returns the configured Job handle, which the caller owns.
 * @throws Win32JobError when creation or configuration fails.
 */
export function createKillOnCloseJob(api: Win32JobApi): JobHandle {
  const job = api.createJobObjectW(null, null)
  if (job === null) throw win32Failure(api, 'CreateJobObjectW', 'JOB_CREATE', 'create the Job')
  const information = Buffer.alloc(JOBOBJECT_EXTENDED_LIMIT_SIZE)
  information.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_EXTENDED_LIMIT_FLAGS_OFFSET)
  if (api.setInformationJobObject(
    job,
    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
    information,
    information.length,
  ) === 0) {
    const code = api.getLastError()
    api.closeHandle(job)
    throw new Win32JobError(
      `SetInformationJobObject failed with Win32 error ${code} while configuring the Job`,
      'JOB_CONFIGURE',
      code,
    )
  }
  return job
}

/**
 * Place a running process in a Job so that its children inherit the Job.
 * @param api - binding table to call.
 * @param job - Job that receives the process.
 * @param pid - process to add.
 * @throws Win32JobError when the process cannot be opened or assigned.
 */
export function assignProcessToJob(api: Win32JobApi, job: JobHandle, pid: number): void {
  const process = api.openProcess(JOB_PROCESS_ACCESS, 0, pid)
  if (process === null) {
    throw win32Failure(api, 'OpenProcess', 'PROCESS_OPEN', `open process ${pid} for Job assignment`)
  }
  try {
    if (api.assignProcessToJobObject(job, process) === 0) {
      throw win32Failure(api, 'AssignProcessToJobObject', 'JOB_ASSIGN', `assign process ${pid} to the Job`)
    }
  } finally {
    api.closeHandle(process)
  }
}

/**
 * Terminate every process in a Job.
 * @param api - binding table to call.
 * @param job - Job to terminate.
 * @param exitCode - exit code assigned to the terminated processes.
 * @throws Win32JobError when termination fails.
 */
export function terminateJob(api: Win32JobApi, job: JobHandle, exitCode: number): void {
  if (api.terminateJobObject(job, exitCode) === 0) {
    throw win32Failure(api, 'TerminateJobObject', 'JOB_TERMINATE', 'terminate the Job')
  }
}

/**
 * Close a Job handle, terminating any process still in it.
 * @param api - binding table to call.
 * @param job - handle to close.
 * @throws Win32JobError when the handle cannot be closed.
 */
export function closeJob(api: Win32JobApi, job: JobHandle): void {
  if (api.closeHandle(job) === 0) {
    throw win32Failure(api, 'CloseHandle', 'JOB_CLOSE', 'close the Job handle')
  }
}

/**
 * Build a coded failure from the Win32 error left by the failed call.
 * @param api - binding table that owns `GetLastError`.
 * @param call - Win32 API that failed.
 * @param code - failure class.
 * @param action - what the operation was trying to do.
 * @returns the error to throw.
 */
function win32Failure(
  api: Win32JobApi,
  call: string,
  code: Win32JobErrorCode,
  action: string,
): Win32JobError {
  const win32Code = api.getLastError()
  return new Win32JobError(`${call} failed with Win32 error ${win32Code}: could not ${action}`, code, win32Code)
}

/**
 * Build the Job host over one binding table.
 * @param api - binding table the host calls.
 * @returns the Job operations the helper uses.
 */
export function createJobHost(api: Win32JobApi): EndpointJobHost {
  return {
    create: () => createKillOnCloseJob(api),
    assign: (job, pid) => { assignProcessToJob(api, job, pid) },
    terminate: (job, exitCode) => { terminateJob(api, job, exitCode) },
    close: (job) => { closeJob(api, job) },
  }
}

/**
 * Load the Job host for the current machine.
 * @returns the Job operations backed by kernel32.
 * @throws Win32JobError with code `WIN32_UNAVAILABLE` on a non-Windows host.
 */
export function loadWindowsJobHost(): EndpointJobHost {
  return createJobHost(loadWin32JobApi())
}
