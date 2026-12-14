/**
 * Filesystem primitive payloads carried over the Windows execution endpoint.
 *
 * File operations are request/response frames beside the process primitives. Small metadata travels
 * as JSON; every text or byte payload travels as base64 in one frame, and whole-text streams are
 * pulled one bounded chunk per request so a large file never becomes one frame. Sizes are bounded
 * below the endpoint's control-frame limit, so an oversized payload is the typed `FS_TOO_LARGE`
 * failure instead of a broken connection.
 * @module @deepseek-ai/dsh-fs-endpoint/wire
 */
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { z } from 'zod'

/** Wire `op` of a path resolution. */
export const FS_OP_RESOLVE = 'fs.resolve'

/** Wire `op` of a path-level metadata probe that does not follow the final component. */
export const FS_OP_LSTAT = 'fs.lstat'

/** Wire `op` of a target metadata probe. */
export const FS_OP_STAT = 'fs.stat'

/** Wire `op` of a directory listing. */
export const FS_OP_LIST = 'fs.list'

/** Wire `op` of a whole regular text file read. */
export const FS_OP_READ_TEXT = 'fs.readText'

/** Wire `op` that opens a pulled text stream. */
export const FS_OP_STREAM_OPEN = 'fs.streamOpen'

/** Wire `op` that pulls the next text-stream chunk. */
export const FS_OP_STREAM_NEXT = 'fs.streamNext'

/** Wire `op` that closes a pulled text stream. */
export const FS_OP_STREAM_CLOSE = 'fs.streamClose'

/** Wire `op` of a whole regular file byte read. */
export const FS_OP_READ_BYTES = 'fs.readBytes'

/** Wire `op` of one byte window read. */
export const FS_OP_READ_RANGE = 'fs.readRange'

/** Wire `op` of a whole text write. */
export const FS_OP_WRITE = 'fs.write'

/** Wire `op` of a whole byte write. */
export const FS_OP_WRITE_BYTES = 'fs.writeBytes'

/** Wire `op` of a literal text edit. */
export const FS_OP_EDIT = 'fs.edit'

/** Wire `op` of a parsed patch application. */
export const FS_OP_PATCH = 'fs.patch'

/** Wire `op` of a regular-file removal. */
export const FS_OP_DELETE = 'fs.delete'

/** Wire `op` of a source-to-destination move. */
export const FS_OP_MOVE = 'fs.move'

/** Wire `op` of one directory creation. */
export const FS_OP_MKDIR = 'fs.mkdir'

/** Every wire `op` this family owns. */
export const FS_OPS: ReadonlySet<string> = new Set([
  FS_OP_RESOLVE,
  FS_OP_LSTAT,
  FS_OP_STAT,
  FS_OP_LIST,
  FS_OP_READ_TEXT,
  FS_OP_STREAM_OPEN,
  FS_OP_STREAM_NEXT,
  FS_OP_STREAM_CLOSE,
  FS_OP_READ_BYTES,
  FS_OP_READ_RANGE,
  FS_OP_WRITE,
  FS_OP_WRITE_BYTES,
  FS_OP_EDIT,
  FS_OP_PATCH,
  FS_OP_DELETE,
  FS_OP_MOVE,
  FS_OP_MKDIR,
])

/** Largest text a whole-file read, edit, patch, or write carries, in UTF-8 bytes. */
export const MAX_FS_TEXT_BYTES = 4 * 1024 * 1024

/** Largest exact-byte read or write, in bytes. */
export const MAX_FS_BYTES = 8 * 1024 * 1024

/** Largest text a move preserves under the endpoint's frame budget. */
export const MAX_FS_MOVE_TEXT_BYTES = 2 * 1024 * 1024

/** Largest encoded directory listing the helper returns. */
export const MAX_FS_LIST_BYTES = 8 * 1024 * 1024

/** Most text streams one helper serves at once. */
export const MAX_FS_TEXT_STREAMS = 64

/** A target as it travels on the wire: its canonical key and its display path. */
export const wireTargetSchema = z.object({
  targetKey: z.string(),
  displayPath: z.string(),
}).strict()

/** A target on the wire. */
export type WireTarget = z.infer<typeof wireTargetSchema>

/** A guarded write intent as it travels on the wire. */
export const wireWriteIntentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('createIfAbsent') }).strict(),
  z.object({ kind: z.literal('replaceIfVersion'), version: z.string() }).strict(),
])

/** A guarded write intent on the wire. */
export type WireWriteIntent = z.infer<typeof wireWriteIntentSchema>

/* jscpd:ignore-start -- this hunk schema mirrors the SSH transport's hunkSchema: both carry the same
   dsh-fs patch hunks, and each transport versions its wire JSON independently. */
/** One parsed patch hunk as it travels on the wire. */
export const wireHunkSchema = z.object({
  lineNumber: z.number().int().positive(),
  context: z.string().optional(),
  oldLines: z.array(z.string()),
  newLines: z.array(z.string()),
  isEndOfFile: z.boolean(),
}).strict().transform(({ context, ...hunk }) => context === undefined ? hunk : { ...hunk, context })
/* jscpd:ignore-end */

/** One patch hunk on the wire. */
export type WireHunk = z.infer<typeof wireHunkSchema>

/** Metadata of a path entry. */
export const wirePathInfoSchema = z.object({
  version: z.string(),
  type: z.enum(['file', 'directory', 'symlink', 'other']),
  size: z.number().optional(),
}).strict()

/** Metadata of a resolved target. */
export const wireInfoSchema = z.object({
  version: z.string(),
  type: z.enum(['file', 'directory', 'other']),
  size: z.number().optional(),
}).strict()

/** One directory entry. */
export const wireEntrySchema = z.object({
  name: z.string(),
  type: z.enum(['file', 'directory', 'other']),
  target: wireTargetSchema,
  version: z.string().optional(),
  size: z.number().optional(),
}).strict()

/** A version guard as it travels on the wire. */
const wireVersionGuardSchema = z.object({ version: z.string() }).strict()

/**
 * Decode one filesystem request, rejecting anything the primitives do not define.
 * @param payload - JSON body of a request frame.
 * @returns the validated request, including the request id it must echo.
 * @throws Error when a field is missing, unknown, or mistyped.
 */
export function parseFileSystemRequest(payload: JsonValue): FileSystemRequest {
  return requestSchema.parse(payload)
}

/** Resolve one path against a workspace directory. */
const resolveRequestSchema = z.object({
  id: z.number().int().positive(),
  op: z.literal(FS_OP_RESOLVE),
  path: z.string(),
  cwd: z.string().optional(),
}).strict()

/** Probe one path without following its final component. */
const lstatRequestSchema = z.object({
  id: z.number().int().positive(),
  op: z.literal(FS_OP_LSTAT),
  path: z.string(),
  cwd: z.string().optional(),
}).strict()

/** Probe one resolved target. */
const statRequestSchema = z.object({
  id: z.number().int().positive(),
  op: z.literal(FS_OP_STAT),
  target: wireTargetSchema,
}).strict()

/** List one resolved directory. */
const listRequestSchema = z.object({
  id: z.number().int().positive(),
  op: z.literal(FS_OP_LIST),
  target: wireTargetSchema,
}).strict()

/** Read one whole text file. */
const readTextRequestSchema = z.object({
  id: z.number().int().positive(),
  op: z.literal(FS_OP_READ_TEXT),
  target: wireTargetSchema,
}).strict()

/** Open one pulled text stream. */
const streamOpenRequestSchema = z.object({
  id: z.number().int().positive(),
  op: z.literal(FS_OP_STREAM_OPEN),
  target: wireTargetSchema,
}).strict()

/** Pull the next chunk of one text stream. */
const streamNextRequestSchema = z.object({
  id: z.number().int().positive(),
  op: z.literal(FS_OP_STREAM_NEXT),
  stream: z.number().int().positive(),
}).strict()

/** Close one text stream. */
const streamCloseRequestSchema = z.object({
  id: z.number().int().positive(),
  op: z.literal(FS_OP_STREAM_CLOSE),
  stream: z.number().int().positive(),
}).strict()

/** Read one whole file as bytes. */
const readBytesRequestSchema = z.object({
  id: z.number().int().positive(),
  op: z.literal(FS_OP_READ_BYTES),
  target: wireTargetSchema,
  maxBytes: z.number().int().nonnegative(),
}).strict()

/** Read one byte window. */
const readRangeRequestSchema = z.object({
  id: z.number().int().positive(),
  op: z.literal(FS_OP_READ_RANGE),
  target: wireTargetSchema,
  offset: z.number().int().nonnegative(),
  length: z.number().int().nonnegative(),
}).strict()

/** Write one whole text file. */
const writeRequestSchema = z.object({
  id: z.number().int().positive(),
  op: z.literal(FS_OP_WRITE),
  target: wireTargetSchema,
  content: z.base64(),
  expected: wireWriteIntentSchema.optional(),
}).strict()

/** Write one whole file from exact bytes. */
const writeBytesRequestSchema = z.object({
  id: z.number().int().positive(),
  op: z.literal(FS_OP_WRITE_BYTES),
  target: wireTargetSchema,
  data: z.base64(),
  expected: wireWriteIntentSchema.optional(),
}).strict()

/** Apply one literal replacement. */
const editRequestSchema = z.object({
  id: z.number().int().positive(),
  op: z.literal(FS_OP_EDIT),
  target: wireTargetSchema,
  oldString: z.base64(),
  newString: z.base64(),
  replaceAll: z.boolean(),
  expected: wireVersionGuardSchema.optional(),
}).strict()

/** Apply one parsed patch. */
const patchRequestSchema = z.object({
  id: z.number().int().positive(),
  op: z.literal(FS_OP_PATCH),
  target: wireTargetSchema,
  hunks: z.array(wireHunkSchema),
  expected: wireVersionGuardSchema.optional(),
}).strict()

/** Remove one regular file. */
const deleteRequestSchema = z.object({
  id: z.number().int().positive(),
  op: z.literal(FS_OP_DELETE),
  target: wireTargetSchema,
  expected: wireVersionGuardSchema.optional(),
}).strict()

/** Move one target onto another. */
const moveRequestSchema = z.object({
  id: z.number().int().positive(),
  op: z.literal(FS_OP_MOVE),
  source: wireTargetSchema,
  destination: wireTargetSchema,
  options: z.object({
    hunks: z.array(wireHunkSchema).optional(),
    expectedSource: wireVersionGuardSchema.optional(),
    expectedDestination: wireWriteIntentSchema.optional(),
  }).strict(),
}).strict()

/** Create one directory at a resolved target. */
const mkdirRequestSchema = z.object({
  id: z.number().int().positive(),
  op: z.literal(FS_OP_MKDIR),
  target: wireTargetSchema,
}).strict()

/** Every request this family carries. */
const requestSchema = z.discriminatedUnion('op', [
  resolveRequestSchema,
  lstatRequestSchema,
  statRequestSchema,
  listRequestSchema,
  readTextRequestSchema,
  streamOpenRequestSchema,
  streamNextRequestSchema,
  streamCloseRequestSchema,
  readBytesRequestSchema,
  readRangeRequestSchema,
  writeRequestSchema,
  writeBytesRequestSchema,
  editRequestSchema,
  patchRequestSchema,
  deleteRequestSchema,
  moveRequestSchema,
  mkdirRequestSchema,
])

/** Every request this family carries. */
export type FileSystemRequest = z.infer<typeof requestSchema>

/** The answer to a resolution. */
export const resolveResponseSchema = z.object({ target: wireTargetSchema }).strict()

/** The answer to a path-level probe. */
export const lstatResponseSchema = z.object({ info: wirePathInfoSchema.nullable() }).strict()

/** The answer to a target metadata probe. */
export const statResponseSchema = z.object({ info: wireInfoSchema.nullable() }).strict()

/** The answer to a directory listing. */
export const listResponseSchema = z.object({ entries: z.array(wireEntrySchema) }).strict()

/** The answer to a whole-text read. */
export const readTextResponseSchema = z.object({ text: z.base64() }).strict()

/** The answer to opening a text stream. */
export const streamOpenResponseSchema = z.object({ stream: z.number().int().positive() }).strict()

/** The answer to one text-stream pull. */
export const streamNextResponseSchema = z.object({ done: z.boolean(), data: z.base64() }).strict()

/** The answer to closing a text stream. */
export const streamCloseResponseSchema = z.object({}).strict()

/** The answer to a whole-byte or window read. */
export const readBytesResponseSchema = z.object({ data: z.base64() }).strict()

/** The answer to a whole-text write; the caller derives the normalized new content. */
export const writeResponseSchema = z.object({
  operation: z.enum(['create', 'update']),
  version: z.string(),
  before: z.base64().nullable(),
}).strict()

/** The answer to a whole-byte write. */
export const writeBytesResponseSchema = z.object({
  operation: z.enum(['create', 'update']),
  version: z.string(),
}).strict()

/** The answer to an edit or patch. */
export const editResponseSchema = z.object({
  version: z.string(),
  before: z.base64(),
  after: z.base64(),
}).strict()

/** The answer to a removal. */
export const deleteResponseSchema = z.object({ before: z.base64().nullable() }).strict()

/** The published destination of a move. */
const moveDestinationSchema = z.object({
  operation: z.enum(['create', 'update']),
  version: z.string(),
  before: z.base64().nullable(),
  after: z.base64(),
}).strict()

/** The answer to a move; a retained source reports why its removal failed. */
export const moveResponseSchema = z.discriminatedUnion('sourceDeleted', [
  z.object({
    sourceBefore: z.base64().nullable(),
    destination: moveDestinationSchema,
    sourceDeleted: z.literal(true),
  }).strict(),
  z.object({
    sourceBefore: z.base64().nullable(),
    destination: moveDestinationSchema,
    sourceDeleted: z.literal(false),
    sourceFailure: z.object({ code: z.string(), message: z.string() }).strict(),
  }).strict(),
])

/** The answer to a directory creation; the created target is the one the request carried. */
export const mkdirResponseSchema = z.object({}).strict()

/**
 * Encode one byte payload as base64 text.
 * @param bytes - bytes to encode.
 * @returns the base64 text.
 */
export const base64Of = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')

/**
 * Encode one text payload as base64 UTF-8 text.
 * @param text - text to encode.
 * @returns the base64 text.
 */
export const base64Text = (text: string): string => Buffer.from(text, 'utf8').toString('base64')

/**
 * Decode a base64 text payload as UTF-8.
 * @param text - base64 text.
 * @returns the decoded text.
 */
export const textOfBase64 = (text: string): string => Buffer.from(text, 'base64').toString('utf8')

/**
 * Decode a base64 byte payload.
 * @param data - base64 text.
 * @returns the decoded bytes.
 */
export const bytesOfBase64 = (data: string): Uint8Array => Buffer.from(data, 'base64')
