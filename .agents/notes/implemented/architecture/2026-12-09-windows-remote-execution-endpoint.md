# Agent Note: Windows remote execution endpoint

Status: implemented

English | [中文](2026-12-09-windows-remote-execution-endpoint.zh.md)

## Problem

The [POSIX SSH providers](2026-09-11-posix-ssh-runtime.md) connect the Harness to a remote POSIX helper, but their deployment requires both endpoints to be Linux or macOS and their packaging adds no Windows support. An agent whose files and processes live on a Windows machine cannot reach them without moving the whole Harness there. The seams those providers realize — `ctx.fs`, `ctx.subprocess`, and `ctx.shell` — are transport-agnostic and already move Bash, PTY, and LSP together; only the transport is POSIX-bound.

## Decision

A Windows execution endpoint provides the same seams from a sibling provider family. A long-lived Node helper runs on the Windows machine and speaks one transport-agnostic execution-primitive protocol over a single TLS socket; the Harness keeps model transport, Session storage, and the model-facing tools. This extends the POSIX realization rather than superseding it: it reuses the seam but not the OpenSSH transport.

### Where this sits in the harness

The seams already separate execution from the agent: `ctx.fs`, `ctx.subprocess`, and `ctx.shell` are transport-agnostic service contracts, and [`dsh-ssh`](../../../../packages/ssh/ssh/README.md) realizes them over OpenSSH so the host runs the model, the Session log, and the model-facing tools while a POSIX helper supplies files and processes. Filesystem and subprocess providers share one execution world, so pointing them at a remote sandbox moves Bash, PTY, and LSP with them without a provider fork. Only the transport is POSIX-bound, which is where this endpoint enters.

Four layers make the boundary explicit. The model-facing tools (`bash`, `pwsh`, `grep`, the file tools) have schemas fixed by the tool layer and independent of the machine; the seams are the transport-agnostic contracts; the execution-primitive protocol is what actually crosses the wire; and the transport is the TLS channel. This endpoint replaces the transport and the primitive protocol, and leaves the seam contracts and tool schemas alone. The one exception is that the `pwsh` tool resolves a relative `workdir` with the Session directory's dialect, which the Windows semantics section explains.

That framing corrected an earlier two-part plan — "communication" plus "unified tool call" — in four ways. Tool calls stay off the wire: a tool call is an in-process contract between the loop and a tool implementation, its schema must stay stable and identical for local and remote runs, and serializing it would freeze the model schema into the wire protocol. Operating-system differences are erased by selecting an executor (`bash -c` on POSIX, `pwsh -Command` on Windows), not by emulating one shell on the other. A unified `grep`/ripgrep surface is one tool's implementation detail, not a protocol layer. The remaining gap was the transport, which is what this decision fills.

Mounting a session surface and binding an endpoint are independent operations, so a session on a Windows endpoint keeps its local tools: the executors that run on the harness host — `Bash`, `subprocess-local`, `shell-local`, `terminal`, `process`, `git`, `worktree` — stay mounted beside the endpoint tools. This is a stated decision, not an accident of composition: the user's Mac and the endpoint are the same person's machines in one trust domain, the endpoint is a convenience path rather than a security boundary, and the local tools are what let a remote session still read its own repo. The consequence is that an endpoint session can also write on the host — the same reach a host-rooted session already has — and any real boundary must come from the confinement design, not from dropping tools.

### Scope decisions

**Transport: a long-lived Node helper over TLS-over-TCP, not Windows OpenSSH.** OpenSSH would carry authentication for free, but the POSIX helper's Unix-socket forwarding plus per-stream TLS has no Windows equivalent, and a plain TLS listener is simpler to provision. The host platform is irrelevant to the helper.

**Executor: pwsh.** The host composes `pwsh -NoLogo -NoProfile -NonInteractive -Command "<cmd>"` — the analogue of `bash-local` composing `bash -c` — and sends the finished command line. The helper splits that line with the rules `CommandLineToArgvW` applies before starting the executable: Node's Windows spawn appends the executable token unquoted, so a program path containing spaces cannot be passed through verbatim. Quoting stays host-owned because the same argument vector reaches the child. `cmd` is deferred.

**Confinement deferred — an active risk, not a neutral observation.** No `confine` primitive exists on the wire, and the endpoint's `pwsh` executor passes a request's sandbox policy through without applying it. The remote executor runs as the connecting user's full token, so every remote write and every remote process is confined only by what that Windows account can reach. The measured requirements for the AppContainer provider that closes this gap are in the Remote command confinement section below.

**Authentication: PSK over `node:tls` `pskCallback`.** The helper generates a 256-bit secret on first run and writes it to a private, ACL-tightened file; the user carries it in a host config field, mirroring the POSIX helper's deployment-owned `helperHash`. A mismatch fails the TLS handshake with no unauthenticated fallback. This reuses the [SSH stream-security options](../../../../packages/ssh/ssh/src/stream-security.ts) already proven in-repo.

### Remote command confinement

The helper owns AppContainer profile lifecycle: `appcontainer-profile.ensure` creates or adopts the profile named from the session key, `appcontainer-profile.release` deletes it, the helper sweeps every `dsh-ac-` profile at startup, and a channel close releases the profiles it prepared. The provider that confines a remote shell command is unbuilt, and the endpoint still runs every command as the connecting user's full token.

The measured launch path is the supported process-attribute path. `CreateProcessW` takes `EXTENDED_STARTUPINFO_PRESENT` and an attribute list carrying `PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES` (`0x00020009`) whose value is a pointer to one `SECURITY_CAPABILITIES` for the profile SID; `user32!CreateProcessForAppContainer` is private and stays unused. On x64 `SECURITY_CAPABILITIES` is 24 bytes, the attribute value is an 8-byte pointer to it, and `STARTUPINFOEXW` is 112 bytes with `lpAttributeList` at offset 104. `STARTUPINFO` stops at `hStdError`; appending a pointer to it shifts `cb` and the attribute pointer and the launch succeeds unconfined. Passing a `SECURITY_CAPABILITIES` under `PROC_THREAD_ATTRIBUTE_JOB_LIST` (`0x0002000D`) fails with `ERROR_INVALID_HANDLE`.

The measured policy mapping is: `workspace-write` grants Modify plus execute on the workspace root, `read-only` grants read plus execute there, and every path without a grant is denied. The workspace is local NTFS because `setup-nfs.ps1` exports `C:\projects` to the Mac and no Windows process traverses a redirector. A confined child has no ambient read: the runner pre-grants the files a shell reads before the command runs (startup reads `C:\Windows\System32\drivers\etc\hosts`) and reads every ACE back after applying it, because a missing grant surfaces as an opaque launch failure rather than a denial. An output-capture handle handed to the confined child uses `FILE_SHARE_READ | FILE_SHARE_WRITE`, since the child cannot delete the parent's file. Confined PowerShell writes one startup line, `Attempting to perform the InitializeDefaultDrives operation on the 'FileSystem' provider failed.`, to stdout; the provider strips or annotates it.

The measured child environment starts from `CreateEnvironmentBlock(token, NULL, FALSE)` on the launching user's primary token and applies overrides as a sorted UTF-16 block with `CREATE_UNICODE_ENVIRONMENT`. `LOCALAPPDATA` must be present or `CreateProcessW` fails with `ERROR_ENVVAR_NOT_FOUND`; Windows redirects the child's `LOCALAPPDATA` to `<LOCALAPPDATA>\Packages\<profile>\AC` and `TEMP` to that directory's `Temp`, which the provider creates before launch. The provider publishes its own scratch variable instead of trusting `TEMP`, and points `LOCALAPPDATA` at a directory whose profile grant includes Modify.

The command's binaries and repository chain must be container-readable. A portable Git tree with `<root>\bin\git.exe` and a `<root>\.portable` marker self-locates through `libexec` and `share`; an install elsewhere needs explicit `GIT_EXEC_PATH` and `GIT_TEMPLATE_DIR` and still warns about `gitattributes`. Upward `.git` discovery stats every ancestor and fails hard when one is denied: a repository under `C:\projects` works because `C:\` and `C:\projects` grant ALL APPLICATION PACKAGES read, while `C:\Users\<name>` and `C:\ProgramData` lack that ACE and their DACLs are not writable from the deployment account. `GIT_CEILING_DIRECTORIES` is unusable on Windows because its `:` separator splits a drive letter. Confined `node <file>` needs `--preserve-symlinks-main`; a plain `node <file>` fails with `EPERM` on `lstat 'C:\'`, while `node -e` and `node --preserve-symlinks-main <file>` both run.

Confinement covers file effects only. Network egress and registry writes stay outside the mode vocabulary; AppContainer can add them later through capability SIDs (`internetClientServer` for outbound, the loopback capability for loopback) and registry grants. The transport, wire protocol, filesystem provider, and subprocess provider do not change: a confined command is still a locally spawned process from the helper's point of view, and the provider sits at the `confine` seam.

### Wire protocol

One TLS connection carries length-prefixed typed frames:

```text
[type:1B][len:4B BE][body: len bytes]
```

| type | body |
|---|---|
| `0 request` / `1 response` | JSON control frames, at most 16 MiB; filesystem primitive payloads travel here too |
| `2 stream` | binary `[handle:4B][stream:1B][flags:1B][payload]`; stream `1` = stdout, `2` = stderr, flags bit0 = eof, payload at most 1 MiB |
| `3 exit` | JSON `{ handle, code?, signal?, timedOut?, aborted? }` |

Three process primitives plus one event:

- `spawn` `{ commandLine, cwd?, env?, stdin?: base64|null }` → `{ handle }` or error. `stdin` is written once and closed, and an absent value leaves the descriptor absent rather than an empty pipe, matching the seam's [no interactive-input vocabulary](../../../../packages/shell/shell/README.md#known-limitations-and-deferred-work); there is no separate `write-stdin` primitive. The process joins a kill-on-close job object, so transport loss or `kill` terminates the whole tree. An `env` entry with a `null` value removes the inherited name — case-insensitively on Windows — so the seam's environment-tombstone contract holds on the wire instead of being dropped by JSON serialization. The child environment starts from the helper's own after withholding credential-shaped and `DSH_*` names, the same scrub every local spawn applies; an explicit entry merges after that scrub, so a caller forwards a credential only on purpose.
- `read-stream` `{ handle, stream: 1|2, maxBytes }` → stream frames ending in eof. Pull model: the helper pumps each OS pipe into a bounded per-stream buffer — one reader per stream, so neither can deadlock the other — and `read-stream` pulls from the buffer, freeing capacity.
- `kill` `{ handle }` → ack; the helper then emits `exit`.

A `ctx.endpoint` service owns the one authenticated channel. The PowerShell executor, the filesystem provider, and the subprocess provider share it instead of opening their own, and a channel that ends is replaced for later work.

Extensions carry the remaining request families on the same channel, dispatched through the helper's extension point. `fs.resolve`, `fs.lstat`, `fs.stat`, `fs.list`, `fs.readText`, `fs.readBytes`, `fs.readRange`, `fs.streamOpen`/`fs.streamNext`/`fs.streamClose`, `fs.write`, `fs.writeBytes`, `fs.edit`, `fs.patch`, `fs.delete`, `fs.move`, and `fs.mkdir` are one; text and byte payloads travel as base64, and whole-text reads are pulled one chunk at a time. The helper runs the repository's local filesystem provider, so publication, version guards, and text rules match a local run; `fs.mkdir` is the exception, creating one directory per request with `node:fs/promises.mkdir` at the target the browse provider already authorized, non-recursively and with `FS_ALREADY_EXISTS` for an existing target. A deployment names allowed roots; for the `ctx.fs` operations, `dsh-fs-endpoint` resolves a canonical target on the machine that owns the file and denies a target outside every root with `FS_SANDBOX_DENIED` before and during each operation. The browse provider enforces the same roots for `fs.mkdir` before it is sent and reports an outside target as `directory-create-failed`.

The second family serves the process seam's remaining facts: `subprocess.resolve-executable` looks a bare name up through the helper's `PATH` and `PATHEXT` and verifies an absolute path is an executable file, and `subprocess.environment` reports that execution world's platform and default shell. [`dsh-subprocess-endpoint`](../../../../packages/experimental/subprocess-endpoint/README.md) provides `ctx.subprocess` for batch processes over them, so a consumer that spawns through the seam runs beside the files it reads. [`dsh-tool-fs-search`](../../../../packages/fs/tool-fs-search/README.md) reaches the ripgrep installed beside the helper through its `ripgrepPath` configuration: the helper adds that package to the spawned `PATH`, so `rg` resolves there and an absolute path still overrides it.

Invariants: transport loss means process death (kill-on-close job, no reconnect, no replay); `exit` is a result, never a response error; the deadline is armed host-side; one context has one shared channel; allowed roots are enforced by the provider, not the helper.

### Handle lifecycle

`execute(spec)` resolves the command line and validates cwd as preparation — failure rejects before publication — publishes the handle, then sends `spawn` asynchronously. A `spawn` error settles the handle `killed` with a "spawn failed" note on stderr rather than rejecting; a deadline that fires before the spawn round-trip returns settles `timedOut`.

`result()` drains both streams through `read-stream` to eof, spilling past budget; `exit` classifies the outcome as code / timedOut / aborted. `readOutput()` is one `read-stream` pull — a consuming, non-repeating cursor. `kill()` sends `kill`. `done` settles on `exit` and never rejects; provider rejection or connection loss settles `killed` with a stage-neutral stderr note.

The subprocess provider has the mirrored shape the seam defines: `spawn` publishes a handle, collected streams drain into bounded collectors, a piped stream is pulled by its consumer, and a connection that ends before the exit rejects `done` with the provider's closed-channel failure because the range is no longer observable.

### Windows semantics the endpoint normalizes

Two facts surfaced while implementing it. A Microsoft Store (MSIX) PowerShell 7 runs under the app model's own breakaway Job, so its children leave the endpoint's kill-on-close Job and a handle kill ends only `pwsh` itself, while an MSI/WinGet install or Windows PowerShell 5.1 contains the whole tree. Node's Windows spawn cannot reproduce a command line whose executable path contains spaces, so the helper rounds the host's quoting through the platform tokenizer.

The Session's working directory is the remote workspace path, so a host accepts an absolute path in either spelling wherever a Session directory is validated or compared: the session header, the working-directory service, the persistence readers, and the sandbox policy. Consumers that join host paths onto that directory select path arithmetic from its spelling: the agent-instruction loader's `.git` walk and project-skill discovery use Windows rules on any host and read through the composition's `ctx.fs`. `permission-presets` likewise refuses a shell provider without a `sandboxMode`, so a deployment omitting confinement omits that row.

The `pwsh` model tool resolves a relative `workdir` with the path dialect of the Session's directory rather than the host's: a Windows session directory (a remote workspace) resolves with Windows rules on any host, and an absolute path under either dialect passes through untouched. Without that, a POSIX host turned `C:\work` into a relative join and a Windows session's `sub` into a host-separator path.

## Alternatives considered

**Windows OpenSSH as the transport.** Windows ships an OpenSSH server, but the POSIX helper's socket forwarding and per-stream TLS-PSK do not port to it, so it would still need a new application protocol over a single channel. A TLS listener keeps one transport-agnostic protocol instead of two OpenSSH-specific ones.

**mTLS with client and server certificates.** It separates server from client identity, supports expiry and per-host audit, and has forward secrecy, but its provisioning — generating certificates, a shared CA, distribution, and renewal — outweighs a deployment with one host and one helper. PSK is the same `pskCallback` mechanism the SSH streams already use; a second host, per-host audit, or rotation requirement is the trigger to upgrade.

**Push stream frames.** The helper streaming stdout/stderr as they arrive matches the seam's spill-file idea, but it needs host-side buffering and flow control. Pull gives natural backpressure and maps directly onto the consuming `readOutput()` cursor; the helper's per-stream buffers remove the deadlock risk.

**A separate `write-stdin` primitive.** The seam writes stdin once at spawn and closes it, with no channel to feed a running task. A runtime `write-stdin` op has no current consumer and belongs with a future PTY/terminal endpoint, not this one.

**Emulate a unified bash or grep surface.** Rejected: the seam already erases OS differences by selecting an executor (`bash` on POSIX, `pwsh` on Windows), not by emulating one, and `rg`-with-`grep`-fallback is a single tool's detail, not a protocol layer.

## Consequences

PSK is symmetric and static: one secret authenticates both directions, has no forward secrecy, and supports a single authorized host with manual rotation. That is the accepted trade-off for a single-host deployment; a second host, per-host audit, or rotation requirement triggers the mTLS upgrade.

Confinement is deferred, and that is the endpoint's sharpest edge: allowed roots fence model-supplied `ctx.fs` paths, but a command the remote shell runs reaches whatever the connecting Windows account can reach, and nothing about an endpoint tool result tells the reader the command ran unconfined. The Remote command confinement section records the measured launch path, policy grants, and environment constraints for the AppContainer provider; the [Windows ACL restricted-token sandbox](../feature/2026-08-08-windows-acl-restricted-token-sandbox.md) is the prior art it must reconcile with, because that shipped rung chose a write-restricted token over AppContainer for its own requirements. If profile confinement proves unusable in some other deployment, the fallback is a dedicated low-privilege account for the helper — confined by account, not by profile.

**Supervision is a per-account scheduled task.** `dsh-endpoint-helper --install-service` registers a Task Scheduler entry whose time trigger repeats every five minutes with `IgnoreNew`, running the helper as the installing account through an interactive token with the listener settings it was registered with. Repetition is the recovery mechanism: Task Scheduler's restart-on-failure policy did not retry a killed or non-zero-exit action on the acceptance host, so the task carries none. Registration stays unelevated because a logon trigger is refused to a medium-integrity caller, which is why the trigger repeats instead; the task therefore runs only inside that account's session, and the acceptance run measured no logoff or logon cycle.

The channel carries batch standard input only. A `'pipe'` stdin, a separate `control` channel, and `spawnTerminal` are refused with typed failures, so an interactive protocol fails loudly instead of blocking on a channel nobody can feed.

A connection is single-use: it settles every process it carried and the next operation opens a new one. Nothing is replayed, because a repeated `spawn` would run the command twice.

`glob` and `grep` keep working through the existing `tool-fs-search` tool definitions; only the executable they resolve changes. Migrating a deployment from `subprocess-local` to `subprocess-endpoint` needs a `ripgrepPath` naming `rg` (which the helper's installed package supplies) or an absolute executable; without one, searches fail as `SEARCH_FAILED` before spawning anything.

## Verification

[`scripts/verify-windows-endpoint.ts`](../../../../scripts/verify-windows-endpoint.ts) boots a real composition on the harness host and drives the model-facing tools, the directory-picker browse backend, and the subprocess seam against the Windows machine. On N403060 (Windows 11 Enterprise, Node 26.13.0, PowerShell 7.7.0) it passes 13/13: directory listing, read, write, creation through the browse backend, command output, exit code, allowed-root denial, a spawned `where.exe` whose output is collected, `resolveExecutable('where.exe')` answering with the remote path, the PSK mismatch failing the handshake, and the `pwsh` and filesystem definitions remaining byte-identical between the endpoint and local compositions. Evidence is under `build/live-evidence/windows-endpoint-helper/`.

The unit suites pin the parts a live run cannot reach on a POSIX host: frame encoding, session routing, command-line splitting and quoting round trips, the helper's inherited-environment scrub (credential-shaped and `DSH_*` names withheld, an explicit entry surviving, and parity with the definition `dsh-subprocess` publishes), helper child-environment merging (including removal markers), the subprocess provider's stdio dispositions, termination, cancellation, connection loss, and the helper-side executable lookup.

A 2026-12-15 probe on the acceptance host confirmed the supported attribute-list launch: a fresh per-session profile starts a child from the helper's own non-elevated process context, the child reads and writes only where its SID is granted, a write outside the grant fails with access while the same launcher's unconfined control succeeds, and a grandchild PowerShell inherits the denial. `ping` fails inside the container because no network capability SID is granted.

AppContainer profile lifecycle is pinned by `packages/experimental/windows-endpoint/tests/appcontainer-profile.spec.ts` (per-session reuse, adoption by derived SID, creation, SID derivation and binding failures, release and deletion-failure retry, orphan sweep, dispose, request validation, extension ownership) and `packages/experimental/endpoint-helper/tests/appcontainer-wiring.spec.ts` (startup sweep, extension attachment, and logged sweep and cleanup failures).

`fs.mkdir` is covered by the helper suite (creation, an existing target, a missing parent), the wire suite, the TLS round trip (creation and a repeated creation answering `FS_ALREADY_EXISTS`), and the browse provider's suite (segment validation, the canonical-root fence, `directory-exists`, an unresolvable root, an unconfirmed lost answer, and a malformed answer). A Windows-only Loader composition test drives list-then-create through the real endpoint service. The acceptance driver's `fs-mkdir` scenario creates one directory through the browse backend, confirms the remote machine reports it as a directory (`Test-Path -PathType Container`), and receives `directory-exists` when the creation repeats.

`dsh-endpoint-helper --install-service` registers on N403060 without elevation, from a deployment directory whose path contains a space: the action line quotes the helper entry and the secret path, the trigger's first start put a helper on `3082` at 18:33:43, a helper killed one second later was listening again at the next repetition (18:38:39, observed 18:38:46, new process id), and `--uninstall-service` removes the task. The same host refused a logon-trigger task to this account and never retried a failing action under a restart-on-failure policy, which is why the task uses a repetition trigger and carries no restart policy.

A whole agent loop runs against the remote machine over the same wire. A headless profile with the endpoint providers, the Windows session workspace as the working directory, and a `ripgrepPath` on that machine mounted `pwsh`, `write`, `read`, `glob`, and `grep`; the model created `notes/agent-loop.txt`, read it back, listed it with glob, found it with grep, and printed the PowerShell major version, every result carrying a Windows path and `cwd: C:\projects\_tmp_endpoint_accept`. That evidence is under `build/live-evidence/windows-endpoint-helper/` beside the driver's.

A Web Session created under `C:\projects` runs the `windows` preset: it read the workspace `AGENTS.md` and a project skill, spawned a child on the same preset that read `AGENTS.md` with its own `read` call, and converted a document to `C:\projects\_tmp_verify\report.pdf` through `document_convert`; the root request's tool catalog carried no worktree tool. A remote preset mounts the agent-instruction loader, the project-skill provider and its `tool-skill` consumer, the delegation rows, and the Office tools. The instruction loader and skill provider sit inside the isolated realm so their reads go through the endpoint; the skill provider disables its watcher and Host user roots there, and a spawned child joins the same preset revision, so its tool calls execute in that realm too. `permission-presets` stays out because it refuses a shell provider without a `sandboxMode`, and the worktree rows stay out because the service allocates its pool and runs Git on the Host. `document_convert` and `document_recalculate` write produced bytes at an `output` path through `ctx.fs`, so a remote workspace receives them; without `output` they fail with `OFFICE_UNSUPPORTED_REMOTE_WORKSPACE`.

## Deferred work

`cmd` as an executor, the AppContainer-backed `confine` implementation and its live driver scenarios, multi-host authentication (mTLS), reconnect or replay semantics, a runtime standard-input and terminal primitive (which keeps an LSP server and a persistent shell on the host), boot-time or multi-account supervision for the helper (which needs a Windows service or an administrator-registered task), Host user-global instruction and skill roots for a remote Session, and worktree creation on the remote machine (remote pool allocation and Git through the endpoint).
