---
description: "The ctx.subprocess provider for a remote Windows workspace: mounting it, running batch processes there, and understanding what the channel cannot carry."
kind: "package-reference"
---

# @deepseek-ai/dsh-subprocess-endpoint

English | [中文](README.zh.md)

## Summary

`dsh-subprocess-endpoint` is the `ctx.subprocess` provider for a Windows machine that is not the harness host. Batch processes — the filesystem search tools, a formatter, a repository operation — start on the machine that owns the files, over the shared channel owned by [`ctx.endpoint`](../endpoint/README.md), while the agent, the Session, and the model-facing tools stay on the host. Executable lookup and shell-selection facts come from that machine too.

The channel writes standard input once at spawn and has no terminal primitive, so an interactive protocol that writes to a running process is rejected rather than left to hang.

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

Mount this provider when processes belong on a Windows machine reachable from the host. It registers as `ctx.subprocess`, so every in-process consumer of the seam — including `dsh-tool-fs-search` — spawns on that machine unchanged.

### When to choose it

Choose it together with [`dsh-endpoint`](../endpoint/README.md), [`dsh-fs-endpoint`](../fs-endpoint/README.md), and a Windows helper run by the deployment. Choose `subprocess-local` when processes belong on the harness host. There is no fallback between them: a composition mounts exactly one `ctx.subprocess` provider.

### Minimal configuration

```yaml
- id: endpoint
  name: '@deepseek-ai/dsh-endpoint'
  config:
    port: 7400
    secret: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
- id: processes
  name: '@deepseek-ai/dsh-subprocess-endpoint'
```

| Field | Default | Meaning |
|---|---|---|
| `graceMs` | `3,000` | Bound on draining output the helper still buffers after a process settles; a pipe a survivor holds open costs that stream's tail, not the settlement |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-subprocess-endpoint) is the exhaustive source for every accepted field and its JSDoc.

### Attaching the helper side

The deployment attaches the subprocess facts family beside the process primitives. The package's own helper process attaches both the filesystem and subprocess families:

```text
import { createSubprocessExtension } from '@deepseek-ai/dsh-subprocess-endpoint/helper'
listenEndpointServer({
  secret,
  onConnection: channel => {
    attachEndpointHelper({ channel, extensions: [createSubprocessExtension()] })
  },
})
```

`createSubprocessExtension` imports from `@deepseek-ai/dsh-subprocess-endpoint/helper`. It answers executable lookup from that machine's `PATH` and `PATHEXT`, and reports its platform; it holds no state between requests.

### Naming ripgrep on the remote machine

`glob` and `grep` normally run the packaged ripgrep binary, whose path belongs to the harness host. A composition whose processes run elsewhere names that machine's executable with [`dsh-tool-fs-search`](../../fs/tool-fs-search/README.md)'s `ripgrepPath`, which this provider resolves in its own execution world before spawning.

## Understand the implementation

### Stdio the channel carries

Standard output and standard error are pulled: a collected stream is drained into a bounded, spill-backed collector that keeps receiving while the caller is not reading, and a piped stream is pulled only when its consumer asks for data, so a consumer that stops reading blocks the process instead of growing host memory. An inherited stream is re-emitted on the harness host's own stream, because the helper has no descriptor to pass through.

Standard input is the batch shape. `'ignore'` closes it, `{ data }` writes it once and closes it, and `'pipe'` is rejected: the wire has no runtime write primitive, so a caller that needs one gets a typed `SUBPROCESS_SPAWN_FAILED` instead of a process that blocks on a pipe nobody can feed. A separate `control` channel is rejected the same way.

### Process lifetime

Termination and settlement follow the wire. `terminate` sends `kill` and the helper terminates the Job holding the tree; the exit frame is the result, not an error. A connection that ends before the exit rejects the process's `done` with `ENDPOINT_CLOSED`, and `waitForExit` reports the unobservable range the same way: the helper's kill-on-close Job already terminated the tree, and replaying the spawn would run the command twice.

A spawn round trip that is still in flight when the process is terminated is cancelled at its next checkpoint, and a handle the helper publishes afterwards is killed so it cannot run unreported.

### Source map

- `src/index.ts` — the provider, its config validation, the executable and environment facts, and teardown.
- `src/process.ts` — one live process: stream pumps, piped readers, exit classification, and connection loss.
- `src/wire.ts` — the `subprocess.*` request family's schemas.
- `src/helper.ts` — the helper-side family: executable lookup and platform facts.

<a id="further-exploration"></a>
## Further Exploration

- [`dsh-windows-endpoint`](../windows-endpoint/README.md) — the frames, PSK channel, and process primitives this provider speaks.
- [`dsh-endpoint`](../endpoint/README.md) — the shared authenticated connection.
- [`dsh-fs-endpoint`](../fs-endpoint/README.md) — the filesystem provider for the same machine.

<a id="model-experience"></a>
## Model Experience

Indirectly, through the consumers that spawn through `ctx.subprocess`: `dsh-tool-fs-search` renders this provider's collected stdout and stderr tails and its failure text, and no model-facing schema or result format changes.

#### KV Cache effect

No direct invalidation; the named consumers own any request-prefix changes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **No interactive standard input or terminal** — the wire writes standard input once at spawn and has no `write-stdin` or terminal primitive, so an LSP server, a persistent shell, and `spawnTerminal` are unsupported; `terminalEnvironment` still reports the helper's platform because consumers read it before allocating.
- **The helper's environment is the child's base** — entries overlay it and `null` removes a name. The helper withholds credential-shaped and `DSH_*` names from what it inherits, matching `subprocess-local`; a secret stored under an unrelated name, or one a caller passes explicitly, is what a child still sees.
- **No Windows Job containment for Store PowerShell** — a Microsoft Store (MSIX) PowerShell 7 launches its children under its own breakaway Job, so a handle kill ends `pwsh` but not what it started; this matters for any command that starts one.
- **A stream that never ends loses its tail** — draining after the exit is bounded by `graceMs`, and an abandoned pull stays outstanding on the channel until it closes.
- **Executable lookup reads the helper's account** — the search uses the helper's `PATH` and `PATHEXT` (with explicit overrides), so a command reachable only from another account's environment is not found.
- **No confinement** — commands run as the connecting Windows user; allowed roots in `dsh-fs-endpoint` fence file tools, not processes.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The provider composes the command line with the same quoting the splitter in `dsh-windows-endpoint` undoes, so a host argument vector reaches the child unchanged. Quoting stays here rather than in the helper because the helper splits, and the split is only correct for a line the host joined under the same rules.

</details>
