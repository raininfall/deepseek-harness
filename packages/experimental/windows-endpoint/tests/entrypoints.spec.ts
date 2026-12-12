import { describe, expect, it } from 'vitest'
import * as entry from '../src/index.ts'

describe('windows endpoint entry', () => {
  it('exposes the framing and transport surfaces from the package entry', () => {
    expect(entry.encodeFrame).toBeTypeOf('function')
    expect(entry.EndpointFrameDecoder).toBeTypeOf('function')
    expect(entry.listenEndpointServer).toBeTypeOf('function')
    expect(entry.connectEndpointChannel).toBeTypeOf('function')
    expect(entry.decodeEndpointSecret).toBeTypeOf('function')
    expect(entry.ENDPOINT_PSK_IDENTITY).toBe('dsh-endpoint')
  })

  it('exposes the execution primitives from the package entry', () => {
    expect(entry.parsePrimitiveRequest).toBeTypeOf('function')
    expect(entry.parsePrimitiveResponse).toBeTypeOf('function')
    expect(entry.primitiveErrorResponse).toBeTypeOf('function')
    expect(entry.requestIdOf).toBeTypeOf('function')
    expect(entry.attachEndpointHelper).toBeTypeOf('function')
    expect(entry.splitCommandLine).toBeTypeOf('function')
    expect(entry.endpointChildEnvironment).toBeTypeOf('function')
    expect(entry.createKillOnCloseJob).toBeTypeOf('function')
    expect(entry.loadWindowsJobHost).toBeTypeOf('function')
    expect(entry.PRIMITIVE_SPAWN).toBe('spawn')
    expect(entry.PRIMITIVE_READ_STREAM).toBe('read-stream')
    expect(entry.PRIMITIVE_KILL).toBe('kill')
  })
})
