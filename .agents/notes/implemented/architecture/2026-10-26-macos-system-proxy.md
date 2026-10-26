# Agent Note: macOS system proxy settings drive outbound routing

Status: implemented

English | [中文](2026-10-26-macos-system-proxy.zh.md)

## Problem

The harness resolved outbound proxy configuration only from its launch environment. Node's `fetch` ignores that environment on its own, and no part of the runtime reads the operating system's proxy settings. On the machine that prompted this change, macOS reported a PAC (`ProxyAutoConfigEnable = 1`, `http://127.0.0.1:1088/proxy.pac`) and no fixed proxy. The PAC sends `api.deepseek.com` to `PROXY 127.0.0.1:1087` while sending `baidu.com` and loopback direct, so a PAC-aware client is required rather than one static endpoint. [The environment proxy policy](2026-08-27-outbound-proxy-policy.md) had rejected OS settings for three measured reasons: `scutil --proxy` found nothing on its author's machine, an OS bypass list carries CIDR entries, and a second matcher would be needed. The first was machine-specific; the other two are handled here.

## Decision

- **Resolution order is environment, then macOS system settings, then direct.** Any non-blank `http_proxy`, `https_proxy`, or `all_proxy` in the launch snapshot suppresses system discovery, including a value resolution refuses: naming a scheme is the user's choice, and a refused value keeps that scheme direct. `DSH_SYSTEM_PROXY=off` skips the system layer.
- **`scutil --proxy` is the system reader.** An enabled PAC wins over fixed proxies. A fixed HTTPS proxy falls back to the HTTP proxy; `ExceptionsList` entries merge with `NO_PROXY`. A mechanism enabled without a usable host and port is reported and the agent connects directly.
- **A PAC is loaded and compiled once, then evaluated per request.** `pac-resolver` compiles `FindProxyForURL` in a QuickJS WASM sandbox (`quickjs-wasi`), and the loader is imported only when a PAC is configured. The first usable directive wins: `DIRECT` is direct, `PROXY`, `HTTP`, and `HTTPS` become an undici `ProxyAgent`, and `SOCKS` and unknown directives are skipped. A PAC problem is reported at most once per installed policy. The PAC URL is never echoed.
- **Routing stays in the global dispatcher.** A PAC install composes the direct `Agent` with an interceptor that evaluates the PAC for each request's URL and delegates to a cached `ProxyAgent` or the direct pool. It does not patch `globalThis.fetch`, so plain `fetch()` and every SDK that reaches it stay covered. `proxyRouteFor` became asynchronous because a PAC may resolve a hostname. Its proxied route carries the cached `ProxyAgent` for the PAC's chosen endpoint, so a caller that branches on the route cannot be handed a direct connection by a second evaluation. Disposal waits for in-flight evaluations and the dispatches they start before closing the proxy agents and the QuickJS runtime.
- **Loopback and `NO_PROXY` apply before the PAC.** The same bypass predicate now recognizes IPv4 CIDR entries, including macOS's short `169.254/16` spelling, because an OS `ExceptionsList` carries them. IPv6 CIDR remains unmatched.
- **Children receive static proxies, not PAC decisions.** A fixed or environment proxy publishes through `proxyEnvironmentForChild()` as before. A PAC cannot be represented by one environment value, so PAC mode returns an empty overlay and spawned MCP servers, subagent CLIs, and shell commands connect directly.
- **Failures are reported and direct.** An unreadable `scutil`, an unreachable or invalid PAC, a compile failure, and an evaluation failure each produce one diagnostic and leave the affected requests direct; the agent still starts. The PAC fetch has a five-second startup timeout.
- **Tests isolate the host.** `scripts/test-proxy-environment.ts` sets `DSH_SYSTEM_PROXY=off`. `tests/system.spec.ts` injects a `scutil` runner; `tests/system-install.spec.ts` mocks the system and PAC loaders; `tests/pac.spec.ts` compiles a real PAC through QuickJS.

## Alternatives considered

**Keep environment-only and document exporting variables.** Rejected: a user who configured only the macOS system proxy, as a PAC here, gets no routing and no diagnostic, which is the report that prompted this change. Environment variables remain the portable and higher-precedence mechanism.

**Read only fixed HTTP and HTTPS system proxies.** Rejected: the measured machine has both disabled while its PAC is enabled, so this would have changed nothing.

**Use the PAC's single proxy endpoint for all traffic.** Rejected: the PAC intentionally keeps China-IP and local destinations direct; a static endpoint loses that decision.

**Patch `globalThis.fetch` and pass a per-request dispatcher.** Rejected: composing the dispatcher keeps one routing mechanism for fetch and non-fetch callers of the global dispatcher, and avoids a second installed path that future outbound code could miss.

**Use `pac-proxy-agent` or another `node:http` agent.** Rejected: those integrate with `http.Agent`, not undici's `Dispatcher`, which is what Node's `fetch` resolves.

**Refresh the PAC periodically or per request.** Rejected: the launch snapshot semantics already apply to environment variables, and a PAC change takes effect at the next launch. Per-request fetching would add a network dependency to every request.

**Read Windows and Linux system settings too.** Deferred: the environment variables are the established mechanism on those platforms, and the prompting system is macOS. `system.ts` is the extension point if that changes.

## Consequences

- A macOS user with a system PAC or fixed proxy is proxied with no configuration, while exported variables still win. `DSH_SYSTEM_PROXY=off` restores environment-only behavior.
- PAC mode leaves child processes direct; a user who needs MCP servers or subagent CLIs proxied must export the variables, which also take precedence for the parent.
- PAC support adds `pac-resolver` and `quickjs-wasi` (about 3 MB installed, MIT) as lazy dependencies and adds a `scutil` call plus a PAC fetch to startup. The PAC fetch is bounded at five seconds; a slow or unreachable PAC delays startup by that bound and then connects directly.
- The documented `NO_PROXY` vocabulary now includes IPv4 CIDR; an IPv6 CIDR entry remains ignored rather than approximated.
- The earlier rejection of OS proxy support in [the environment proxy note](2026-08-27-outbound-proxy-policy.md) is reversed for macOS; that note now points here for the system layer.
- No model-visible input or transcript output changes, so no recorded-session snapshot changes.

## Testing

`packages/util/http-proxy` holds 147 tests at 100% statements, branches, functions, and lines. `tests/system.spec.ts` covers `scutil` fixtures for PAC, fixed proxies, exception lists, missing fields, malformed URLs, and runner failures; `tests/policy.spec.ts` covers resolution and bypass matching, including IPv4 CIDR. `tests/pac.spec.ts` loads a PAC over `file:` and HTTP, evaluates it concurrently through real QuickJS, and covers directive ordering, malformed directives, unsupported SOCKS results, missing files, and compile failures. `tests/system-install.spec.ts` drives a real fake proxy through PAC and fixed system settings, asserts loopback and `NO_PROXY` bypass, the once-only diagnostics, child-environment behavior, disposal, and precedence over the environment. `tests/install.spec.ts` keeps the environment and nested-install cases; `tests/matcher-parity.spec.ts` checks the documented bypass vocabulary against an actual fetch. `scripts/test-proxy-environment.spec.ts` pins the new `DSH_SYSTEM_PROXY=off` isolation.
