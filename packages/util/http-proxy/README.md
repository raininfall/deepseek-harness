---
description: "Outbound HTTP proxy support for the harness: how one policy resolved from the launch environment or macOS system settings reaches every request Node's fetch would otherwise send direct."
kind: "package-reference"
---

# @deepseek-ai/dsh-http-proxy

English | [中文](README.zh.md)

## Summary

Use this package to apply one outbound HTTP proxy policy to Harness requests that use Node's built-in `fetch`, including LLM, web-search, and HTTP MCP traffic. The launcher reads standard proxy environment variables once and, on macOS, falls back to the system's fixed proxy or PAC settings when the environment names none. Ordinary `fetch` callers require no extra imports or changes. Local loopback traffic stays direct, while unsupported proxy values and unusable system settings are reported and skipped. Public helpers let callers route transports with their own proxy settings, prepare child-process environments, or clear proxy variables for isolated replays.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Nothing to mount, and nothing to configure. The `dsh` launcher resolves and installs the policy for every profile before the first plugin loads, so a user who exports `HTTPS_PROXY` is proxied everywhere. On macOS, a user who configured a fixed proxy or a PAC in the system network settings is proxied without exporting anything; `DSH_SYSTEM_PROXY=off` ignores those settings. This is a library rather than a plugin because transport policy has one answer per process: there is no second implementation to swap and no scope narrower than the process to give one.

### Writing a new outbound call

Plain `fetch()` is proxied, and so is any SDK that reaches `globalThis.fetch` — the MCP HTTP transport and the pi-ai provider stack both do. Verify each SDK's actual transport; exceptions belong under [Known Limitations and Deferred Work](#known-limitations-and-deferred-work).

| You are writing | Use |
|---|---|
| A plain request, or an SDK that reaches `globalThis.fetch` | nothing — the global dispatcher already routes it |
| A call that needs its own transport choice, such as HTTP/1.1 only | `createRouteDispatcher(env, { allowH2: false })`, use it as `dispatcher`, close it when done |
| A call that must branch on whether this request is proxied | `await proxyRouteFor(url)` |
| An SDK that takes a proxy URL of its own | `await proxyRouteFor(url)`, and pass `route.proxy` |
| A spawn whose environment you build yourself | apply `proxyEnvironmentForChild()` to it (`undefined` means remove) |
| A harness that must reach its own fixture server | apply `clearedProxyEnv()` to the spawn |

`proxyRouteFor` is asynchronous because a PAC may need to resolve a hostname before it can answer. It gives back more than the answer: its proxied arm carries the transport already routing by this policy — the global dispatcher for a fixed policy, or the cached proxy agent for the endpoint a PAC named. A caller that read the policy and then built its own transport cannot have an unmount land between the two, and a caller that skipped address pinning cannot have a second PAC evaluation discover a direct route. The route's `dispatcher` belongs to this package's undici; send through `undici.fetch` or `undici.request`, as `web-fetch-http` does.

Constructing `new Agent(...)` and passing it as `dispatcher` overrides the global one and silently bypasses the proxy. `verify-no-bare-dispatcher` rejects that outside this package. A call site that legitimately owns its transport, because it carries per-request state a process-wide dispatcher cannot hold, says so with a `proxy-exempt:` comment on the line.

That gate cannot see inside an SDK, so each outbound call site carries an `egress.spec.ts` that drives its actual transport through a fake proxy and checks the observed route. Every new outbound call site must include that transport test. Telemetry asserts its direct-route exception. These tests detect dependency changes that alter routing without changing the call site.

### What the policy reads

`http_proxy`, `https_proxy`, `no_proxy`, and `all_proxy`, lowercase first and uppercase as the fallback, with a blank value treated as unset. `ALL_PROXY` backs both schemes, and HTTPS falls back to the HTTP proxy last — neither Node nor undici derives the first of these on its own. Values come from the launcher's snapshot: an exported variable first, then `$DSH_HOME/.env`. A project's own `.env` cannot carry these names — that file arrives with a clone, and the launcher refuses to start rather than let a repository choose where the harness sends its traffic.

The launch environment wins. When it names no proxy at all — including a value this package refuses — macOS system settings are read from `scutil --proxy`. A PAC takes precedence over fixed proxies: it is fetched and compiled once, and `FindProxyForURL` runs per request, with the first usable directive winning. A fixed proxy installs as a normal policy, and its `ExceptionsList` is merged with `NO_PROXY`. Set `DSH_SYSTEM_PROXY=off` to ignore the system layer.

Loopback is always bypassed — `localhost`, the whole `127.0.0.0/8` range, `::1`, `0.0.0.0`, and the IPv4-mapped spellings of those. The harness's own Web UI, Connection transport, and every local test server would otherwise route through the proxy and loop. The published bypass list names only the four literal entries an environment reader can match; `proxyForUrl` recognises the range itself, because a list entry cannot express one.

An IPv4 CIDR entry matches the addresses inside it, including the short spelling macOS writes such as `169.254/16`. An IPv6 CIDR entry matches nothing.

### Failures

A proxy value the package cannot use — a SOCKS or PAC URL in the environment, an unparseable string, an unsupported scheme — is reported and skipped, and that scheme connects directly. The variable may have been exported for other tools, so it must not stop the agent from starting.

A system configuration that cannot be read, fetched, compiled, or evaluated is reported the same way: the affected requests connect directly and the agent still starts. A PAC problem is reported at most once per installed policy, and no diagnostic echoes the PAC URL or proxy credentials.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

### Design philosophy

**One resolution, one matcher.** `proxyForUrl()` and the installed dispatcher must never disagree about a URL, or `dsh-web-fetch-http` would pin a connection the dispatcher meant to tunnel. The dispatcher is therefore an `Agent` whose per-origin `factory` calls `proxyForUrl()` itself, so there is no second parser to drift from the first. For a PAC, the dispatcher applies the same loopback and bypass rules, evaluates the PAC, and delegates to a cached `ProxyAgent` or to the direct pool. It composes the direct agent rather than replacing `globalThis.fetch`, so every plain `fetch()` and every SDK that reaches it stays covered.

**HTTP/2 is the caller's choice.** undici negotiates HTTP/2 by default, and an idle h2 session then raises an informational `UND_ERR_INFO` error that callers treating every uncaught exception as fatal turn into a process exit. `installProxyFromEnvironment` and `createRouteDispatcher` accept `allowH2: false` for a caller that cannot tolerate that event, and neither changes the default for other outbound requests.

**A child inherits the user's own values, and the resolved policy for what they left unset.** A scheme the user named in either casing reaches a child exactly as they wrote it, so a SOCKS proxy `curl` uses is never replaced by an HTTP one named for another scheme. A scheme they named in neither casing carries the resolved value instead, because otherwise the child's routing diverges from its parent's: Node's `NODE_USE_ENV_PROXY` does not read `ALL_PROXY`. A fixed macOS system proxy publishes exactly like an environment proxy. A PAC decides per host, so no environment value can represent it: in PAC mode `proxyEnvironmentForChild()` returns an empty overlay and children connect directly. The bypass list is always the resolved one — it only ever adds the loopback entries, so nothing the user wrote is lost. The cost of one routing answer for parent and child alike is that `curl` also sees the `https:` proxy this package derives from the HTTP one. One exception protects the child itself: when a value it receives is one this package refused — a SOCKS URL kept for `curl` — the `NODE_USE_ENV_PROXY` flag is withheld, because Node parses `HTTP_PROXY` and `HTTPS_PROXY` under that flag before running the program and exits on such a value. A child Node then connects directly, as this process already reported for that scheme, instead of failing to start.

### Source map

| File | Holds |
|---|---|
| `src/policy.ts` | Environment resolution and bypass matching; a diagnostic names the variable, never its value. Imports no transport, so it stays loadable where undici is absent. |
| `src/system.ts` | macOS `scutil --proxy` parsing and the default `scutil` runner. |
| `src/pac.ts` | PAC loading, QuickJS compilation, and directive parsing. |
| `src/install.ts` | The global dispatcher, the active-policy record, static and PAC installation, the route, and the child environment. Imports undici and the PAC runtime dynamically. |
| `src/index.ts` | The package face: five functions and two types. |

### Bypass matching

An entry names a host and matches it together with every subdomain under it: `NO_PROXY=example.com` also bypasses `api.example.com`. A leading `.` or `*.` is accepted and means the same thing. An entry may carry a `:port`, and `*` bypasses everything. A bracketed or bare IPv6 literal matches either way — a bare `::1` is *not* read as host `:` port `1`, which is how undici's own matcher fails and why the resolved list carries both `::1` and `[::1]`. An IPv4 CIDR entry matches the addresses inside the range, with trailing octets optional as macOS writes them; an entry this package cannot read matches nothing rather than falling back to a broader match.

-----

<a id="further-exploration"></a>
## Further Exploration

- [Network proxy guide](../../../docs/user/guide/network-proxy.md) — environment precedence, macOS system settings, and how a PAC decides each request.
- [`dsh-web-fetch-http`](../../web/web-fetch-http/README.md) — the one consumer whose safety rules change under a proxy.

-----

<a id="model-experience"></a>
## Model Experience

None, as transport policy only: it changes how bytes reach the network and registers no prompt, schema, or result text.

#### KV Cache effect

No direct invalidation: the package contributes no request tokens and never mutates a request prefix, so provider cache reuse is unaffected.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define when the package is a poor fit. They are current package constraints.

- **SOCKS and unsupported PAC directives** — A SOCKS environment value is reported and that scheme stays direct. A PAC result is tried in order: `PROXY`, `HTTP`, `HTTPS`, and `DIRECT` are honoured, while `SOCKS` and unknown directives are skipped and reported once when nothing usable remains. The first usable directive wins; DSH does not try a later directive after choosing one, so a PAC failover list provides no fallback.
- **macOS system settings only** — Windows and Linux read only the environment variables. So does macOS when the environment names any proxy, including a refused value. A PAC is read once at startup, so a system change takes effect on the next launch; its URL must be reachable over `http:`, `https:`, or `file:` within the five-second startup timeout, and an evaluation that calls `dnsResolve` performs a DNS lookup.
- **PAC children connect directly** — A per-host decision cannot be expressed as proxy variables, so MCP servers, subagent CLIs, and shell commands receive no proxy environment in PAC mode. Fixed system proxies publish like environment proxies.
- **No custom certificate authority** — a TLS-intercepting corporate proxy needs `NODE_EXTRA_CA_CERTS` set on the process before launch, which this package neither sets nor validates.
- **A spawned child honors the policy only on a new enough runtime, and only when every value it inherits is one Node accepts** — it reads the published environment through Node's `NODE_USE_ENV_PROXY` (22.21+, 24+); a child launched with an older Node stays direct. A user whose environment also names a SOCKS or otherwise refused proxy leaves every child Node direct: the flag is withheld so the child can start at all. A child also matches bypass entries with Node's own `NO_PROXY` rules, which differ from this package's in their separators and IPv4-range support. Nothing in this process depends on a Node version: every in-process request reaches the global dispatcher.
- **Telemetry is direct by design** — the OTLP exporter posts through `node:http`, which no global dispatcher reaches. Routing it would need either an `http.Agent` whose `proxyEnv` option post-dates the lowest supported Node, or the SDK's `fetch` transport, which has no compression while the shipped profile enables gzip. Telemetry is the one channel whose loss costs the user nothing, so it stays where it was; `DSH_TELEMETRY_MODE=DISABLED` turns it off.
- **Model-authored programs receive no proxy settings** — the Node ptc-runtime process and workflow worker do not inherit a proxy URL that may contain `user:password`. Their direct requests need their own configuration and remain subject to the execution sandbox.
- **The regression gate sees source, not dependencies** — `verify-no-bare-dispatcher` parses `packages/*/*/src` and `apps/*/src`; tests, scripts, and the internals of a third-party SDK are outside it. That is why every outbound call site also carries an `egress.spec.ts`.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Reaching Node's built-in `fetch` from a userland undici relies on both writing the legacy `Symbol.for('undici.globalDispatcher.1')` slot. That is an implicit cross-version coupling, not a contract — see [corepack#834](https://github.com/nodejs/corepack/issues/834) for it breaking. `tests/install.spec.ts` asserts a real request reaches a loopback proxy, so a version bump that breaks the coupling fails there rather than in the field.

The PAC runtime (`pac-resolver` and `quickjs-wasi`) is imported only when a PAC is configured. `tests/pac.spec.ts` compiles a real PAC through QuickJS; `tests/system-install.spec.ts` mocks the loader so routing cases stay fast and hermetic.

</details>
