# Windows remote execution plan

## What the audit found, and what this plan is for

The note at [`.agents/notes/implemented/architecture/2026-12-09-windows-remote-execution-endpoint.md`](.agents/notes/implemented/architecture/2026-12-09-windows-remote-execution-endpoint.md)
describes the remote-control plane against the code as it was when the note was written, and the code has
moved since. A claim-by-claim audit against the current tree shows the core design holds — the two-plane split,
the `127.0.0.1` listen with PSK gating, and the four packages (`endpoint-transport`, `fs-endpoint`,
`subprocess-endpoint`, `endpoint-helper`) are all as described, and every operational number quoted here was
read from the live tree. What no longer holds is the note's boundary:

- The note (lines 170-174) says the work is delivered, tests pass, and the only remaining items are
  an interactive `pwsh`, an `install.ps1`, and an MSIX packaging spike. The tree now has three more
  packages, a driver script, two overlay presets, a signed installer chain, and four agent notes dated
  after the audit's design window. Most of that backlog is done; two items are not.
- The note's `## Boundary` says "mount `dsh-remote-cli` and the local tools disappear". That is exactly
  what the shipped behavior is **not**: a session with an endpoint mounted keeps its local tools. This plan
  takes that behavior as the requirement, records the security consequence as a decision to confirm, and
  closes the one gap in the remote path that the old note predates: the remote shell runs with no sandbox at all.
- The note says "the endpoint carries no sandbox primitive". Still true, and now load-bearing in a way it
  wasn't before: the endpoint's own fs provider runs `LocalFileSystem` (`packages/experimental/fs-endpoint/src/index.ts:37`),
  whose confine path is `ConfineError('not supported')` (`packages/fs/file-system/src/local.ts:131`), and
  nothing else enforces a mode on it. `danger-full-access` is the normal DSH file mode, so every remote
  write is a host write with no gate.

Everything below is a plan. No behavior in the remote path changes until this document is agreed.

## Where the implementation actually stands

| Area | Current state | Evidence |
| --- | --- | --- |
| Endpoint process | `endpoint-helper` is a static bundle, self-contained, with a `--config` file so a long secret never crosses a shell or a command line | `packages/experimental/endpoint-helper/package.json` |
| Wire ops | 16 `fs.*` ops; `subprocess.spawn`, `kill`, `read-stream`, `wait`, `read-all`, `resolve-executable`, `environment` | `packages/experimental/fs-endpoint/src/wire.ts`, `packages/experimental/subprocess-endpoint/src/wire.ts:12-18` |
| Stream recovery | `stream_open` takes `offset`/`limit` and returns `totalLines`; `read_stream` is a `hasMore` pull loop; the client replays open streams on reconnect and returns them to the top of the queue | `packages/experimental/fs-endpoint/src/wire.ts:196-224`, `src/index.ts:591-596` |
| Termination | `kill` returns immediately; the Job Object is closed only after `wait` or `read-all` | `packages/subprocess/win32-process/src/process.ts:511-519` |
| Search | ripgrep runs on the Windows machine by absolute path, or on the Mac if the session is WSL; `rg` needs `--pcre2` | `packages/experimental/tool-fs-search/src/glob.ts:52-57`, `src/grep.ts:50-55` |
| Profiles and presets | `windows-remote.yml` mounts 5 experimental + 13 official plugins; `windows-remote-core.yml` omits the 5; two presets exist | `packages/bundle/full/cordis.yml:68-82`, `packages/preset/src/presets.ts` |
| Installer | 3-stage chain: `install.ps1` generates `install-config.json` from the Mac driver; `deploy.ps1` does self-verification and writes `install-state.json`; `setup-windows-endpoint.ps1` carries a staged secret, registers a Scheduled Task, opens a loopback firewall rule, and keeps a staged copy of the bundle at `endpoint-helper.bundle.json` | `scripts/windows/` |
| Driver | `scripts/verify-windows-endpoint.ts` runs 14 named scenarios against the live endpoint, `--json` output, exit codes 0/1/2 | `scripts/verify-windows-endpoint.ts` |
| SSH and NFS | `ssh` tool with 3 backends (bundled OpenSSH, Windows OpenSSH, Git Bash), `pool` mode default, `known_hosts` seeded by `sync-ssh-known-hosts.ps1`; NFS share creation via `setup-nfs.ps1`, mounted `soft`/`intr` | `packages/experimental/ssh/src/pwsh.ts`, `scripts/windows/setup-nfs.ps1` |
| Remote desktop | `d2` is a self-contained single-file client that runs **on the Mac** and drives the RDP server **on the Windows box** — the reverse of the original note's premise. `rdp-check.ps1` runs on Windows. `d2-rs` is the Rust rewrite of `d2`, built on `ironrdp` | `/Users/rain/d2/README.md`, `scripts/windows/rdp-check.ps1`, `/Users/rain/d2/d2-rs/` |

Also present in the tree, not in the old note, and not part of this plan's scope except as consumers:
`windows-endpoint` (the model-facing `pwsh` tool), `remote-workspace` (GUI panels), `dsh-remote-cli`,
`desktop-self-test`, `desktop-control`, `browser-spa`, `computer-use`, and the `dsh-rdp-*` plugins under
`packages/rdp/`.

## The hole this plan closes: remote command confinement

`dsh-shell`'s confine point is one line, and it is the natural seam:
`packages/shell/src/index.ts:867` does `await sandbox.confine(argv, policy, signal)` before every command.
On macOS the provider wraps the argv in `sandbox-exec`. The endpoint has no equivalent, so a remote
`pwsh` call is an unconstrained `pwsh -Command` on the Windows host: `Remove-Item C:\\...` runs as far as
the Windows account allows, and no session policy narrows that.

Windows does have a mechanism that fits this seam, and it is already used for a related purpose in this repo.
AppContainer is a Windows security container with its own SID, a capability-SID ACL model, and a restricted-token
process launch; a process inside it sees the filesystem only where its SID has been granted access. The repo
already creates and deletes these profiles with PowerShell:
`scripts/windows/setup-nfs.ps1:39` runs `New-AppContainerProfile` and `:119` runs
`Remove-AppContainerProfile`. So the primitive is proven on this machine; what's missing is the launch path.

Confining a remote command means three separate problems, and they should be built in this order:

1. **Launch a process into a profile.** No public Win32 function does this. The documented path is
   `CreateProcess` with `PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES` (`0x00020009`; a process-attribute-list entry
   holding a pointer to one `SECURITY_CAPABILITIES`, whose `Capabilities` field is an array of capability SIDs), or
   the private `user32!CreateProcessForAppContainer`, which is not a
   supported API and must not be used. The supported attribute-list route needs
   `InitializeProcThreadAttributeList` / `UpdateProcThreadAttribute` / `DeleteProcThreadAttributeList` via FFI,
   with `EXTENDED_STARTUPINFO_PRESENT` on `CreateProcessW`. This is an extension of
   `packages/subprocess/win32-process/src/koffi.ts`, whose existing helpers cover handles, jobs and pipes only.
2. **Map a DSH sandbox policy onto it.** A policy has a writable list and a read-only list. Under a deny-by-default
   ACL the writable list is what must be granted; the read-only list must stay reachable, which needs explicit
   grants because a container has no ambient read — see the Stage 0 result. `workspace-write` becomes: grant the
   profile's SID write + execute on the workspace path; deny everything else. `read-only` becomes: grant read +
   execute on the workspace, deny write everywhere.
3. **Prove teardown.** A profile is machine-global state. If a session crashes, the profile must not linger and
   block a later delete or hold stale grants. The endpoint already has a close-all discipline (every process is
   in a Job Object, killed on channel close); profile cleanup has to join it, and the driver has to be able to
   demonstrate it.

### Build it behind a probe

Step 1 has three plausible failure modes — the attribute list rejects the block array under the current process's
own restrictions, the shell's own child processes are confined to something different than the shell, or PowerShell
itself refuses to start in a container — and none of them is visible until a process actually launches. So:

- **Stage 0 (before writing any provider):** a throwaway FFI probe that runs `ping.exe` from Node inside a fresh
  AppContainer profile, then asserts (a) the process started, (b) an absolute read of `C:\\Windows\\System32\\drivers\\etc\\hosts`
  succeeds with the profile's SID granted read, (c) a write outside the granted path fails with access denied,
  and (d) a child PowerShell inherits the same token. Do this first and write nothing else until all four hold.
- If stage 0 fails, **do not fall back to a path-prefix check.** That was evaluated and rejected: it is
  trivially bypassed (`Set-Content`, `[IO.File]::WriteAllText`, `cmd /c`, reparse-point escape, or a write
  through an unquoted variable), and a check that looks like enforcement is worse than no check because the
  session believes it. The fallback is instead to keep remote commands unconfined and mark them as such in
  every report (see the presentation section), which is the honest current state.
- **Stage 1:** `AppContainerFileSystemSandbox` implementing the `SandboxProvider` service contract, mounted only
  when the session is bound to an endpoint. The interface to match is `packages/fs/sandbox/src/index.ts:47-103`:
  `confine` / `supports` / `wrap` / `run` / `capabilities`. Reuse the existing `ConfineError` codes; do not invent new ones.
- **Stage 2:** the profile lifecycle bound to the endpoint session, with `Remove-AppContainerProfile` on close and a
  startup sweep of orphaned profiles from previous runs (by name prefix).
- **Stage 3:** wire it into `dsh-shell`'s confinement decision so a confined remote command takes the same code path
  as a local one, and the tool reports the outcome as one of two things, never ambiguously: `confined: true` with
  the profile name, or `confined: false` with the reason.

## Stage 0 result: the supported launch path works here (measured 2026-12-15)

All four assertions hold, from the deployment's own process context. Confinement moves to Stage 1; the
low-privilege-account fallback stays documented and unused. An earlier record in the source session that Stage 0
failed was wrong, and both causes were probe bugs — see "The two layout bugs", because Stage 1 carries the same FFI
code and can repeat them.

Probes live on the Windows box at `C:\projects\ac_probe`, reachable from the Mac at `/Users/rain/win/ac_probe`:
throwaway C# compiled with `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`, plus Node v26.13.0 with
`koffi` 2.15.1. The tested account is `asia\79019` reached over `ssh -p 2225` — a non-elevated Session 1 token, the
context the endpoint helper is registered in — so a pass is a pass in the deployment context, not only interactively.

The decisive probe is `p53.cs`: a fresh per-session profile from `CreateAppContainerProfile`, `FileSystemRights.Modify`
granted on a workspace subdirectory, then each assertion through `CreateProcessW` with
`EXTENDED_STARTUPINFO_PRESENT`, stdout redirected to a handle the child inherits.

| Assertion | Result | Measurement |
| --- | --- | --- |
| (a) starts in a fresh profile | PASS | `CreateProcessW` returned true and `cmd.exe /c echo` produced `confined-child-alive` |
| (b) granted read | PASS | confined `cmd /c type` and confined `powershell Get-Content` both returned the granted file's content |
| (b2) granted write | PASS | confined `cmd /c echo FROM-AC > file` created the file inside the granted workspace subdirectory and inside the granted scratch directory, verified by `File.Exists` in the launcher |
| (c) write outside the grant denied | PASS | `cmd` returned `Access is denied.` for `C:\ProgramData\...` and `C:\Users\79019\...`, confined `Out-File` the same, and neither file existed afterwards; an unconfined control write to `C:\ProgramData` from the same launcher succeeded, so the denial is the container, not the account |
| (d) token inherited by a child | PASS | `cmd` spawning `powershell` stayed confined: the grandchild wrote inside the grant and was denied outside it |

Network egress is cut as a side effect, which the plan does not require but should record: confined
`ping -n 1 127.0.0.1` failed with `Unable to contact IP driver. General failure.` Loopback needs the loopback
capability SID and outbound needs `internetClientServer` (`S-1-15-3-1`); neither was granted, both are additive, so
the "network not in scope" decision can be revisited independently of the filesystem work.

### The two layout bugs

Every earlier failure traced to two mistakes in the probe's own declarations:

- `STARTUPINFO` must stop at `hStdError`. Appending `lpAttributeList` to it makes `Marshal.SizeOf` report 112
  instead of 104, so `cb` and the attribute-list pointer land at the wrong offsets and Windows never finds the
  attribute: the launch **succeeds unconfined**. The `p48` probe's "V2 succeeded" reading was this false positive.
- `PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES` is `0x00020009`. `0x0002000D` is `PROC_THREAD_ATTRIBUTE_JOB_LIST`.
  Passing a `SECURITY_CAPABILITIES` under the job-attribute id is what produced `ERROR_INVALID_HANDLE` (6).

The verified sizes, which the koffi port in `packages/subprocess/win32-process/src/koffi.ts` must use:
`sizeof(SECURITY_CAPABILITIES)` = 24 on x64 (`IntPtr` + `IntPtr` + two `uint`); the attribute value is a **pointer
to** that struct, 8 bytes, not the struct inline; `cb` = `sizeof(STARTUPINFOEXW)` = 112 with `lpAttributeList` at
offset 104. Declare the attribute value as `SECURITY_CAPABILITIES*` and the `CreateProcessW` startup-info argument
as `STARTUPINFOEX*`.

### The NFS premise was wrong, and that deletes a stage of work

The endpoint's workspace on the Windows box is local NTFS, not a network mount: `C:\projects` is an ordinary
directory and `fsutil reparsepoint query C:\projects` reports "The file or directory is not a reparse point".
`scripts/windows/setup-nfs.ps1` publishes `C:\projects` **to the Mac**, so the Mac is the NFS client and no
Windows-side process traverses a redirector. Confinement grants on the workspace are plain local NTFS ACLs, and
there is no mount or impersonation-level interaction left to measure: item 5 reduces to re-running the `p53`
assertions through the real provider.

### Two constraints Stage 1 must honor

- **A confined child needs read grants for files it reads before your command runs.** The AppContainer token has no
  ambient read, and `cmd.exe` reads `C:\Windows\System32\drivers\etc\hosts` during startup. On the measured host that
  file already grants ALL APPLICATION PACKAGES read, and the deployment account cannot edit its system ACL; a path
  without a container-readable ACE still fails as a Windows error the provider cannot explain. Audit implicit reads
  (the `%LOCALAPPDATA%` case is now measured — see the next section — and font-cache paths remain plausible) and read
  back every ACE the runner applies to confirm the grant landed before launching.
- **Grant write with execute, and share the capture handle.** Write needs `FileSystemRights.Write |
  FileSystemRights.ExecuteFile`, because execute on the directory ACE is what lets the container traverse into the
  grant. An output-capture handle handed to a confined child needs `FILE_SHARE_READ | FILE_SHARE_WRITE`; creating it
  with disposition `CREATE_ALWAYS` fails in the child, which cannot delete the parent's file. Confined PowerShell
  also emits one harmless startup line on stdout — `Attempting to perform the InitializeDefaultDrives operation on
  the 'FileSystem' provider failed.` — which the provider must strip or annotate, or the model reads it as a failure.

### Confined environment block and staged tools (measured 2026-12-15, probes p70-p79)

Beyond file ACLs, two surfaces decide whether a confined command works at all: the environment block and where the binaries live.

- **The environment block is a `CreateEnvironmentBlock` copy with overrides, and `LOCALAPPDATA` may not be absent.** Build it from `CreateEnvironmentBlock(token, NULL, FALSE)` on the launching user's primary token — the profile directory must already exist — then apply overrides as a sorted UTF-16 `KEY=VALUE\0…\0\0` block passed with `CREATE_UNICODE_ENVIRONMENT`. Dropping `LOCALAPPDATA` from an otherwise working block makes `CreateProcessW` fail with `ERROR_ENVVAR_NOT_FOUND` (203): shell32 initializes the container profile from it (probes p70/p79, each with a positive control row in the same block). The earlier `CREATE_UNICODE_ENVIRONMENT`-flag hypothesis for launch failures was falsified (p58/p64); the mandatory variable was the real rule.
- **Windows redirects `LOCALAPPDATA` and `TEMP` inside the container.** Whatever `LOCALAPPDATA` you set, the child sees `LOCALAPPDATA = <that value>\Packages\<profile-name>\AC` and `TEMP = that\AC\Temp`; a `TEMP` you set to a granted scratch directory does not survive the redirect (p79). So point `LOCALAPPDATA` at a granted-MODIFY directory — the derived per-container scratch then creates and writes fine (`mkdir -p` first; Windows does not pre-create it, and writes into `AC\Temp` succeed after one retry) — and give the provider its own explicit scratch variable (e.g. `DSH_SCRATCH`) rather than trusting `TEMP`.
- **Stage Git as a portable tree and it self-locates.** Copy the Git install to `root\bin\` (git.exe + DLLs), `root\libexec\git-core\`, `root\share\`, and drop a `.portable` marker file at `root\`. Confined `root\bin\git.exe` then finds its own exec path and templates with no environment help: `init`, `add`, `commit`, `log`, `status`, `diff`, `blame`, `fsck` all exit 0 with zero warnings on a workspace-rooted repo (p77). The alternative — binaries anywhere, explicit `GIT_EXEC_PATH` + `GIT_TEMPLATE_DIR` — also gives a full clean workflow (p75) but leaves one harmless `unable to access 'D:/git-sdk-64/.../gitattributes'` warning per status-like command from the static-install fallback.
- **The repo's ancestor chain must be container-readable, because a denied ancestor stat is a hard failure.** Upward `.git` discovery stats every ancestor until it finds `.git`; a stat denial surfaces as `fatal: failed to stat '<ancestor>': Permission denied` (exit 128), not a silent stop. `C:\` and `C:\projects` carry the built-in "ALL APPLICATION PACKAGES" read ACE, so a workspace-rooted chain passes without granting anything extra, and once `.git` is found discovery stops before reaching them. `C:\ProgramData` and `C:\Users\<name>` lack that ACE and their DACLs are not writable from the deployment account (`icacls` on them: Access denied), so a *repo* placed on those chains fails even after its own directory is granted. Confinement therefore supports repos under `C:\projects` (or any chain whose ancestors already grant the container), and placing a repo on `C:\ProgramData` is out.
- **Do not rely on `GIT_CEILING_DIRECTORIES` on Windows.** Its list separator is `:`, which chops drive-letter values (`C:\x` parses as `C` + `\x`), and it is unnecessary anyway: the ancestor stat fails loud on its own (p76).
- **Confined `node` needs `--preserve-symlinks-main` to load a script file.** Plain `node <file>` inside the container resolves the main's realpath and dies `EPERM: operation not permitted, lstat 'C:\'`; `node -e <code>` and `node --preserve-symlinks-main <file>` both work (p71). World-readable files (`C:\Windows\win.ini`) stay readable inside the container — expected for RX ACEs, accepted.
- **Probe hygiene for Stage 1's test suite:** each probe creates a fresh AC profile and the grants are per-SID — create every directory *before* `icacls` on it, and grant the whole directory set (binaries RX, home/scratch/output M, workspace repo M) to the *current* SID, or every row exits `3221225781` (DLL-not-found from unreadable staging) or gle 203.

### What is not in scope here

- **No attempt to confine network egress or registry writes.** AppContainer's capability model covers those with
  `internetClientServer` and registry grants, and the design should stay open to adding them. This plan's scope is
  filesystem confinement for shell commands, because that is where the model's accidents are.
- **No change to the Mac-side sandbox.** `darwin-appcontainer-sandbox` stays the reference for how a provider is
  structured and is explicitly **not** a Windows implementation. The macOS sandbox is a different mechanism with
  different rules; it is a prior-art pointer only.
- **No change to the transport, the wire, or the existing fs/subprocess providers.** Confinement lives at the
  `confine` seam. The wire stays unchanged because a confined process is still a locally-spawned process from the
  helper's point of view.
- **No remote-control of the Mac, and no inbound remote desktop.** The note's `d2-rs` direction (a Rust Tauri client
  on Windows being remotely controlled) is superseded: `d2` runs on the Mac against a Windows RDP server. If inbound
  control of the Windows box is ever wanted, it is a separate plan.

## The one security decision to confirm

A session bound to a Windows endpoint still mounts the local `Bash` tool, the local file tools, local Git and local
`dsh-shell`, because mounting a session surface and binding an endpoint are independent operations. So an agent with
an endpoint session can write to the Mac, not just to the Windows box. The code comment at
`packages/experimental/windows-endpoint/src/pwsh.ts:13-14` records that the author noticed this and chose not to
fix it.

Given the plan now closes the Windows side of that hole, leaving the Mac side open makes the fix asymmetric. Two
coherent positions:

- **Accept it.** The user runs the Mac and the endpoint in the same trust domain — they are the same person's
  machines, and the endpoint is an convenience path, not a boundary. The local tools are what lets a remote session
  still read its own repo. Keep it; document it.
- **Close it.** A session bound to a remote endpoint runs `danger-full-access` only remotely, and the local file
  tools should drop to the session's ordinary file policy while an endpoint is bound.

The note says nothing; the code says nothing; this is a product choice. I would accept it, because closing it breaks
the workflow of driving a remote machine from a session rooted in the local repo — but it should be a stated decision
in the note rather than an accident of composition. The audit could not tell whether the current behavior is intended,
which is the thing to fix regardless of which way it goes.

## What the note still gets wrong

These are wording and mechanism corrections, not behavior changes, and they should be applied to the design note when
it is rewritten:

- **"mTLS with the pinned key"** — the transport does pin a certificate key, but there is no mutual TLS: there is no
  `requestCert`, no client certificate, and no TLS-level identity anywhere in the code. Authentication is the
  PSK secret at the application handshake, and TLS gives the channel confidentiality, not identity. The wording makes
  the design sound stronger than it is.
- **ripgrep on `PATH`** — `endpoint-helper/src/index.ts` prepends the helper package's ripgrep directory to `PATH`
  at startup for every spawned process, so a remote bare `rg` resolves to the packaged binary. The note only documents
  the explicit-`ripgrepPath` form. Both work; the note is incomplete, not wrong.
- **"the same composition"** — the remote `pwsh` tool is not a reuse of the local composition; it is a thin tool over the
  subprocess seam, and the fs tools are the plain local provider classes pointed at the endpoint fs service.
  Structurally it is composition, but the sentence suggests the local and remote shells have the same internals, which
  they do not (see: no confine, no activity tracking on the remote side).
- **"no sandbox primitive on the endpoint"** — this is accurate, but it is stated as an observation. It should be stated
  as the active risk that it is, with the confinement plan above attached.

## Plan, costs, and the order to do it in

The first six items are independent and can be dispatched together. Items 7 onward are sequential; each gate is a real
stop, and an earlier item's failure changes the shape of the later ones.

| # | Work | Est. | Gate after it |
| --- | --- | --- | --- |
| 1 | Stage 0 probe: FFI `CreateProcess` into an AppContainer profile; assert start, granted-read, denied-write, child-token inheritance | 1d | **Done 2026-12-15 — all four assertions hold from the SSH/helper context; see "Stage 0 result".** |
| 2 | Profile lifecycle: create per session, `DeleteAppContainerProfile` on close, startup sweep of orphans | 0.5d | **Implemented 2026-12-15 — helper-side `appcontainer-profile.*` extension, channel-close release, startup `dsh-ac-` sweep, unit tests with 100% coverage; live driver scenario is item 7.** |
| 3 | `AppContainerFileSystemSandbox` implementing `SandboxProvider`; policy-to-ACL translation | 2d | **Implemented 2026-12-16 — host provider and Windows runner in `dsh-windows-endpoint` (`/sandbox`, `/runner`), profile ensure over the endpoint, mode-to-ACL translation, unit tests with 100% coverage; the current seam exposes only `confine` and failures reuse `SandboxPreparationError`/`SandboxUnavailableError`. Remote-shell wiring and the live re-run remain items 4 and 5.** |
| 4 | Wire into `dsh-shell`'s confine decision; remote vs local selection | 1d | **Implemented 2026-12-16 — `@deepseek-ai/dsh-pwsh-endpoint/sandbox` mounts the AppContainer provider on the endpoint executor, and `tests/endpoint-sandbox.spec.ts` proves the gate: the same confined scenarios produce the same sandbox tool reports from the local and endpoint executors. Live driver scenarios remain item 7.** |
| 5 | Re-run the `p53` assertions through the real provider: workspace writes, reads, and child-process access under confinement | 0.5d (was 1d; the NFS question is closed — the workspace is local NTFS) | **Done 2026-12-18 — the driver's confined scenarios re-run the `p53` assertions through the real provider (granted write, outside denial, inherited-token children), and the new `confine-workflow` scenario closes the gate: a `write` tool, a confined absolute-path script run, and a `read` tool complete one workflow with `denied:false`. Live run: 18/18. Measured caveat: the confined shell only reaches absolute paths inside the workspace; relative paths, `cmd /c`, and PATH lookup need read-and-traverse ACEs on the workspace's whole ancestor chain, `icacls` grant latency on this host varies from ~0.5s to minutes per directory, and the drive-root grant needs elevation the endpoint account lacks — ancestor traversal is a deployment-time grant, not a per-session runner grant. Evidence: `build/live-evidence/windows-endpoint-helper/20261218-123403-workflow-live-result.txt`.** |
| 6 | Presentation: remote and confined states visible in the tool result and the session UI; the note's Boundary rewritten to say plainly that local tools stay mounted | 1d | **Implemented 2026-12-17 — `ShellExecutor.executionLocation` (`host`/`remote`) is published as `location` on every bash/pwsh result and, with the sandbox facts, in the persisted presentation metadata; the BashRow and ToolRow rows render localized remote and sandbox-mode tags. Unit tests cover the seam, remote result facts, metadata tags, and the malformed-metadata fallback.** |
| 7 | Driver scenarios: `confine-denied`, `confine-allowed`, `confine-child`, `profile-sweep` added to the 13 existing | 0.5d | **Done 2026-12-17 — `--runner-command` boots a second, confining composition and runs the four scenarios; 17/17 pass against the live machine, and without the flag the confined rows report SKIP. Item 5 added `confine-workflow` (five confined rows, 18/18). Evidence: `build/live-evidence/windows-endpoint-helper/20261217-115757-confinement-live-result.txt`.** |
| 8 | Tests for the new code paths | 0.5d | **Done 2026-12-18 — the per-item suites already pin the confinement provider, runner, profile lifecycle, endpoint wiring, shell seam, and presentation at 100% per-file coverage; `scripts/verify-windows-endpoint.spec.ts` adds the acceptance driver's CLI validation paths, which exit before any connection: help, required/duplicate/unknown flags, port and Windows-path checks, runner-command and scratch-root validation, and secret-file errors.** |
| 9 | Rewrite the design note: what is delivered, the decision on local tools, the confinement design, and the corrections above | 0.5d | **Done 2026-12-15 — design note, Chinese counterpart, and endpoint subsystem page updated.** |

~7.5 person-days of build, plus a day of review at each gate; item 1 was the one that decides whether the rest
exists, and it passed. **Batch A** = item 1, alone, is complete. **Batch B** = items 2-6 can be dispatched together
now that the primitive is proven, except that item 4 depends on item 3's provider existing and item 5 re-runs
item 3's code through the driver.

**The load-bearing risk was item 1**, specifically whether AppContainer grants survive the NFS mount. That framing
was wrong twice over: the Windows workspace is local NTFS, so there was no mount for grants to survive, and the
apparent launch failure was a probe's own struct layout, not the mechanism. The remaining real risk has moved to
item 3: enumerating every implicit read a confined shell makes, since a container has no ambient read and a missing
grant surfaces as an opaque launch failure rather than a denial. The account fallback stays available and is now a
deployment choice rather than a contingency: a provider that reports "confined by account, not by profile".
