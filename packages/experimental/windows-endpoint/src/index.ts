/**
 * Windows execution endpoint: the wire frames, the PSK-authenticated TLS channel, and the helper
 * primitives that turn requests into processes on a Windows machine.
 *
 * A helper attaches to one authenticated channel and answers `spawn`, `read-stream`, and `kill`.
 * The host composes the finished command line and owns quoting; the helper starts it, buffers each
 * output stream within a 1 MiB pull buffer, and reports the settled process as an exit frame.
 * Every spawn joins a kill-on-close Job Object, so losing the channel or the helper terminates the
 * whole process tree.
 * @module @deepseek-ai/dsh-windows-endpoint
 */
export * from './protocol.ts'
export * from './transport.ts'
export * from './primitives.ts'
export * from './session.ts'
export * from './win32-job.ts'
export * from './appcontainer-profile.ts'
export * from './helper.ts'
export * from './command-line.ts'
