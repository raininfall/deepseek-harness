---
description: "Wire frames, the PSK-authenticated TLS channel, and the helper execution primitives (spawn, read-stream, kill) of the Windows execution endpoint."
kind: "package-library"
---

# @deepseek-ai/dsh-windows-endpoint

English | [中文](README.zh.md)

## Summary

This package carries execution primitives between a harness host and a helper process on a Windows machine. It encodes `[type][length][body]` frames, runs the pre-shared-key TLS 1.2 channel, keeps the host-side session, and implements the helper side of `spawn`, `read-stream`, and `kill`: one kill-on-close Job Object per process, one bounded reader per output stream, pull-based output with backpressure, and an exit frame per settled process. Extension request families share the channel; the `./sandbox` entry supplies the AppContainer `ctx.sandbox` provider. Connection ownership belongs to [`dsh-endpoint`](../endpoint/README.md); [`dsh-pwsh-endpoint`](../pwsh-endpoint/README.md) and [`dsh-fs-endpoint`](../fs-endpoint/README.md) are the providers over this wire.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

### When to use it

Reach for this package when you are implementing or reviewing the Windows execution endpoint: a helper process on the Windows machine listens, a host connects, and both exchange frames. It is the transport and helper-primitive layer under the provider packages, not a layer a composition mounts; no `cordis.yml` row names it, and the filesystem, subprocess, and shell seams stay with the providers.

### Entry point

The helper listens with a 256-bit secret written as 64 hexadecimal characters, attaches the primitives to each accepted channel, and the host connects with the same secret.

```text
helper:  const server = await listenEndpointServer({
           secret,
           onConnection: channel => { attachEndpointHelper({ channel }) },
         })
host:    const channel = await connectEndpointChannel({ host, port, secret, timeoutMs })
both:    channel.onFrame(listener); await channel.send({ type: 'request', payload })
```

A malformed secret throws `EndpointTransportError` with code `INVALID_SECRET` before any socket exists; a mismatched secret, another PSK identity, or a client without a pre-shared key fails the TLS handshake, reported as code `HANDSHAKE`. Both sides read the reason a channel stopped from `channel.closed`.

### Primitives

Every request carries a host-assigned `id` that its response echoes.

| Request | Reply |
|---|---|
| `{ id, op: 'spawn', commandLine, cwd?, env?, stdin? }` | a response with the new `handle`, or `SPAWN_FAILED` |
| `{ id, op: 'read-stream', handle, stream, maxBytes }` | one `stream` frame, ending the stream when it carries `eof` |
| `{ id, op: 'kill', handle }` | an acknowledgement; the `exit` frame follows |

A settled process arrives as an `exit` frame carrying `{ handle, code?, signal? }`, never as a response error. `spawn` writes `stdin` once and closes it; there is no streaming input primitive. `read-stream` answers failures such as an unknown handle with a response frame, so a successful pull is always a stream frame. The helper withholds credential-shaped and `DSH_*` names from its own environment before the `spawn` entries overlay it — an entry replaces the inherited value of the same name and absent names stay inherited — so a host sends only the overrides it owns, and a credential reaches a command only when a caller forwards it explicitly. `EndpointHelperOptions.env` chooses the inherited base, defaulting to the helper's own `process.env`; the packaged helper passes the environment whose `PATH` holds its installed ripgrep directory, so a bare `rg` resolves in every shell it starts.

```text
host → helper: { id: 1, op: 'spawn', commandLine: 'pwsh -NoProfile -NonInteractive -Command "Write-Output hi"' }
helper → host: { id: 1, ok: true, handle: 1 }
host → helper: { id: 2, op: 'read-stream', handle: 1, stream: 1, maxBytes: 1048576 }
helper → host: stream frame { handle: 1, stream: stdout, eof: false, payload: "hi\r\n" }
helper → host: stream frame { handle: 1, stream: stdout, eof: true, payload: "" }
helper → host: exit frame { handle: 1, code: 0 }
```

**AppContainer profiles.** The `appcontainer-profile.ensure` and `appcontainer-profile.release` extension requests manage one Windows AppContainer profile per session: `{ id, op, sessionKey }` creates or adopts the profile named from the session key and answers `{ profile: { name, sid } }`, while `release` deletes it and answers `{ released }`. The helper sweeps profiles carrying the `dsh-ac-` prefix at startup and releases the profiles a channel prepared when that channel closes. Failures use `AppContainerProfileError` with a code naming the failed operation.

**AppContainer confinement.** `@deepseek-ai/dsh-windows-endpoint/sandbox` exports `AppContainerFileSystemSandbox`, a `ctx.sandbox` provider for compositions whose commands run through a Windows endpoint. Its `confine` ensures the calling session's profile with `appcontainer-profile.ensure`, then returns argv that starts the endpoint helper in its private leading `--appcontainer-runner` mode with `--profile-name`, `--profile-sid`, `--workspace`, `--mode`, `--scratch`, `--`, and the wrapped argv. Configure `runnerCommand` with the Windows argv prefix that starts the copied helper bundle (the provider appends the runner flag), and `scratchRoot` with an existing Windows directory. The runner grants the profile SID Modify on the workspace and scratch for `workspace-write`, or read-execute for `read-only`, prepares a scratch-local `LOCALAPPDATA`, and starts the child through `CreateProcessW` with `EXTENDED_STARTUPINFO_PRESENT` and `PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES`. A runner failure prints `dsh-appcontainer-run: <detail>` and exits 127; the child is never started unrestricted. System paths such as the hosts file rely on their existing ALL APPLICATION PACKAGES read ACE. Additional writable roots are ignored by Windows process confinement, and network egress and registry writes are outside the mode vocabulary. A confined shell starts in a workspace directly under the drive root and resolves relative paths there; a nested workspace needs read-and-traverse grants on its intermediate ancestors, as the limitation below states. The runner starts its child from the helper's own environment, so the packaged ripgrep directory the helper prepends to `PATH` resolves inside the container once that directory also carries a file-inheritable read-and-execute grant. A verified workspace grant is remembered in the profile's scratch directory, and a later run skips the propagating `icacls` grant while its read-back still shows the SID.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

One TLS 1.2 connection carries the whole session: four frame types, one framing rule, and no second control channel. `PSK-AES256-GCM-SHA384` is the only admitted cipher, so a peer without the key cannot negotiate a certificate path or a weaker record layer, and a shared secret is the entire identity model.

The decoder validates a frame's declared body length against its type before buffering the body: 16 MiB for request, response, and exit bodies, and one 6-byte output header plus 1 MiB of payload for stream frames. Control bodies are larger than the process primitives need so a filesystem request or answer fits one frame; providers bound each file payload below that limit. A rejected chunk spends the decoder, which fails the channel rather than resynchronizing at a guessed offset.

`send` serializes writes in call order and waits for socket backpressure, so a large stdout frame or a burst of frames cannot interleave on the wire. A listener exception fails the channel with that error; a channel settles as `closed` or `failed`, never both, and no frame is replayed on another connection.

**Spawn.** The host sends a finished command line. The helper splits it with the rules `CommandLineToArgvW` applies — runs of backslashes before a quote halve and decide whether the quote is literal, and `""` inside a quoted argument is one literal quote — then starts the executable with the resulting argument list. Splitting here rather than passing the raw line through is forced by Node's Windows spawn, which appends the executable token unquoted; a program path containing spaces would otherwise be split in two. The helper creates one unnamed Job Object with `KILL_ON_JOB_CLOSE` per process, places the started process in it, and only then publishes the handle. Standard input is written once and closed; a request without it leaves the descriptor absent.

**Output.** Each of stdout and stderr has its own reader that fills a 1 MiB buffer and stops reading the operating-system pipe when the buffer is full. A process writing to stderr therefore cannot block a host waiting on stdout, and a host that stops pulling blocks the process instead of growing helper memory. `read-stream` pulls from the buffer and frees capacity, so backpressure is the operating system pipe's, exactly as for a local child.

**Kill and settlement.** `kill` terminates the Job and acknowledges; the process then settles and its `exit` frame follows. When a process exits on its own, the helper terminates the Job so that whatever the command left running cannot keep an output pipe open, then reports the exit code. Closing the channel — or losing the helper process itself — closes every Job handle, and `KILL_ON_JOB_CLOSE` terminates each tree with no kill request and no replay.

Handles are assigned by the helper and are meaningful only on the connection that produced them. A settled handle keeps its drained buffers readable until the connection ends; there is no release primitive.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Windows execution endpoint decision](../../../.agents/notes/implemented/architecture/2026-12-09-windows-remote-execution-endpoint.md) — the four layers, the transport and executor decisions, and the acceptance evidence this package serves.
- [Endpoint connection](../endpoint/README.md) — the shared connection service the host providers use.
- [PowerShell endpoint executor](../pwsh-endpoint/README.md) — the `ctx.shell` provider that drives this wire from the host.
- [Endpoint filesystem](../fs-endpoint/README.md) — the `ctx.fs` provider that extends this wire with filesystem requests.
- [Windows execution endpoint decision](../../../.agents/notes/implemented/architecture/2026-12-09-windows-remote-execution-endpoint.md) — alternatives considered and the risks of a static pre-shared key.
- [Win32 process library](../../subprocess/win32-process/README.md) — the repository's shared Win32 bindings for the sandbox and ordinary process runner; the Job calls here are bound separately so the helper stays self-contained.
- [POSIX SSH providers](../../ssh/README.md) — the existing remote provider family whose seams this transport will serve.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **No request families in this package** — the wire carries them through extensions, and the provider packages own their own: [`dsh-fs-endpoint`](../fs-endpoint/README.md) serves `fs.*`, and [`dsh-subprocess-endpoint`](../subprocess-endpoint/README.md) serves `subprocess.*` and provides `ctx.subprocess` over these primitives.
- **Store-installed PowerShell launches its children outside the Job** — a Microsoft Store (MSIX) PowerShell 7 process runs under the app model's own breakaway Job, so its child processes leave the endpoint's Job: killing the handle ends `pwsh` but not what `pwsh` started. An MSI/WinGet PowerShell 7 or Windows PowerShell 5.1 keeps the whole tree contained. Measured on the acceptance host with Node 26.13.0: Store PowerShell 7.7.0 left a `ping` child running after both a normal parent exit and a handle kill, while Windows PowerShell 5.1.26100 ended it. The deferral matches the confinement risk recorded by the design.
- **Job assignment follows process creation** — the process starts before the helper places it in its Job, so a descendant created in that window would stay outside the Job and survive a kill. The repository's ordinary Windows runner avoids the window with a suspended create; doing the same here needs `CreateProcess` and its pipes inside the helper instead of Node's spawn. Process startup is far longer than the assignment in practice.
- **The command line is split, not passed through verbatim** — the helper applies the `CommandLineToArgvW` rules and lets Node re-quote each argument, because Node's Windows spawn cannot reproduce a command line whose executable path contains spaces. The host still owns quoting: the same argument vector reaches the child. A program that inspects its raw `GetCommandLineW` text will see the normalized form.
- **One symmetric static secret** — one secret authenticates both directions, has no forward secrecy, and rotates by editing the helper's file and the host configuration. A second host, per-host audit, or rotation requirement moves the endpoint to mTLS.
- **The confining executor entry is the opt-in** — [`dsh-pwsh-endpoint/sandbox`](../pwsh-endpoint/README.md#confining-remote-commands) mounts this provider and wraps each command's argv; the plain `dsh-pwsh-endpoint` entry still starts commands as the connecting user. `pnpm run verify:windows-endpoint --runner-command <argv>` drives the confined path against a live helper.
- **AppContainer file confinement limits** — only the workspace, the per-profile scratch directory, and the hosts-file read grant are applied. Network egress and registry writes are not confined, a read the shell needs before the command runs fails as an opaque launch failure when no ACE covers it, and the profile-SID directory grants are not revoked when the helper deletes the profile. Confined PowerShell writes its `InitializeDefaultDrives` startup diagnostic to standard error when the workspace's ancestors carry no container grant; the executor forwards that line unchanged.
- **Ancestor grants apply to nested workspaces and non-system executables** — a container has no ambient traversal. A workspace directly under the drive root starts in that directory and resolves relative paths and `cmd /c` with only the runner's workspace grant; a workspace nested below an ungranted intermediate ancestor resolves PowerShell's location to `C:\` and fails relative paths, and one folder-only read-and-traverse ACE on each such ancestor restores it (`icacls <ancestor> /grant "*S-1-15-2-1:(RX)"`, ALL APPLICATION PACKAGES, which every profile shares so no per-session grant or cleanup follows). The drive root itself needs no grant. PATH lookup follows the same rule, and the clause matters: a folder-only `(RX)` on an executable's directory lets `PATH` lookup find the file while starting it fails with `Access is denied`, because the file inherits nothing; `(OI)(RX)` puts read-and-execute on the file. Measured on the acceptance host: `(OI)(RX)` on the packaged ripgrep directory took 61 ms and a confined shell then ran `rg`, while a folder-only grant resolved `Get-Command rg` and failed the launch. A binary copied into the granted workspace does not become runnable there. Ancestor grants belong at deployment, not per session: on the same host one `icacls` grant took 49-169 ms on a shallow directory and about 200 seconds on `C:\projects` even without propagation, and `Set-Acl` of one rule cost the same. A verified workspace grant is remembered in the profile's scratch directory; the first grant on a large tree such as `C:\projects` still takes minutes.
- **No reconnect or replay** — a lost connection settles every process it carried. Recovery is the provider's province, because a replayed `spawn` would run a second process.
- **Job ABI is 64-bit Windows** — the extended limit record and handle widths cover the repository's current Windows targets; another pointer width requires reviewing the binding table.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
