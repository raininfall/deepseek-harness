# Windows remote execution: audit and remaining work

Status: the confinement build described below is committed on `feat/windows-endpoint-sandbox-wiring` and not yet
merged to `master`; this document is the audit record plus the open work. Every path, line, and number here was
re-checked against the tree and the live Windows host on 2026-12-21. Of the open rows below, 1, 2, 3, and 4 are done
and 5 is deferred by the user; the driver runs 20 scenarios against the deployed helper.

## What the audit found, and what this plan is for

The note at [`.agents/notes/implemented/architecture/2026-12-09-windows-remote-execution-endpoint.md`](.agents/notes/implemented/architecture/2026-12-09-windows-remote-execution-endpoint.md)
describes the remote-control plane against the code as it was when the note was written, and the code has
moved since. A claim-by-claim audit against the current tree shows the core design holds — the two-plane split,
the `127.0.0.1` listen with PSK gating, and the endpoint package family are all as described. What no longer
holds is the note's boundary:

- The earlier note said the work was delivered and that only an interactive `pwsh`, an `install.ps1`, and an MSIX
  spike remained. The tree now has the executor and sandbox entries, the acceptance driver, and the confinement
  design. That backlog is done; `install.ps1` and the MSIX spike were never built and are dropped (see
  "What never existed in this tree").
- An endpoint session keeps its local tools. That is shipped behavior, and the note states it as a decision at
  [.agents/notes/implemented/architecture/2026-12-09-windows-remote-execution-endpoint.md#L23](.agents/notes/implemented/architecture/2026-12-09-windows-remote-execution-endpoint.md#L23):
  the Mac and the endpoint are one trust domain and the local tools are what let a remote session read its own
  repo. The remaining gap the old note predates was that the remote shell ran with no sandbox at all;
  `dsh-pwsh-endpoint/sandbox` closes it as an opt-in entry.
- The endpoint's own fs family runs the plain local provider on the helper: `packages/experimental/fs-endpoint/src/helper.ts:308`
  mounts `LocalFileSystem` from `@deepseek-ai/dsh-fs-local`, and `packages/fs/fs/src/index.ts:147` returns
  `undefined` from `FileSystem.sandboxMode` for a backend that never confines. `dsh-fs-endpoint` therefore fences
  model-supplied paths with `allowedRoots` (`packages/experimental/fs-endpoint/src/index.ts:115`) but enforces no
  DSH file mode. There is no `ConfineError` type anywhere in the tree; the sandbox seam throws
  `SandboxUnavailableError` (`packages/sandbox/sandbox/src/index.ts:150`) and `SandboxPreparationError`
  (`packages/sandbox/sandbox/src/index.ts:182`).

## Where the implementation actually stands

| Area | Current state | Evidence |
| --- | --- | --- |
| Endpoint process | `endpoint-helper` is a tsdown bundle exposing `bin: lib/bin.js`. `koffi` stays external because its native binary belongs to the installing machine, and ripgrep is installed beside it. Its options are `--port`, `--bind`, `--secret-file`, `--show-secret`, `--install-service`, `--uninstall-service`, `--service-task-name`, `--help`; there is no `--config`, and `--secret-file` is what keeps the secret off the command line | `packages/experimental/endpoint-helper/tsdown.config.ts:22`, `src/args.ts:125-150` |
| Wire ops | 17 `fs.*` ops; `subprocess.resolve-executable` and `subprocess.environment`; the three process primitives `spawn`, `read-stream`, `kill` | `packages/experimental/fs-endpoint/src/wire.ts:15-63`, `packages/experimental/subprocess-endpoint/src/wire.ts:15-18`, `packages/experimental/windows-endpoint/src/primitives.ts:24-30` |
| Stream recovery | `fs.streamOpen` takes only a target and returns a stream id; `fs.streamNext` is a `{done, data}` pull loop. There is no offset/limit/totalLines on open and no reconnect replay: a settled channel is never reused and nothing it carried is replayed, and open streams are closed when the provider unloads | `packages/experimental/fs-endpoint/src/wire.ts:208-212,354`, `src/index.ts:113,259-262`, `packages/experimental/endpoint/src/index.ts:7-8,87-89` |
| Termination | `kill` releases the kill-on-close Job and acknowledges; the exit frame follows when the process settles, and settling releases the Job too. The Job is created per process, so transport loss or `kill` ends the whole tree | `packages/experimental/windows-endpoint/src/helper.ts:341-344,354-358`, `packages/subprocess/win32-process/src/process.ts:353` |
| Search | ripgrep resolves through the subprocess provider's execution world; `ripgrepPath` names it. The helper's packaged ripgrep directory reaches a spawned shell only after the fix recorded below (2026-12-21): before it, `subprocessEnv` fed only the `resolve-executable` extension while `spawnProcess` merged raw `process.env`, so a bare `rg` in a remote shell resolved to whatever the machine account's `PATH` carried. No WSL branch and no `--pcre2` exist in the search code | `packages/fs/tool-fs-search/src/glob.ts:57`, `src/grep.ts:55`, `packages/experimental/endpoint-helper/src/ripgrep.ts:37-46`, `packages/experimental/windows-endpoint/src/helper.ts:75-82,279` |
| Deployment composition | Shipped as documentation, not as a repo profile: the subsystem page gives the Windows-side and harness-host steps. The user's live Web profile mounts a `windows` preset whose isolated remote-world group (RWG) runs 12 rows against `127.0.0.1:3083` | `docs/subsystems/windows-endpoint.md#deployment`, `packages/experimental/endpoint-helper/README.md:33` |
| Driver | `scripts/verify-windows-endpoint.ts` runs 20 named scenarios (14 base plus 6 AppContainer rows that SKIP without `--runner-command`), `--json`, exit codes 0/1/2; CLI validation is pinned by a spec | `scripts/verify-windows-endpoint.ts` `SCENARIO_NAMES`/`CONFINED_SCENARIO_NAMES`, `scripts/verify-windows-endpoint.spec.ts` |
| SSH and NFS | Not part of this repo. `~/win` is the Mac's NFSv4 mount of `C:\projects`, served by the host's own `C:\projects\go-nfs` (`osnfs.exe`); the harness SSH packages are `packages/ssh/*` | host `C:\projects\go-nfs`, `packages/ssh/ssh/src/helper.ts` |

The old "Remote desktop" row is removed. `/Users/rain/d2`, `d2-rs`, `scripts/windows/rdp-check.ps1`, and
`packages/rdp/` do not exist in this checkout or on the host, so this plan carries no claim about them.

### What never existed in this tree

The pre-audit version of this table cited paths that no checkout of this repository has ever contained.
Verified 2026-12-21 against the working tree, all local branches, `git log --all -- <path>`, the sibling
checkout at `/Users/rain/lab/deepseek-harness`, and the Windows host under `C:\projects`:

| Cited | Reality |
| --- | --- |
| `scripts/windows/` with `install.ps1`, `deploy.ps1`, `setup-windows-endpoint.ps1`, `setup-nfs.ps1`, `rdp-check.ps1`, `sync-ssh-known-hosts.ps1` | the directory has never existed; supervision is `dsh-endpoint-helper --install-service` (`packages/experimental/endpoint-helper/src/args.ts:138`) |
| `packages/bundle/full/cordis.yml:68-82` | `packages/bundle/` holds `base`, `headless`, `web-app`, `acp-app`, `sdk-app`, `sdk-minimal`; there is no `full`, and no bundle names an endpoint plugin |
| `packages/preset/src/presets.ts`, `windows-remote.yml`, `windows-remote-core.yml` | `packages/preset/` holds `agent-preset`, `agent-preset-registry`, `persona`; no repo file names `windows-remote` |
| `packages/experimental/endpoint-transport` | the transport lives in `packages/experimental/windows-endpoint/src/transport.ts`; the channel owner is `packages/experimental/endpoint` (`@deepseek-ai/dsh-endpoint`) |
| `packages/experimental/windows-endpoint/src/pwsh.ts`, `packages/experimental/ssh/src/pwsh.ts`, `packages/fs/sandbox/src/index.ts`, `packages/shell/src/index.ts:867`, `packages/fs/file-system/src/local.ts` | none exist; the real files are in the rows below |
| `dsh-remote-cli`, `remote-workspace`, `desktop-self-test`, `browser-spa`, `dsh-rdp-*` | no such packages, and the string `dsh-remote-cli` appears nowhere in the tree except in this document's earlier draft |

The AppContainer profile lifecycle is not PowerShell either. It is koffi against `userenv.dll`:
`CreateAppContainerProfile`, `DeleteAppContainerProfile`, and
`DeriveAppContainerSidFromAppContainerName` at `packages/experimental/windows-endpoint/src/appcontainer-profile.ts:228-232`,
with the `dsh-ac-` sweep prefix at `packages/experimental/windows-endpoint/src/appcontainer-profile.ts:21`.
The launch path is not an edit to `koffi.ts`, which is a 10-line lazy require: the constants live in
`packages/subprocess/win32-process/src/abi.ts:22,58,60,76` and the attribute-list build in
`packages/subprocess/win32-process/src/process.ts:488-519`.

## The hole this plan closed: remote command confinement

The seam is `ctx.sandbox`. `SandboxProvider` (`packages/sandbox/sandbox/src/index.ts:209-229`) exposes one
abstract operation, `confine(argv, policy, signal)`, which returns the argv to spawn in place of the caller's
(`ConfinedArgv`, `packages/sandbox/sandbox/src/index.ts:114`). Every confining executor calls it before joining a
command line: `packages/shell/bash-sandbox/src/index.ts:188`, `packages/shell/pwsh-sandbox/src/index.ts:195`. On
macOS the provider wraps the argv in `sandbox-exec`. Before this branch the endpoint had no equivalent, so a remote
`pwsh` call was an unconstrained `pwsh -Command` on the Windows host: `Remove-Item C:\\...` ran as far as the Windows
account allows, and no session policy narrowed that.

Windows has a mechanism that fits this seam: AppContainer, a security container with its own SID, a capability-SID ACL
model, and a restricted-token process launch; a process inside it sees the filesystem only where its SID has been
granted access. The endpoint helper now owns that profile directly through koffi against `userenv.dll`
(`packages/experimental/windows-endpoint/src/appcontainer-profile.ts:228-232`), and the earlier probe on the same
machine used throwaway C# compiled by `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`
(present on the host, verified 2026-12-21).

Confining a remote command means three separate problems, and they should be built in this order:

1. **Launch a process into a profile.** No public Win32 function does this. The documented path is
   `CreateProcess` with `PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES` (`0x00020009`; a process-attribute-list entry
   holding a pointer to one `SECURITY_CAPABILITIES`, whose `Capabilities` field is an array of capability SIDs), or
   the private `user32!CreateProcessForAppContainer`, which is not a
   supported API and must not be used. The supported attribute-list route needs
   `InitializeProcThreadAttributeList` / `UpdateProcThreadAttribute` / `DeleteProcThreadAttributeList` via FFI,
   with `EXTENDED_STARTUPINFO_PRESENT` on `CreateProcessW`. That lives beside the existing spawn paths in
   `packages/subprocess/win32-process/src/abi.ts` (the constants) and
   `packages/subprocess/win32-process/src/process.ts:488-519` (the attribute-list build);
   `packages/subprocess/win32-process/src/koffi.ts` is only the lazy `koffi` require.
2. **Map a DSH sandbox policy onto it.** A policy has a writable list and a read-only list. Under a deny-by-default
   ACL the writable list is what must be granted; the read-only list must stay reachable, which needs explicit
   grants because a container has no ambient read — see the Stage 0 result. `workspace-write` becomes: grant the
   profile's SID write + execute on the workspace path; deny everything else. `read-only` becomes: grant read +
   execute on the workspace, deny write everywhere.
3. **Prove teardown.** A profile is machine-global state. If a session crashes, the profile must not linger and
   block a later delete or hold stale grants. The endpoint already has a close-all discipline (every process is
   in a Job Object, killed on channel close); profile cleanup has to join it, and the driver has to be able to
   demonstrate it.

### Built behind a probe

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
  when the session is bound to an endpoint. The interface to match is `packages/sandbox/sandbox/src/index.ts:209-229`:
  one abstract `confine`. Failures reuse the seam's existing classes, `SandboxPreparationError`
  (`packages/sandbox/sandbox/src/index.ts:182`) and `SandboxUnavailableError` (`packages/sandbox/sandbox/src/index.ts:150`);
  there is no `ConfineError` in this tree. The provider is
  `packages/experimental/windows-endpoint/src/appcontainer-sandbox.ts:102`.
- **Stage 2:** the profile lifecycle bound to the endpoint session, with `DeleteAppContainerProfile` on close and a
  startup sweep of orphaned profiles by the `dsh-ac-` name prefix
  (`packages/experimental/windows-endpoint/src/appcontainer-profile.ts:21`).
- **Stage 3:** a confining executor entry so a confined remote command takes the same code path as a local one and
  reports one of two things, never ambiguously. That is `@deepseek-ai/dsh-pwsh-endpoint/sandbox`
  (`packages/experimental/pwsh-endpoint/src/sandbox.ts:50`), which injects `endpoint`, `sandbox`, and `sandboxPolicy`
  and calls `ctx.sandbox.confine` at `packages/experimental/pwsh-endpoint/src/sandbox.ts:226`. The report carries
  `sandbox: { mode, denied, enforcement }` plus `location: 'remote'`, the same facts the local confining executor publishes.

## Stage 0 result: the supported launch path works here (measured 2026-12-15)

All four assertions hold, from the deployment's own process context. Confinement moves to Stage 1; the
low-privilege-account fallback stays documented and unused. An earlier record in the source session that Stage 0
failed was wrong, and both causes were probe bugs — see "The two layout bugs", because Stage 1 carries the same FFI
code and can repeat them.

Probes live on the Windows box at `C:\projects\ac_probe`, reachable from the Mac at `/Users/rain/win/ac_probe`:
throwaway C# compiled with `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe` (verified present 2026-12-21),
plus Node v26.13.0. The probe directory now holds `koffi` 3.5.0 installed in place, so the version the probe used
on 2026-12-15 is no longer recoverable from it; the shipped code declares no pinned probe version. The tested account
is `asia\79019` reached over `ssh -p 2225` — a non-elevated Session 1 token, the context the endpoint helper is
registered in — so a pass is a pass in the deployment context, not only interactively.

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

The verified sizes, which the shipped port uses (`packages/subprocess/win32-process/src/abi.ts:22,58,60,76`):
`sizeof(SECURITY_CAPABILITIES)` = 24 on x64 (`IntPtr` + `IntPtr` + two `uint`); the attribute value is a **pointer
to** that struct, 8 bytes, not the struct inline; `cb` = `sizeof(STARTUPINFOEXW)` = 112 with `lpAttributeList` at
offset 104. The attribute value is declared as `SECURITY_CAPABILITIES*` and the `CreateProcessW` startup-info argument
as `STARTUPINFOEX*`.

### The NFS premise was wrong, and that deleted a stage of work

The endpoint's workspace on the Windows box is local NTFS, not a network mount: `C:\projects` is an ordinary
directory and `fsutil reparsepoint query C:\projects` reports "Error 4390: The file or directory is not a reparse
point" (re-measured 2026-12-21). The NFS server on that machine publishes `C:\projects` **to the Mac**, so the Mac is
the NFS client and no Windows-side process traverses a redirector. Confinement grants on the workspace are plain
local NTFS ACLs, and there is no mount or impersonation-level interaction left to measure: item 5 reduced to
re-running the `p53` assertions through the real provider.

That server is not part of this repository. It runs from the host's own `C:\projects\go-nfs` as `osnfs.exe`, kept up
by `win-command-supervisor.exe`, and is forwarded to the Mac by `tunnelx` (port 41124). Nothing in the tree
configures it, so this document makes no claim about its scripts.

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
  with disposition `CREATE_ALWAYS` fails in the child, which cannot delete the parent's file. The shipped runner uses
  the icacls spelling `(OI)(CI)(M)` for `workspace-write` and `(OI)(CI)(RX)` for `read-only`, then reads the DACL back
  to confirm the SID landed (`packages/experimental/windows-endpoint/src/appcontainer-runner.ts:181,220-243`).
- **Confined PowerShell's startup line is forwarded unchanged.** The probe saw `Attempting to perform the
  InitializeDefaultDrives operation on the 'FileSystem' provider failed.`. A live re-probe through the deployed
  endpoint runner on 2026-12-21 put it on stderr only, with stdout carrying only the command's output
  (`build/live-evidence/windows-endpoint-helper/20261221-125602-pwsh-startup-line-stream-result.txt`). The decision
  is to leave it unannotated and unfiltered: it reports the missing ancestor grant, and removing it would hide a real
  PowerShell diagnostic; the driver's confined scenarios assert on substrings, so it passes through into a
  model-visible report on stderr.

### Confined environment block and staged tools (measured 2026-12-15, probes p70-p79)

Beyond file ACLs, two surfaces decide whether a confined command works at all: the environment block and where the binaries live.

- **The environment block is a `CreateEnvironmentBlock` copy with overrides, and `LOCALAPPDATA` may not be absent.** Build it from `CreateEnvironmentBlock(token, NULL, FALSE)` on the launching user's primary token — the profile directory must already exist — then apply overrides as a sorted UTF-16 `KEY=VALUE\0…\0\0` block passed with `CREATE_UNICODE_ENVIRONMENT`. Dropping `LOCALAPPDATA` from an otherwise working block makes `CreateProcessW` fail with `ERROR_ENVVAR_NOT_FOUND` (203): shell32 initializes the container profile from it (probes p70/p79, each with a positive control row in the same block). The earlier `CREATE_UNICODE_ENVIRONMENT`-flag hypothesis for launch failures was falsified (p58/p64); the mandatory variable was the real rule.
- **Windows redirects `LOCALAPPDATA` and `TEMP` inside the container.** Whatever `LOCALAPPDATA` you set, the child sees `LOCALAPPDATA = <that value>\Packages\<profile-name>\AC` and `TEMP = that\AC\Temp`; a `TEMP` you set to a granted scratch directory does not survive the redirect (p79). So point `LOCALAPPDATA` at a granted-MODIFY directory — the derived per-container scratch then creates and writes fine (`mkdir -p` first; Windows does not pre-create it, and writes into `AC\Temp` succeed after one retry) — and give the provider its own explicit scratch variable (e.g. `DSH_SCRATCH`) rather than trusting `TEMP`.
- **Stage Git as a portable tree and it self-locates.** Copy the Git install to `root\bin\` (git.exe + DLLs), `root\libexec\git-core\`, `root\share\`, and drop a `.portable` marker file at `root\`. Confined `root\bin\git.exe` then finds its own exec path and templates with no environment help: `init`, `add`, `commit`, `log`, `status`, `diff`, `blame`, `fsck` all exit 0 with zero warnings on a workspace-rooted repo (p77). The alternative — binaries anywhere, explicit `GIT_EXEC_PATH` + `GIT_TEMPLATE_DIR` — also gives a full clean workflow (p75) but leaves one harmless `unable to access 'D:/git-sdk-64/.../gitattributes'` warning per status-like command from the static-install fallback.
- **The repo's ancestor chain must be container-readable, because a denied ancestor stat is a hard failure.** Upward `.git` discovery stats every ancestor until it finds `.git`; a stat denial surfaces as `fatal: failed to stat '<ancestor>': Permission denied` (exit 128), not a silent stop. An earlier draft of this document claimed `C:\` and `C:\projects` carry the built-in ALL APPLICATION PACKAGES read ACE. **That is false on this host** — measured 2026-12-21 by `icacls` on each path: `C:\`, `C:\projects`, `C:\Users`, `C:\Users\79019`, `C:\Users\Public`, and `C:\ProgramData` all lack the S-1-15-2-1 ACE, while `C:\Windows` and `C:\Windows\System32\drivers\etc\hosts` grant it. The deployment account cannot add ALL APPLICATION PACKAGES ACEs at the drive root (that needs elevation it lacks); the live preset's workspace `C:\projects` is a direct child of the drive root and the runner grants it directly. Measured 2026-12-21, confined PowerShell starts in that workspace and resolves relative paths and `cmd /c` with only the workspace grant; a workspace nested below an ungranted intermediate ancestor (the acceptance root under `C:\projects`) still resolves its location to `C:\` and fails relative paths, and read-and-traverse grants on those intermediate ancestors restore it. PATH lookup needs a container-readable directory per executable: system executables resolve, while `C:\dsh-endpoint` needs a grant. `C:\Users\<name>` also carries no such ACE and is not writable from the deployment account, so placing a repo there is out.
- **Do not rely on `GIT_CEILING_DIRECTORIES` on Windows.** Its list separator is `:`, which chops drive-letter values (`C:\x` parses as `C` + `\x`), and it is unnecessary anyway: the ancestor stat fails loud on its own (p76).
- **Confined `node` needs `--preserve-symlinks-main` to load a script file.** Plain `node <file>` inside the container resolves the main's realpath and dies `EPERM: operation not permitted, lstat 'C:\'`; `node -e <code>` and `node --preserve-symlinks-main <file>` both work (p71). World-readable files (`C:\Windows\win.ini`) stay readable inside the container — expected for RX ACEs, accepted.
- **Probe hygiene for Stage 1's test suite:** each probe creates a fresh AC profile and the grants are per-SID — create every directory *before* `icacls` on it, and grant the whole directory set (binaries RX, home/scratch/output M, workspace repo M) to the *current* SID, or every row exits `3221225781` (DLL-not-found from unreadable staging) or gle 203.

### What is not in scope here

- **No attempt to confine network egress or registry writes.** AppContainer's capability model covers those with
  `internetClientServer` and registry grants, and the design should stay open to adding them. This plan's scope is
  filesystem confinement for shell commands, because that is where the model's accidents are.
- **No change to the Mac-side sandbox.** The macOS provider is `LocalSandboxProvider`
  (`packages/sandbox/sandbox-local/src/index.ts:271`), which probes `sandbox-exec` and wraps argv in a Seatbelt
  profile; `packages/sandbox/sandbox-windows-acl/` is the Windows restricted-token rung. An earlier draft of this
  document named a `darwin-appcontainer-sandbox` note that does not exist — AppContainer is a Windows mechanism, so
  the name was wrong on its face. The Linux/Windows runner selection in `dsh-sandbox-local` is the structural
  reference for a multi-runner provider; it is not a Windows implementation of this seam.
- **No change to the transport, the wire, or the existing fs/subprocess providers.** Confinement lives at the
  `confine` seam. The wire stays unchanged because a confined process is still a locally-spawned process from the
  helper's point of view.
- **No remote-control of the Mac, and no inbound remote desktop.** An earlier draft described `d2` as a Mac-side
  client driving a Windows RDP server, and `d2-rs` as its Rust rewrite, citing `/Users/rain/d2/README.md`,
  `/Users/rain/d2/d2-rs/`, and `scripts/windows/rdp-check.ps1`. None of those paths exists on this machine, and
  `packages/rdp/` and the `dsh-rdp-*` packages do not exist in this checkout. That row was never this repository's
  work and is removed; if inbound control of the Windows box is ever wanted, it needs its own plan with real
  artifacts.

## The security decision, now recorded

A session bound to a Windows endpoint keeps its local `Bash` tool, local file tools, local Git, and local
`dsh-shell`, because mounting a session surface and binding an endpoint are independent operations; an endpoint
session can therefore write on the Mac as well as on the Windows box. This section asked for that to be decided
rather than left as an accident of composition. It is now a stated decision in the design note, in the **accept**
direction, at `.agents/notes/implemented/architecture/2026-12-09-windows-remote-execution-endpoint.md:23`: the Mac
and the endpoint are one person's machines in one trust domain, the endpoint is a convenience path rather than a
boundary, and the local tools are what let a remote session read its own repo. The note also states the consequence
that mattered: any real boundary comes from the confinement design, not from dropping tools.

The code comment this section cited (`packages/experimental/windows-endpoint/src/pwsh.ts:13-14`) does not exist; that
file was never in the repository.

## Corrections applied to the design note

All four wording fixes this document asked for are in the current note, verified 2026-12-21 by grep:

- **Not "mTLS with the pinned key."** The note now describes PSK over `node:tls` `pskCallback`
  (`packages/experimental/windows-endpoint/src/transport.ts:239,316`): no `requestCert`, no client certificate, and
  no TLS-level identity, so the channel gets confidentiality, not identity. mTLS stays an alternative considered, with
  its trigger recorded (a second host, per-host audit, or rotation).
- **ripgrep on `PATH`.** The helper prepends its ripgrep directory to the environment it serves to
  `subprocess.resolve-executable` (`packages/experimental/endpoint-helper/src/ripgrep.ts:45`), and since the
  2026-12-21 fix it passes that same environment as the base of every channel spawn
  (`packages/experimental/windows-endpoint/src/helper.ts:75-82,172,279`, `packages/experimental/endpoint-helper/src/index.ts:117-121`),
  so a bare `rg` resolves the packaged binary in a remote shell too. An explicit absolute `ripgrepPath` still
  overrides both. The wording that claimed the spawned `PATH` was already patched predated the fix; before it, a
  remote shell inherited the helper's unpatched `process.env` and resolved a different binary than the seam did.
- **Not "the same composition."** The note states that the tools and their schemas are unchanged while the providers
  are a sibling family, and that confinement is opt-in per executor entry rather than shared with the local shell.
- **Confinement as an active risk, not an observation.** The note's Scope decisions call the plain entry "an active
  risk," and the Remote command confinement section carries the measured launch path, grants, and environment rules.

## What was built, in the order it was built

Items 1-6 were dispatchable together once the primitive was proven; 7 and 8 depend on the provider existing, and each
gate was a real stop. The estimates were ~7.5 person-days plus review at each gate.

| # | Work | Est. | Gate after it |
| --- | --- | --- | --- |
| 1 | Stage 0 probe: FFI `CreateProcess` into an AppContainer profile; assert start, granted-read, denied-write, child-token inheritance | 1d | **Done 2026-12-15 — all four assertions hold from the SSH/helper context; see "Stage 0 result".** |
| 2 | Profile lifecycle: create per session, `DeleteAppContainerProfile` on close, startup sweep of orphans | 0.5d | **Implemented 2026-12-15 — helper-side `appcontainer-profile.*` extension, channel-close release, startup `dsh-ac-` sweep, unit tests with 100% coverage; live driver scenario is item 7.** |
| 3 | `AppContainerFileSystemSandbox` implementing `SandboxProvider`; policy-to-ACL translation | 2d | **Implemented 2026-12-16 — host provider and Windows runner in `dsh-windows-endpoint` (`/sandbox`, `/runner`), profile ensure over the endpoint, mode-to-ACL translation, unit tests with 100% coverage; the current seam exposes only `confine` and failures reuse `SandboxPreparationError`/`SandboxUnavailableError`. Remote-shell wiring and the live re-run remain items 4 and 5.** |
| 4 | Wire into `dsh-shell`'s confine decision; remote vs local selection | 1d | **Implemented 2026-12-16 — `@deepseek-ai/dsh-pwsh-endpoint/sandbox` mounts the AppContainer provider on the endpoint executor, and `tests/endpoint-sandbox.spec.ts` proves the gate: the same confined scenarios produce the same sandbox tool reports from the local and endpoint executors. Live driver scenarios remain item 7.** |
| 5 | Re-run the `p53` assertions through the real provider: workspace writes, reads, and child-process access under confinement | 0.5d (was 1d; the NFS question is closed — the workspace is local NTFS) | **Done 2026-12-18 — the driver's confined scenarios re-run the `p53` assertions through the real provider (granted write, outside denial, inherited-token children), and the new `confine-workflow` scenario closes the gate: a `write` tool, a confined absolute-path script run, and a `read` tool complete one workflow with `denied:false`. Live run: 18/18. Measured caveat (corrected 2026-12-21): the runner grants the workspace directly, so the live `C:\projects` workspace, a direct child of the drive root, resolves relative paths and `cmd /c` without an ancestor grant; a nested workspace below an ungranted intermediate ancestor resolves its location to `C:\` and needs read-and-traverse grants on those ancestors. PATH lookup needs a grant per executable directory outside container-readable system paths. `icacls` grant latency on this host varies from ~0.5s to minutes per directory, and one grant on `C:\projects` takes minutes; the runner remembers a verified workspace grant in the profile scratch and skips repeating it while the DACL read-back still shows the SID. Evidence: `build/live-evidence/windows-endpoint-helper/20261218-123403-workflow-live-result.txt`.** |
| 6 | Presentation: remote and confined states visible in the tool result and the session UI; the note's Boundary rewritten to say plainly that local tools stay mounted | 1d | **Implemented 2026-12-17 — `ShellExecutor.executionLocation` (`host`/`remote`) is published as `location` on every bash/pwsh result and, with the sandbox facts, in the persisted presentation metadata; the BashRow and ToolRow rows render localized remote and sandbox-mode tags. Unit tests cover the seam, remote result facts, metadata tags, and the malformed-metadata fallback.** |
| 7 | Driver scenarios: `confine-denied`, `confine-allowed`, `confine-child`, `profile-sweep` added to the 13 existing | 0.5d | **Done 2026-12-17 — `--runner-command` boots a second, confining composition and runs the four scenarios; 17/17 pass against the live machine, and without the flag the confined rows report SKIP. Item 5 added `confine-workflow` (five confined rows, 18/18). Evidence: `build/live-evidence/windows-endpoint-helper/20261217-115757-confinement-live-result.txt`.** |
| 8 | Tests for the new code paths | 0.5d | **Done 2026-12-18 — the per-item suites already pin the confinement provider, runner, profile lifecycle, endpoint wiring, shell seam, and presentation at 100% per-file coverage; `scripts/verify-windows-endpoint.spec.ts` adds the acceptance driver's CLI validation paths, which exit before any connection: help, required/duplicate/unknown flags, port and Windows-path checks, runner-command and scratch-root validation, and secret-file errors.** |
| 9 | Rewrite the design note: what is delivered, the decision on local tools, the confinement design, and the corrections above | 0.5d | **Done 2026-12-15 — design note, Chinese counterpart, and endpoint subsystem page updated.** |

**The load-bearing risk was item 1**, first framed as whether AppContainer grants survive the NFS mount. That framing
was wrong twice over: the Windows workspace is local NTFS, so there was no mount for grants to survive, and the
apparent launch failure was a probe's own struct layout, not the mechanism. The risk that actually mattered was the
one item 3 turned up: a confined shell has no ambient read and no ambient traversal, and a nested workspace's ancestor
chain grants the container nothing on this host; measured later, a workspace directly under the drive root needs no
ancestor grant, while a nested workspace needs intermediate-ancestor grants and PATH lookup needs exec-permitted
directories. The account fallback stays available as a deployment choice: a provider that reports "confined by
account, not by profile".

## What is actually left

Re-verified against the tree and the live host on 2026-12-21. The unit suites pass here: 92 tests across
`appcontainer-runner`, `appcontainer-profile`, `appcontainer-sandbox`, `appcontainer-process`, and
`endpoint-sandbox`.

1. **The live deployment now uses confinement (done 2026-12-21).** The user's live `windows` preset mounts
   `@deepseek-ai/dsh-windows-endpoint/sandbox` in its remote-world group (RWG; isolating `sandbox`) and
   `@deepseek-ai/dsh-pwsh-endpoint/sandbox` as its shell executor, with `runnerCommand`
   `['C:\Program Files\nodejs\node.exe', 'C:\dsh-endpoint\lib\bin.js']` and `scratchRoot` `C:\dsh-scratch`.
   The preset's endpoint and the host-level endpoint for the directory picker now point at the deployed helper's
   `127.0.0.1:3082` with its secret instead of the stale `3083` entry. The host restarted through `dsh_reload` and
   the composed config carries the new rows; a live endpoint probe ensured and released a profile with the configured
   secret. Evidence: `build/live-evidence/windows-endpoint-helper/20261221-123007-live-preset-confinement-result.txt`.
2. **The live acceptance re-runs.** Done 2026-12-21 — `C:\dsh-endpoint` now holds `package.json`,
   `lib\bin.js` (byte-identical to the repo artifact
   `packages/experimental/endpoint-helper/lib/bin.js`, sha256 `e204ea5f3a84f182`, 659,388 bytes, rebuilt 2026-12-21
   with the workspace-grant cache and redeployed after the 10:56 acceptance run), the helper-created secret, and
   npm-installed `koffi` 3.1.1 and `@vscode/ripgrep` 1.18.0. The helper is supervised by the scheduled task, `node
   lib\bin.js --port 3082` listens on the host's loopback, the Mac reaches it at `127.0.0.1:3082`, and the driver
   finished 18/18 with exit code 0 both before and after the cache rebuild. Task Scheduler restarts the helper on its
   five-minute repetition after each new bundle copy. Item 3's spawned-environment fix replaced that file the same
   afternoon with sha256 `284508a3da1702b9` (659,542 bytes), which passes 20/20 at a drive-child workspace and 19/19
   with one SKIP at a nested workspace.
   Evidence: `build/live-evidence/windows-endpoint-helper/20261221-105645-redeploy-live-result.txt`,
   `build/live-evidence/windows-endpoint-helper/20261221-134015-cache-rebuild-acceptance-result.txt`, and
   `build/live-evidence/windows-endpoint-helper/20261221-152000-helper-path-and-confined-rg-result.txt`. The deployment
   section records the two precisions learned here:
   - The forward cannot be an `ssh -L` over the port-2225 simple-ssh server: that server rejects `direct-tcpip` with
     `unknown channel type`, and the TLS handshake resets. A second `tunnelx-client.exe -conf` config
     (`C:\dsh-endpoint\client-accept-3082.yml`, tunnel `endpoint-accept` remote 3082 to `127.0.0.1:3082`) leaves
     `C:\projects\client.yml` and its live ssh/NFS tunnels untouched. The Mac's tunnelx-server owns the `:3082`
     listener, so the port reads closed until that client registers.
   - npm 12 blocks koffi's `install` script (`npm warn install-scripts ... koffi@3.1.1`), and the manifest
     `allowScripts` field, `.npmrc allow-scripts`, `npm install-scripts approve`, and
     `--dangerously-allow-all-scripts` each failed to clear it. The warning is harmless: as the deployment section
     says, the native binary comes from the platform-specific optional package, and
     `node_modules\@koromix\koffi-win32-x64\win32_x64\koffi.node` loads on the host. Same for
     `node_modules\@vscode\ripgrep-win32-x64\bin\rg.exe`, which the helper then reports on its `ripgrep:` line.
   The deployed helper is now supervised by Task Scheduler (done 2026-12-21): `--install-service` registered the
   `dsh-endpoint-helper` task with the same listen settings, the manual `Start-Process` helper was stopped, the first
   scheduled start brought the listener up, and a killed helper came back on the next five-minute repetition.
   Evidence: `build/live-evidence/windows-endpoint-helper/20261221-124347-service-supervision-live-result.txt`. The
   task runs through the installing account's interactive token, stops at logoff, and starts again on the next
   repetition after logon; profile teardown still holds: after the acceptance run the HKCU AppContainer Mappings key
   had 157 entries and no `dsh-ac-*` name. Address parity is fixed: the preset and the directory-picker endpoint now
   name `127.0.0.1:3082` with the deployed helper's secret. Item 1 is done as a live configuration change.
3. **Confined relative paths, `cmd /c`, and `PATH` lookup (done 2026-12-21).** The live preset's workspace
   `C:\projects` is a direct child of the drive root; with the runner's workspace grant, confined PowerShell starts
   there and relative paths and `cmd /c` work without a drive-root ACE. A nested workspace below an ungranted
   intermediate ancestor resolves its location to `C:\`; one folder-only container grant per ungranted ancestor
   restores it, measured with `icacls <ancestor> /grant *S-1-15-2-1:(RX)` on `C:\projects` (ALL APPLICATION
   PACKAGES, so every profile shares it and no per-session grant or cleanup is needed). A file created inside the
   granted workspace inherits nothing usable for execution: a confined child's copy of `rg.exe` there was invisible
   to PATH lookup, so executable directories need their own grant, and the clause matters — a folder-only `(RX)` on
   `C:\dsh-endpoint\node_modules\@vscode\ripgrep-win32-x64\bin` let `Get-Command rg` resolve the file while starting
   it failed with `Access is denied`, and `(OI)(RX)`, which puts read-and-execute on the file, made a confined shell
   run it (61 ms). Bare `rg` also needed the helper's own fix: `subprocessEnv` reached only the resolve extension,
   so a shell child inherited the unpatched `PATH` and resolved the machine account's winget ripgrep instead of the
   packaged one; `EndpointHelperOptions.env` now carries the patched environment to every spawn. The runner
   remembers a verified workspace grant in the profile scratch and skips the propagating `icacls` grant while the
   read-back still shows the SID; the first grant on `C:\projects` still takes minutes, and a folder-only grant there
   costs the same as a propagating one (199 s vs 213 s), which is why ancestor and executable grants stay
   deployment-time. `pnpm run verify:windows-endpoint` proves both ends live: `shell-path-ripgrep` requires a remote
   shell's `rg` to equal the seam's packaged answer, and `confine-path-rg` runs `rg` through PATH inside the
   container, reporting SKIP with the ancestor step when the workspace sits below an ungranted ancestor. Evidence:
   `build/live-evidence/windows-endpoint-helper/20261221-152000-helper-path-and-confined-rg-result.txt` (20/20 at the
   drive-child workspace, 19/19 with the nested SKIP) and
   `build/live-evidence/windows-endpoint-helper/20261221-132823-relative-path-and-grant-cache-result.txt`.
4. **The confined PowerShell startup line reaches the model (done 2026-12-21).** The line
   `Attempting to perform the InitializeDefaultDrives operation on the 'FileSystem' provider failed.` is on stderr
   only, measured through the deployed endpoint runner with stdout and stderr captured separately; the executor
   forwards it unchanged by decision, and the design note and both README languages say so.
   Evidence: `build/live-evidence/windows-endpoint-helper/20261221-125602-pwsh-startup-line-stream-result.txt`.
5. **Deferred, unchanged:** `cmd` as an executor, multi-host mTLS, reconnect and replay, a runtime stdin and terminal
   primitive, boot-time or multi-account supervision, Host user-global instruction and skill roots for a remote
   Session, and remote worktree creation. `packages/sandbox/sandbox-windows-acl/` remains the shipped write-restricted
   token rung that this design must keep reconciling with.
