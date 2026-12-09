import { describe, expect, it } from 'vitest'
import {
  parseScutilProxy,
  readSystemProxySettings,
  type CommandRunner,
} from '../src/system.ts'

/** The shape macOS printed on a machine using a PAC server through sslocal. */
const PAC_OUTPUT = `<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
  }
  FTPPassive : 1
  HTTPEnable : 0
  HTTPSEnable : 0
  ProxyAutoConfigEnable : 1
  ProxyAutoConfigURLString : http://127.0.0.1:1088/proxy.pac
  SOCKSEnable : 0
}
`

const STATIC_OUTPUT = `<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
  }
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7891
  HTTPSProxy : proxy.example
  ProxyAutoConfigEnable : 0
  SOCKSEnable : 0
}
`

/** The reader a test passes so no case can observe the host machine's settings. */
function runner(output: string): CommandRunner {
  return async () => output
}

describe('parseScutilProxy', () => {
  it('reads an enabled PAC URL and every exception entry', () => {
    expect(parseScutilProxy(PAC_OUTPUT)).toEqual({
      kind: 'settings',
      settings: {
        kind: 'pac',
        pacUrl: new URL('http://127.0.0.1:1088/proxy.pac'),
      },
    })
  })

  it('reads both static proxies and joins the exception lists', () => {
    expect(parseScutilProxy(STATIC_OUTPUT)).toEqual({
      kind: 'settings',
      settings: {
        kind: 'static',
        httpProxy: 'http://127.0.0.1:7890',
        httpsProxy: 'http://proxy.example:7891',
        exceptions: '*.local,169.254/16',
      },
    })
  })

  it('uses the HTTP proxy for HTTPS when no secure proxy is enabled', () => {
    const output = STATIC_OUTPUT.replace('  HTTPSEnable : 1\n', '  HTTPSEnable : 0\n')
    expect(parseScutilProxy(output)).toEqual({
      kind: 'settings',
      settings: {
        kind: 'static',
        httpProxy: 'http://127.0.0.1:7890',
        httpsProxy: 'http://127.0.0.1:7890',
        exceptions: '*.local,169.254/16',
      },
    })
  })

  it('leaves HTTP direct when only a secure proxy is enabled', () => {
    const output = STATIC_OUTPUT.replace('  HTTPEnable : 1\n', '  HTTPEnable : 0\n')
    expect(parseScutilProxy(output)).toEqual({
      kind: 'settings',
      settings: {
        kind: 'static',
        httpsProxy: 'http://proxy.example:7891',
        exceptions: '*.local,169.254/16',
      },
    })
  })

  it('brackets an IPv6 proxy host so the URL stays parseable', () => {
    const output = STATIC_OUTPUT.replace('  HTTPProxy : 127.0.0.1\n', '  HTTPProxy : ::1\n')
    expect(parseScutilProxy(output)).toMatchObject({
      settings: { httpProxy: 'http://[::1]:7890' },
    })
  })

  it('keeps an already bracketed IPv6 proxy host as it is', () => {
    const output = STATIC_OUTPUT.replace('  HTTPProxy : 127.0.0.1\n', '  HTTPProxy : [::1]\n')
    expect(parseScutilProxy(output)).toMatchObject({
      settings: { httpProxy: 'http://[::1]:7890' },
    })
  })

  it('ignores blank lines', () => {
    expect(parseScutilProxy(`\n\n${STATIC_OUTPUT}\n`)).toMatchObject({
      settings: { httpProxy: 'http://127.0.0.1:7890' },
    })
  })

  it('merges every ExceptionsList array scutil prints', () => {
    const output = STATIC_OUTPUT.replace(
      '  HTTPEnable : 1\n',
      '  ExceptionsList : <array> {\n    0 : *.corp.example\n  }\n  HTTPEnable : 1\n',
    )
    expect(parseScutilProxy(output)).toMatchObject({
      settings: { exceptions: '*.local,169.254/16,*.corp.example' },
    })
  })

  it('accepts a file PAC URL', () => {
    const output = PAC_OUTPUT.replace(
      'http://127.0.0.1:1088/proxy.pac',
      'file:///Users/example/proxy.pac',
    )
    expect(parseScutilProxy(output)).toMatchObject({
      settings: { kind: 'pac', pacUrl: new URL('file:///Users/example/proxy.pac') },
    })
  })

  it('reports an enabled PAC with no usable URL instead of silently connecting direct', () => {
    for (const value of ['not a url', 'ftp://example/proxy.pac']) {
      const output = PAC_OUTPUT.replace('http://127.0.0.1:1088/proxy.pac', value)
      expect(parseScutilProxy(output)).toEqual({
        kind: 'problem',
        message: 'the system proxy auto-configuration URL is not usable; connecting directly',
      })
    }
    const missing = PAC_OUTPUT.replace('  ProxyAutoConfigURLString : http://127.0.0.1:1088/proxy.pac\n', '')
    expect(parseScutilProxy(missing)).toEqual({
      kind: 'problem',
      message: 'the system proxy auto-configuration URL is not usable; connecting directly',
    })
  })

  it('ignores a line inside an exceptions array that is not a numbered entry', () => {
    const output = STATIC_OUTPUT.replace('    1 : 169.254/16\n', '    note : not an entry\n    1 : 169.254/16\n')
    expect(parseScutilProxy(output)).toMatchObject({
      settings: { exceptions: '*.local,169.254/16' },
    })
  })

  it('reports an enabled proxy with an unreadable port', () => {
    for (const value of ['not-a-port', '0']) {
      const output = STATIC_OUTPUT.replace('  HTTPPort : 7890\n', `  HTTPPort : ${value}\n`)
      expect(parseScutilProxy(output)).toEqual({
        kind: 'problem',
        message: 'the system HTTP proxy is enabled without a usable host and port; connecting directly',
      })
    }
  })

  it('reports an enabled proxy with no host', () => {
    const output = STATIC_OUTPUT.replace('  HTTPProxy : 127.0.0.1\n', '  HTTPProxy : \n')
    expect(parseScutilProxy(output)).toEqual({
      kind: 'problem',
      message: 'the system HTTP proxy is enabled without a usable host and port; connecting directly',
    })
  })

  it('reports an enabled proxy whose host is not a usable URL host', () => {
    const output = STATIC_OUTPUT.replace('  HTTPProxy : 127.0.0.1\n', '  HTTPProxy : not a host\n')
    expect(parseScutilProxy(output)).toEqual({
      kind: 'problem',
      message: 'the system HTTP proxy is enabled without a usable host and port; connecting directly',
    })
  })

  it('reports an enabled proxy whose host and port keys are absent', () => {
    const output = STATIC_OUTPUT
      .replace('  HTTPProxy : 127.0.0.1\n', '')
      .replace('  HTTPPort : 7890\n', '')
    expect(parseScutilProxy(output)).toEqual({
      kind: 'problem',
      message: 'the system HTTP proxy is enabled without a usable host and port; connecting directly',
    })
  })

  it('reports an enabled secure proxy with no usable port', () => {
    const output = STATIC_OUTPUT.replace('  HTTPSPort : 7891\n', '  HTTPSPort : 70000\n')
    expect(parseScutilProxy(output)).toEqual({
      kind: 'problem',
      message: 'the system HTTPS proxy is enabled without a usable host and port; connecting directly',
    })
  })

  it('returns no settings when every mechanism is disabled', () => {
    expect(parseScutilProxy(PAC_OUTPUT.replace('ProxyAutoConfigEnable : 1', 'ProxyAutoConfigEnable : 0')))
      .toEqual({ kind: 'none' })
  })

  it('returns no settings for empty or unrelated output', () => {
    expect(parseScutilProxy('')).toEqual({ kind: 'none' })
    expect(parseScutilProxy('<dictionary> {\n  SOCKSEnable : 0\n}\n')).toEqual({ kind: 'none' })
  })
})

describe('readSystemProxySettings', () => {
  it('does not run scutil away from macOS', async () => {
    let called = false
    const result = await readSystemProxySettings('linux', async () => {
      called = true
      return PAC_OUTPUT
    })
    expect(result).toEqual({ kind: 'none' })
    expect(called).toBe(false)
  })

  it('reads scutil on macOS and returns its parsed settings', async () => {
    const result = await readSystemProxySettings('darwin', runner(PAC_OUTPUT))
    expect(result).toMatchObject({ kind: 'settings', settings: { kind: 'pac' } })
  })

  it('reports a failed scutil invocation instead of throwing', async () => {
    const result = await readSystemProxySettings('darwin', async () => {
      throw new Error('scutil missing')
    })
    expect(result).toEqual({
      kind: 'problem',
      message: 'could not read the macOS proxy settings; connecting directly',
    })
  })
})
