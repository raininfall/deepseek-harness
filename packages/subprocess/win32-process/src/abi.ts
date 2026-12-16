/** Generic Win32 process, stdio, and Job Object constants verified on x64. */

/** STARTUPINFOW uses the standard input, output, and error handles. */
export const STARTF_USESTDHANDLES = 0x00000100
/** STARTUPINFOW applies wShowWindow when creating a console window. */
export const STARTF_USESHOWWINDOW = 0x00000001
/** Initial window visibility that preserves the child's console attachment. */
export const SW_HIDE = 0
/** HandleInformation flag that permits child inheritance. */
export const HANDLE_FLAG_INHERIT = 0x1
/** Infinite WaitForSingleObject timeout. */
export const INFINITE = 0xFFFFFFFF
/** WaitForSingleObject returned because a zero-time probe is not signalled. */
export const WAIT_TIMEOUT = 258
/** CreateProcess flag that prevents user code from running before resume. */
export const CREATE_SUSPENDED = 0x4
/** CreateProcess flag selecting a UTF-16 environment block. */
export const CREATE_UNICODE_ENVIRONMENT = 0x400
/** CreateProcess flag selecting the STARTUPINFOEXW layout with an attribute list. */
export const EXTENDED_STARTUPINFO_PRESENT = 0x00080000
/** Process attribute carrying one SECURITY_CAPABILITIES block (AppContainer isolation). */
export const PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = 0x00020009
/** GetStdHandle selector for standard input. */
export const STD_INPUT_HANDLE = -10
/** GetStdHandle selector for standard output. */
export const STD_OUTPUT_HANDLE = -11
/** GetStdHandle selector for standard error. */
export const STD_ERROR_HANDLE = -12
/** FormatMessage reads the operating system message table. */
export const FORMAT_MESSAGE_FROM_SYSTEM = 0x00001000
/** FormatMessage leaves insertion placeholders uninterpreted. */
export const FORMAT_MESSAGE_IGNORE_INSERTS = 0x00000200
/** Win32 code reporting a caller-provided buffer is too small. */
export const ERROR_INSUFFICIENT_BUFFER = 122
/** Win32 code reporting that the other pipe end closed. */
export const ERROR_BROKEN_PIPE = 109
/** Win32 code reporting that a pipe has no remaining data. */
export const ERROR_NO_DATA = 232
/** Job limit that terminates every member when the final Job handle closes. */
export const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
/** QueryInformationJobObject class for basic accounting and active-process count. */
export const JobObjectBasicAccountingInformation = 1
/** SetInformationJobObject class for JOBOBJECT_EXTENDED_LIMIT_INFORMATION. */
export const JobObjectExtendedLimitInformation = 9
/** x64 JOBOBJECT_BASIC_ACCOUNTING_INFORMATION byte size. */
export const JOBOBJECT_BASIC_ACCOUNTING_SIZE = 48
/** Byte offset of ActiveProcesses in JOBOBJECT_BASIC_ACCOUNTING_INFORMATION. */
export const JOBOBJECT_BASIC_ACCOUNTING_ACTIVE_PROCESSES_OFFSET = 40
/** x64 JOBOBJECT_EXTENDED_LIMIT_INFORMATION byte size. */
export const JOBOBJECT_EXTENDED_LIMIT_SIZE = 144
/** Byte offset of BasicLimitInformation.LimitFlags in the extended Job record. */
export const JOBOBJECT_EXTENDED_LIMIT_FLAGS_OFFSET = 16
/** x64 STARTUPINFOW byte size verified by the native probe. */
export const STARTUPINFOW_SIZE = 104
/** x64 PROCESS_INFORMATION byte size verified by the native probe. */
export const PROCESS_INFORMATION_SIZE = 24
/** x64 STARTUPINFOEXW byte size verified by the native probe. */
export const STARTUPINFOEXW_SIZE = 112
/** Byte offset of STARTUPINFOEXW.lpAttributeList. */
export const STARTUPINFOEXW_ATTRIBUTE_LIST_OFFSET = 104
/** Byte offset of STARTUPINFOW.dwFlags. */
export const STARTUPINFOW_DWFLAGS_OFFSET = 60
/** Byte offset of STARTUPINFOW.wShowWindow. */
export const STARTUPINFOW_WSHOWWINDOW_OFFSET = 64
/** Byte offset of STARTUPINFOW.cbReserved2. */
export const STARTUPINFOW_CBRESERVED2_OFFSET = 66
/** Byte offset of STARTUPINFOW.lpReserved2. */
export const STARTUPINFOW_LPRESERVED2_OFFSET = 72
/** Byte offset of STARTUPINFOW.hStdInput. */
export const STARTUPINFOW_HSTD_INPUT_OFFSET = 80
/** Byte offset of STARTUPINFOW.hStdOutput. */
export const STARTUPINFOW_HSTD_OUTPUT_OFFSET = 88
/** Byte offset of STARTUPINFOW.hStdError. */
export const STARTUPINFOW_HSTD_ERROR_OFFSET = 96
/** x64 SECURITY_CAPABILITIES byte size verified by the native probe. */
export const SECURITY_CAPABILITIES_SIZE = 24
