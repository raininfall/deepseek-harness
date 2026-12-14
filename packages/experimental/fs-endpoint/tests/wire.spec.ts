/**
 * Wire codecs for the filesystem request family: every request shape decodes, unknown fields are
 * rejected, a patch hunk keeps its optional context, and the base64 helpers round-trip.
 */
import { describe, expect, it } from 'vitest'
import {
  base64Of,
  base64Text,
  bytesOfBase64,
  FS_OP_DELETE,
  FS_OP_EDIT,
  FS_OP_LIST,
  FS_OP_LSTAT,
  FS_OP_MKDIR,
  FS_OP_MOVE,
  FS_OP_PATCH,
  FS_OP_READ_BYTES,
  FS_OP_READ_RANGE,
  FS_OP_READ_TEXT,
  FS_OP_RESOLVE,
  FS_OP_STAT,
  FS_OP_STREAM_CLOSE,
  FS_OP_STREAM_NEXT,
  FS_OP_STREAM_OPEN,
  FS_OP_WRITE,
  FS_OP_WRITE_BYTES,
  parseFileSystemRequest,
  textOfBase64,
  wireHunkSchema,
} from '../src/wire.ts'

/** One target both request directions use. */
const TARGET = { targetKey: 'C:\\work\\a.txt', displayPath: 'C:\\work\\a.txt' }

describe('filesystem wire requests', () => {
  it.each([
    { id: 1, op: FS_OP_RESOLVE, path: 'C:\\work' },
    { id: 2, op: FS_OP_RESOLVE, path: 'a.txt', cwd: 'C:\\work' },
    { id: 3, op: FS_OP_LSTAT, path: 'a.txt' },
    { id: 4, op: FS_OP_STAT, target: TARGET },
    { id: 5, op: FS_OP_LIST, target: TARGET },
    { id: 6, op: FS_OP_READ_TEXT, target: TARGET },
    { id: 7, op: FS_OP_STREAM_OPEN, target: TARGET },
    { id: 8, op: FS_OP_STREAM_NEXT, stream: 1 },
    { id: 9, op: FS_OP_STREAM_CLOSE, stream: 1 },
    { id: 10, op: FS_OP_READ_BYTES, target: TARGET, maxBytes: 4 },
    { id: 11, op: FS_OP_READ_RANGE, target: TARGET, offset: 1, length: 2 },
    { id: 12, op: FS_OP_WRITE, target: TARGET, content: 'aGk=' },
    { id: 13, op: FS_OP_WRITE, target: TARGET, content: 'aGk=', expected: { kind: 'createIfAbsent' } },
    { id: 14, op: FS_OP_WRITE_BYTES, target: TARGET, data: 'AQI=' },
    { id: 15, op: FS_OP_EDIT, target: TARGET, oldString: 'b2xk', newString: 'bmV3', replaceAll: false },
    {
      id: 16,
      op: FS_OP_PATCH,
      target: TARGET,
      hunks: [{ lineNumber: 1, oldLines: ['old'], newLines: ['new'], isEndOfFile: false }],
    },
    { id: 17, op: FS_OP_DELETE, target: TARGET, expected: { version: 'v1' } },
    {
      id: 18,
      op: FS_OP_MOVE,
      source: TARGET,
      destination: { ...TARGET, targetKey: 'C:\\work\\b.txt' },
      options: {},
    },
    { id: 19, op: FS_OP_MKDIR, target: { ...TARGET, targetKey: 'C:\\work\\dir', displayPath: 'C:\\work\\dir' } },
  ])('decodes request %j', (request) => {
    expect(parseFileSystemRequest(request)).toEqual(request)
  })

  it('keeps a patch hunk context when one is present', () => {
    const hunk = wireHunkSchema.parse({
      lineNumber: 4,
      context: 'function main()',
      oldLines: ['old'],
      newLines: ['new'],
      isEndOfFile: true,
    })
    expect(hunk).toMatchObject({ context: 'function main()', isEndOfFile: true })
  })

  it('rejects an unknown request field and an unknown operation', () => {
    expect(() => parseFileSystemRequest({ id: 1, op: FS_OP_STAT, target: TARGET, extra: 1 }))
      .toThrow()
    expect(() => parseFileSystemRequest({ id: 1, op: 'fs.unknown' })).toThrow()
    expect(() => parseFileSystemRequest(null)).toThrow()
  })

  it('round-trips text and byte payloads through base64', () => {
    const text = 'first\n你好\n'
    expect(textOfBase64(base64Text(text))).toBe(text)
    expect([...bytesOfBase64(base64Of(new Uint8Array([0, 1, 2]))) ]).toEqual([0, 1, 2])
  })
})
