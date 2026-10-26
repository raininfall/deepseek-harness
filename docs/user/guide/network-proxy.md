# Run DSH behind a network proxy

English | [中文](network-proxy.zh.md)

DSH routes its outbound requests — model calls, web search, page fetches, and MCP servers over HTTP — through the proxy named by the standard proxy environment variables or, on macOS, by the system network settings. It reads both at launch; nothing else needs configuring. A few paths stay direct by design or by runtime limit, listed under "What stays direct" below.

## Export the variables, or use the system setting

```sh
export HTTPS_PROXY=http://127.0.0.1:7890
export HTTP_PROXY=http://127.0.0.1:7890
```

Put both lines in your shell profile so every `dsh` invocation inherits them, or in `$DSH_HOME/.env` (`~/.dsh/.env` by default) next to your API key; an exported variable always wins over that file. A project's own `.env` cannot set them: it arrives with `git clone`, and DSH refuses to start rather than let a repository decide where your traffic goes.

On macOS, when neither `HTTP_PROXY`, `HTTPS_PROXY`, nor `ALL_PROXY` is set, DSH reads `scutil --proxy` and follows what it selects:

- A PAC (automatic proxy configuration) is fetched once at launch, and `FindProxyForURL` runs for each request. Its per-host decision is preserved: hosts the PAC sends to `DIRECT` stay direct, including local and China-IP destinations in a split-routing PAC.
- Fixed HTTP and HTTPS proxies install as a normal policy, and their `ExceptionsList` is merged with `NO_PROXY`.
- `DSH_SYSTEM_PROXY=off` ignores the system settings. Use it when you want only the exported variables, or when a TUN interface already routes the traffic.

A proxy that needs credentials takes them in the URL: `http://user:password@proxy.example:8080`. DSH never prints the URL back: a diagnostic names the variable it rejected, so neither the username nor the password appears anywhere. The system layer has no separate credential setting; a PAC URL is used as configured and never echoed.

## Why your browser is proxied but your terminal is not

This is the most common surprise, and it is not specific to DSH. There is no single "system proxy" that all software obeys — there are three unrelated mechanisms:

| Mechanism | Who follows it |
|---|---|
| The operating system's proxy settings | Safari, most native macOS apps, Chrome and Edge, and DSH on macOS |
| The `HTTP_PROXY` / `HTTPS_PROXY` environment variables | `curl`, `git`, `npm`, `pip`, and DSH |
| TUN mode (a virtual network interface) | Everything, transparently |

The "system proxy" switch in a proxy application such as Clash writes only the first one. Browsers pick it up; most command-line tools never see it. DSH is the macOS exception: it reads the system setting when the environment names no proxy, so a PAC or fixed proxy configured there works without exporting anything. An exported variable still wins when both exist.

## Choose what stays direct

`NO_PROXY` lists hosts to reach directly:

```sh
export NO_PROXY=internal.example.com,.corp.example.com,registry.local
```

An entry names a host and matches it together with every subdomain under it: `NO_PROXY=example.com` also sends `api.example.com` direct. A leading `.` or `*.` is accepted and means the same thing. An entry may carry a `:port`, and `*` bypasses everything.

**IPv4 CIDR entries work; IPv6 CIDR entries do not.** `NO_PROXY=10.0.0.0/8,169.254/16` bypasses those ranges, including macOS's short spelling such as `169.254/16`. An IPv6 range is ignored. On macOS, the system `ExceptionsList` is merged into this list automatically.

You do not need to list `localhost` or `127.0.0.1`. DSH always bypasses loopback, because its own Web UI and local servers would otherwise route through the proxy and loop.

## Limits worth knowing

**SOCKS proxies are not supported.** A `socks5://` value is reported at startup and skipped, and DSH connects directly for the scheme that named it — setting `HTTPS_PROXY=socks5://…` alongside a usable `HTTP_PROXY` leaves `https:` direct rather than borrowing the HTTP proxy. A PAC directive naming SOCKS is skipped the same way, and the next usable directive is tried. Point the variables at your proxy application's HTTP port instead — most expose both, and the HTTP one is usually a neighbouring port number.

**`ALL_PROXY` alone is enough.** DSH falls back to it for both schemes, even though Node and curl differ on this. Setting `HTTPS_PROXY` explicitly is still clearer.

**A TLS-intercepting corporate proxy needs its certificate.** If requests fail with a certificate error once the proxy is reachable, point Node at your organisation's CA bundle before launching:

```sh
export NODE_EXTRA_CA_CERTS=/path/to/corporate-ca.pem
```

Node reads that variable only at process start, so export it before running `dsh`.

**System settings are macOS-only and are read once.** Windows and Linux use the variables. A macOS PAC change, or replacing it with a fixed proxy, takes effect on the next `dsh` launch; the PAC URL must be reachable over HTTP, HTTPS, or `file` at startup within a five-second timeout. A PAC that calls `dnsResolve` performs a DNS lookup for each request it evaluates.

**Tools DSH runs for you follow a fixed or exported proxy.** Commands in the bash tool, `git`, `gh`, and MCP servers started as child processes inherit these variables, and they inherit a fixed macOS system proxy the same way. With a PAC they do not: a per-host decision cannot be expressed as proxy variables, so those processes connect directly. A child Node program uses its own installed runtime: Node 22.21+ and Node 24+ honor these variables; an older runtime connects directly. If one of your proxy variables holds a value DSH rejected — a SOCKS URL, say — Node-based tools also connect directly rather than fail to start, while `curl` and `git` still read that value.

**A password in the proxy URL reaches those tools too.** `HTTPS_PROXY=http://alice:s3cret@proxy.example:8080` is a normal environment variable, so every command DSH runs — including the ones the model writes — can read it, and a command that prints its environment puts the password in output that is kept. This is how the variable already behaves for everything else in your shell. If that matters, give the proxy a credential-free entry point, or authenticate it some other way than in the URL.

## What stays direct

Not every request DSH makes goes through the proxy:

- **Anything on this machine.** Loopback is always direct: `localhost`, the whole `127.0.0.0/8` range, `::1`, and `0.0.0.0`. A proxy cannot usefully reach a service that only listens locally.
- **Code the model writes.** Workflow workers and Node ptc-runtime processes receive no proxy settings, so model-authored scripts cannot read a proxy URL that may carry a password. Direct requests must configure any required proxy themselves and remain subject to the execution sandbox.
- **Usage telemetry.** The OTLP exporter uses Node's own HTTP client rather than the one a proxy configures, so telemetry connects directly and simply fails where direct egress is blocked. Nothing you do in DSH depends on it. Set `DSH_TELEMETRY_MODE=DISABLED` to turn it off entirely.
- **`web_fetch` to a literal private address.** A URL naming an address like `http://10.0.0.5/` is refused rather than handed to the proxy, the same refusal it gets with no proxy configured. Under a PAC, a host the PAC decides to reach directly keeps the resolved-and-pinned path; a host it proxies delegates destination selection to the proxy.

## Check that it worked

Ask the agent to fetch a page and watch your proxy application's connection log:

```sh
dsh --profile headless "fetch https://example.com and tell me the page title"
```

If the request does not appear there, confirm which layer is active:

```sh
scutil --proxy
env | grep -i proxy
```

A macOS system proxy is in use when `ProxyAutoConfigEnable`, `HTTPEnable`, or `HTTPSEnable` is `1` and `DSH_SYSTEM_PROXY` is not `off`. The variables are in use when one of them appears in the second command's output; an exported variable wins over the system setting.
