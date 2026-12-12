---
description: "The shared ctx.endpoint connection service for a Windows execution endpoint: configuration, channel reuse, replacement after loss, and disposal."
kind: "package-reference"
---

# @deepseek-ai/dsh-endpoint

English | [中文](README.zh.md)

## Summary

`dsh-endpoint` owns the single authenticated channel between a Harness host and one Windows execution endpoint. The PowerShell executor and the filesystem provider for the same remote workspace both connect through `ctx.endpoint` instead of opening their own channels, so one TLS session serves every process and file operation. The service opens the channel on first use, shares it between concurrent callers, replaces it for later work after it ends, and closes it when the plugin unloads. It never replays work a lost channel carried.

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

Mount this service together with at least one provider that works in the endpoint's execution world: [`dsh-pwsh-endpoint`](../pwsh-endpoint/README.md) for `ctx.shell` or [`dsh-fs-endpoint`](../fs-endpoint/README.md) for `ctx.fs`. The providers declare `inject = ['endpoint']`, so a composition lists the connection row before them and the service outlives them during disposal.

### Minimal configuration

The peer address, secret, and handshake deadline are fixed for the life of the plugin.

```yaml
- id: endpoint
  name: '@deepseek-ai/dsh-endpoint'
  config:
    host: 127.0.0.1
    port: 7400
    secret: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
```

| Field | Default | Meaning |
|---|---|---|
| `host` | `127.0.0.1` | Address of the Windows helper |
| `port` | required | TCP port the helper listens on |
| `secret` | required | 256-bit pre-shared key as 64 hexadecimal characters |
| `connectTimeoutMs` | `10,000` | TLS handshake deadline; it bounds no work after the handshake |

### Connection lifecycle

The first provider operation opens the channel. Concurrent callers share that single attempt, later callers share the open channel, and a channel that ends is dropped from the service and replaced when work next needs it. Disposal closes the channel; the remote machine's kill-on-close Job Objects then terminate every process tree the channel carried.

A failed or ended channel is never reused. Each provider settles its own work — a process as `killed`, a filesystem call as `FS_IO_ERROR` — and later work starts on a new connection rather than replaying a request that may already have taken effect.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `EndpointConnection`, `Config`, lazy open, shared attempt, replacement, disposal |
| [`src/config.ts`](src/config.ts) | Ranges the schema cannot express, checked when the plugin loads |
| `tests/` | Shared-channel behavior, replacement after loss, disposal, and load-time validation |

### Main flow

`connect()` returns the open channel, the attempt currently opening one, or a fresh authenticated channel. `open()` authenticates with the configured secret and the endpoint transport's handshake deadline, then adopts the session. If the service was disposed while the channel opened, it closes that channel and reports `ENDPOINT_CLOSED` instead of adopting it.

### Invariants and ownership

- One channel per context. Providers never open a channel of their own and never close the shared one.
- Handshake failures surface to the caller that needed the connection; an attempt no caller awaits does not become an unhandled rejection.
- Disposal is idempotent and refuses later connections with `ENDPOINT_CLOSED`.
- The service owns connection geometry only. Execution budgets and path boundaries stay with the providers that resolve them.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Windows execution endpoint](../windows-endpoint/README.md) — the frames, the TLS channel, and the session consumers send primitives over.
- [PowerShell endpoint executor](../pwsh-endpoint/README.md) — the `ctx.shell` provider that shares this connection.
- [Endpoint filesystem](../fs-endpoint/README.md) — the `ctx.fs` provider that shares this connection and fences paths.
- [Windows execution endpoint decision](../../../.agents/notes/implemented/architecture/2026-12-09-windows-remote-execution-endpoint.md) — the four layers and the decisions this service realizes.

-----

<a id="model-experience"></a>
## Model Experience

None, as the service transports private provider operations and the providers own every model-visible tool and result.

#### KV Cache effect

No direct invalidation; the named consumers own any request-prefix changes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **One static pre-shared key** — the secret authenticates both directions, has no forward secrecy, and rotates by editing the helper's file and this configuration. A second host, per-host audit, or rotation requirement moves the endpoint to mTLS.
- **No reconnect or replay** — a lost channel is replaced for later work, but nothing it carried is replayed. A caller decides whether to repeat an operation whose remote outcome is unknown.
- **No confinement** — the channel carries no sandbox primitive; it runs as the connecting user.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The service deliberately does not expose the channel to providers as an owned resource. A provider that closed the shared channel on its own unload would break another provider still using it, so disposal belongs to this service and providers only settle or replace their own work.

</details>
