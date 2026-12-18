---
description: "The PowerShell executor for a remote Windows machine: choosing, configuring, and debugging commands sent over the Windows execution endpoint."
kind: "package-reference"
---

# @deepseek-ai/dsh-pwsh-endpoint

English | [中文](README.zh.md)

## Summary

`dsh-pwsh-endpoint` is the PowerShell executor for a Windows machine that is not the harness host. Every command runs as a fresh, non-interactive `pwsh -Command` process on the machine that owns the files and processes, while the agent, the Session, and the model-facing tools stay on the host. It is the remote twin of `dsh-pwsh-local`: the same argv, defaults, and result format, so a composition swaps one for the other without touching a tool schema. Its `./sandbox` entry twins `dsh-pwsh-sandbox`, confining commands through the AppContainer provider. The shared authenticated channel belongs to [`@deepseek-ai/dsh-endpoint`](../endpoint/README.md); frames and helper primitives belong to [`@deepseek-ai/dsh-windows-endpoint`](../windows-endpoint/README.md).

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

Mount this executor when the commands an agent runs belong on another Windows machine: the harness keeps the model, the Session log, and the tool definitions, and this provider sends each finished command line to a helper running there. It registers as `ctx.shell`, so the model-facing `pwsh` tool and every in-process consumer of the seam work over it unchanged.

### When to choose it

Choose it when the workspace lives on a Windows machine reachable from the host and a helper process is running there. Choose `dsh-pwsh-local` when commands should run on the harness host itself. There is no fallback between them: a composition mounts exactly one `ctx.shell` provider, and the two are never mixed inside one context. Choose the `./sandbox` entry below when the remote commands must not run with the connecting user's full file authority.

The deployment owns the helper: it starts `listenEndpointServer` with a 256-bit secret and attaches `attachEndpointHelper` to every accepted channel. It also mounts the shared connection service, which owns the channel this executor uses. This package owns the host side of command execution only.

### Minimal configuration

The connection is another plugin; the execution budgets are live and can change without a reload.

```yaml
- id: endpoint
  name: '@deepseek-ai/dsh-endpoint'
  config:
    host: 127.0.0.1
    port: 7400
    secret: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
- id: pwsh
  name: '@deepseek-ai/dsh-pwsh-endpoint'
  config:
    cwd: C:\projects\workspace
```

| Field | Default | Meaning |
|---|---|---|
| `cwd` | none — falls back to the host process directory, which must be a Windows path | Default working directory on the Windows machine |
| `timeoutMs` | `120,000` | Default foreground timeout, in milliseconds |
| `maxTimeoutMs` | `600,000` | Cap for per-call timeout overrides |
| `maxOutputBytes` | `64,000` | Per-stream in-memory output cap; overflow spills to a host temp file |
| `maxSpillBytes` | `67,108,864` | Per-stream full-output spill cap |
| `graceMs` | `3,000` | Bound on draining output still buffered remotely after the process settles |
| `pwshPath` | `pwsh` | PowerShell executable on the Windows machine; nothing is probed remotely |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-pwsh-endpoint) is the exhaustive source for every accepted field and its JSDoc.

<a id="confining-remote-commands"></a>
### Confining remote commands

Mount `@deepseek-ai/dsh-pwsh-endpoint/sandbox` in place of this package when remote commands must not run with the connecting user's full file authority, together with the AppContainer sandbox provider and `@deepseek-ai/dsh-sandbox-policy`. The confining executor inherits this package's config and process mechanics verbatim and requires two more services: it wraps the pwsh argv through `ctx.sandbox` before the command line is joined, so each report carries `sandbox: { mode, denied, enforcement }` exactly like `dsh-pwsh-sandbox` does locally. The policy's workspace root becomes the call's working directory on the Windows machine — host-side roots name no path there and are dropped, the same derivation other remote runs make.

```yaml
- id: endpoint
  name: '@deepseek-ai/dsh-endpoint'
  config:
    host: 127.0.0.1
    port: 7400
    secret: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
- id: sandbox
  name: '@deepseek-ai/dsh-windows-endpoint/sandbox'
  config:
    runnerCommand: ['node', 'C:\\dsh\\endpoint-helper\\lib\\bin.js']
    scratchRoot: 'C:\\dsh-scratch'
- id: sandbox-policy
  name: '@deepseek-ai/dsh-sandbox-policy'
  config:
    mode: read-only
    workspaceRoot: !!js process.cwd() # fallback for calls without a session cwd
- id: pwsh
  name: '@deepseek-ai/dsh-pwsh-endpoint/sandbox'
  config:
    cwd: C:\projects\workspace
```

`danger-full-access` skips the provider entirely. A runner that fails to start the command reports itself with a `dsh-appcontainer-run:` line at exit code 127: the confined foreground call throws `SANDBOX_UNAVAILABLE` and a background process carries `runnerFailed`, never a silent unconfined run. A spawn the helper refuses keeps the plain executor's settlement — the note lands on standard error and `result()` rejects — because on Windows a missing working directory and a missing runner program both reach the host as the same `spawn <program> ENOENT` text, so nothing there attributes the refusal to the runner.

### Running commands

Resolve and execute as with the local executor; a nonzero exit, a timeout, or a cancellation resolves descriptively, and only infrastructure failures reject. `executionLocation` is `remote`, so the shell tool results carry `location: 'remote'` and the Session UI tags a settled row as remote; the confining entry's results also carry the sandbox mode the row shows.

```text
const execution = await ctx.shell.execute(ctx.shell.resolve({ command: 'Get-ChildItem' }))
const result = await execution.result()
if (result.timedOut) console.log('timed out after', result.timeoutMs)
```

The command string rides as one argument to `-Command`, exactly as locally: PowerShell parses the text itself and no intermediate shell exists. The host composes the whole command line and the helper splits it back with the platform's tokenizer, so the arguments the child receives are the ones the host quoted. Every command pins UTF-8 output first and runs with `NO_COLOR=1 PAGER=cat GIT_PAGER=cat`, with explicit caller entries and managed `DSH_*` facts layered after them.

Preparation is host-only and fail-fast: before any process exists the provider requires a working directory the remote machine can resolve without knowing the host's — a drive-qualified path such as `C:\work` or a UNC share. A relative or POSIX path rejects the call with `ENDPOINT_WORKDIR` instead of silently running somewhere else.

The deadline starts before the spawn round trip, so an expiry during preparation or during the round trip returns an already-settled `timedOut` handle with no output. A caller `AbortSignal` that fires before the process is published rejects the call; one that fires afterwards sends `kill` and classifies the settled process `aborted`. Both classifications are first-cause: a timeout and an abort racing before the exit report only the one that fired first.

### Background processes

Resolve with `onExpiry: 'none'` and await `execute` to run a command in the background; no deadline is armed. `readOutput()` merges the stream deltas into one consuming read, marking stderr under a `[stderr]` section; `kill()` requests termination of the process tree; `done` settles when the helper reports the outcome and never rejects. Job ids, ownership, polling, and notices belong to the generic `ctx.jobs` runtime.

A connection that ends settles every process it carried `killed` and appends a stage-neutral note to standard error; the remote machine's kill-on-close Job terminates the tree, so no kill request has to arrive first. The shared connection is replaced for a later command, which starts a new process — a lost command is never replayed.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

### Design concept

The provider is the PowerShell Service Provider for the `ctx.shell` seam whose execution world is a remote Windows machine. It owns everything pwsh-shaped — command defaulting and caps, the argv and encoding preamble, deadline fusion and first-cause classification, the model-friendly terminal environment, the consuming output merge — while the wire primitives, the request/response correlation, the helper's pull buffers, and the kill-on-close Job Objects belong to the endpoint package. Output is pulled continuously into bounded, spill-backed host collectors, which mirrors the local executor: bytes keep accumulating while the caller is not reading, memory stays at the cap, and the spill file keeps the complete stream until its own cap.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: `PwshEndpointExecutor`, `Config`, deadline wiring, shared-connection use |
| [`src/sandbox.ts`](src/sandbox.ts) | Confining `ctx.shell` provider: `SandboxPwshEndpointExecutor`, wrap, settlement facts |
| [`src/config.ts`](src/config.ts) | Configuration ranges the schema cannot express, checked before a command runs |
| [`src/process.ts`](src/process.ts) | One published execution: output pump, settlement, `readOutput`, `result` |
| [`src/command-line.ts`](src/command-line.ts) | Windows argument quoting and the shared PowerShell invocation |
| `tests/` | Scripted-helper behavior, a real-helper end-to-end suite, and local-executor parity |

### Main flow

A call runs through four steps. `resolve()` fills `workdir`, `timeoutMs`, and `stdoutMaxBytes` from config and caps the per-call override. Preparation rejects a working directory the remote machine cannot resolve and composes the invocation — `pwsh -NoLogo -NoProfile -NonInteractive -Command <encoding preamble + command>` — as one quoted command line. The provider asks `ctx.endpoint` for the shared channel and sends `spawn`; the answer publishes a handle. From then on the handle pulls both output streams until their end, and the helper reports the settled process as a separate exit frame.

The invocation is composed at an argv-level seam — `argv()`, `executeArgv()`, and `onProcessSettled()` — which the `./sandbox` entry consumes. The confining executor passes the plain argv to `ctx.sandbox.confine` with the call's policy, joins the wrapped argv instead, and stamps mode, enforcement, denial, and runner-failure facts on the settled handle and its `result()` projection.

A refused spawn settles the handle `killed` and rejects only its `result()` projection, which is the seam's infrastructure-failure case; the note `spawn failed: …` becomes standard error for both the consuming read and the offset readers. A spawn answer that arrives after the deadline is killed, so a command can never start on the remote machine without a host that reports it.

### Invariants and ownership

- The deadline is host-side and covers the spawn round trip; the helper never arms a timeout.
- First-cause classification stays host-owned even though the exit frame can carry flags: the seam guarantees `timedOut` and `aborted` are mutually exclusive, which only the fused deadline can decide.
- `done` never rejects. It settles after the exit outcome and the drained output, bounded by `graceMs` so a stream that never ends cannot hold a teardown open.
- Handle identity is per connection. The shared service never reuses a settled channel, and this provider never replays a process, pull, or response on a new one.
- The helper runs with the connecting user's authority. The filesystem provider fences model-supplied paths with its allowed roots; commands still reach whatever the connecting user can reach, and confinement lives host-side in the argv the `./sandbox` entry wraps rather than in a wire primitive. The helper withholds credential-shaped and `DSH_*` names from the environment it inherits, and an explicit `env` entry still reaches the command.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Endpoint connection](../endpoint/README.md) — the shared channel this executor uses.
- [Windows execution endpoint](../windows-endpoint/README.md) — the frames, the PSK channel, and the helper primitives this executor drives.
- [Endpoint filesystem](../fs-endpoint/README.md) — the `ctx.fs` provider for the same remote workspace.
- [pwsh-local](../../shell/pwsh-local/README.md) — the local executor this provider mirrors call-for-call.
- [pwsh-sandbox](../../shell/pwsh-sandbox/README.md) — the local confining executor the `./sandbox` entry mirrors.
- [AppContainer sandbox provider](../windows-endpoint/README.md) — the `ctx.sandbox` provider the `./sandbox` entry consumes.
- [shell seam](../../shell/shell/README.md) — the executor contract this provider implements.
- [tool-pwsh](../../shell/tool-pwsh/README.md) — the model-facing `pwsh` tool over this executor.
- [Windows execution endpoint decision](../../../.agents/notes/implemented/architecture/2026-12-09-windows-remote-execution-endpoint.md) — the four layers and the decisions this provider completes.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through `dsh-tool-pwsh`, which renders this executor's bounded stdout/stderr tails, background-process deltas (through the generic job runtime), spill-file paths, and infrastructure failures. The model-visible schema and result format are identical to a local run; only the machine that executes the command differs.

#### KV Cache effect

No direct invalidation; the named consumer owns any request-prefix changes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **The filesystem provider is separate** — mount [`dsh-fs-endpoint`](../fs-endpoint/README.md) with this executor when the file tools should work on the same remote machine. Without it, a composed `tool-fs` reads and writes the host while `pwsh` runs remotely.
- **The session workspace must be a Windows path** — `tool-pwsh` passes the session's workspace as `workdir` and resolves a model-supplied relative path with the host's own path rules, so a composition whose workspace is a host path rejects every command with `ENDPOINT_WORKDIR`. Point the workspace at the remote machine.
- **The helper is its own package** — this package ships the host side only; the Windows machine runs [`dsh-endpoint-helper`](../endpoint-helper/README.md), which serves the process primitives and the request families, or an embedding process starts the same helper with `listenEndpointServer` and `attachEndpointHelper`.
- **The plain entry runs commands unconfined** — commands run as the connecting Windows user; mount [`./sandbox`](#confining-remote-commands) to confine them through the AppContainer provider. There is no working-directory allowlist for commands either, so the plain entry lets a command reach everything that user can reach even when the filesystem provider's allowed roots fence file tools.
- **Confinement covers file effects only** — the AppContainer runner grants workspace and scratch access; network egress, registry writes, and reads the shell needs before the command starts stay with the profile's built-in grants, matching the provider's documented limits.
- **The environment scrub matches names, not secrets** — the helper withholds credential-shaped names and every `DSH_*` name from the environment a command inherits, as the local subprocess service does, so a secret stored under an unrelated name still reaches commands and an explicit `env` entry always survives.
- **A refused spawn rejects the foreground result** — matching the local seam, `result()` rejects while `done` resolves; the `spawn failed: …` note is the only story the read path carries.
- **A stream that never ends loses its tail** — draining after the exit is bounded by `graceMs`. A survivor holding an output pipe open (a breakaway Microsoft Store PowerShell child, for example) costs that stream's remaining tail, not the settlement.
- **Store PowerShell does not contain the tree** — the Microsoft Store (MSIX) PowerShell 7 runs its children under its own breakaway Job, so a handle kill ends `pwsh` but not what it started. Set `pwshPath` to Windows PowerShell 5.1 or an MSI/WinGet PowerShell 7 when termination must reach grandchildren; measured on the acceptance host (Store 7.7.0 left the child running, 5.1.26100 ended it).
- **No persistent shell or PTY** — every call starts a fresh `pwsh -Command`; interactive terminals need the terminal seam and a different wire primitive.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The endpoint helper's `spawn` request overlays its environment entries on the helper's own environment rather than replacing it, so the host sends only the overrides it owns; a complete replacement would drop `PATH`, `SystemRoot`, and every other fact `pwsh` needs to start.

</details>
