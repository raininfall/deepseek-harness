# Windows execution endpoint

English | [中文](windows-endpoint.zh.md)

The Windows endpoint lets a Harness host keep the model, the Session log, and the model-facing tools while another Windows machine owns the files and processes. A long-lived Node helper listens for one pre-shared-key TLS connection and answers execution primitives; [`dsh-endpoint`](../../packages/experimental/endpoint/README.md) owns that connection, and the three providers mount it behind the existing filesystem, subprocess, and shell seams. No Windows-specific model tool exists.

## Transport and trust

One TLS 1.2 connection carries `[type][bodyLength][body]` frames. `PSK-AES256-GCM-SHA384` is the only admitted cipher, so a peer without the 256-bit pre-shared key fails the handshake and no unauthenticated fallback exists. The secret is symmetric and static: it authenticates both directions, has no forward secrecy, and supports one authorized host with manual rotation. A second host, per-host audit, or rotation requirement moves the endpoint to mTLS.

The helper runs as the connecting Windows user. It manages AppContainer profiles per session and ships an AppContainer runner, but the process primitives carry no confinement of their own: a command runs unconfined until its executor selects the sandbox provider. Provider-side allowed roots fence model-supplied filesystem paths.

## Frames and primitives

Request, response, and exit bodies are JSON; stream bodies are a six-byte output header plus up to 1 MiB of payload. Control bodies are capped at 16 MiB so one filesystem request or answer fits a frame; providers bound each file payload below that cap, and an oversized one is a typed filesystem failure rather than a broken connection.

The process primitives are `spawn`, `read-stream`, and `kill`. `spawn` takes a finished command line whose quoting the host owns; the helper splits it with the `CommandLineToArgvW` rules and starts the executable in a kill-on-close Job Object. Its environment entries overlay the helper's own after the helper withholds credential-shaped and `DSH_*` names from it, and an entry with a `null` value removes the inherited name so a caller can drop one. Output is pulled, never pushed: each stream has its own bounded reader, so a process writing stderr cannot block a host waiting on stdout, and a host that stops pulling blocks the process instead of growing helper memory. A settled process arrives as an exit frame, never as a response error. Standard input is written once at spawn and closed, and a request that carries none leaves the descriptor absent rather than an empty pipe, so a command that would read standard input as its source finds none; there is no runtime write primitive and no terminal primitive.

Extensions carry other request families beside the process primitives. [`dsh-fs-endpoint`](../../packages/experimental/fs-endpoint/README.md) owns the `fs.*` family: resolve, metadata, listing, text and byte reads, text streams, writes, edits, patches, removals, moves, and directory creation. [`dsh-subprocess-endpoint`](../../packages/experimental/subprocess-endpoint/README.md) owns the `subprocess.*` family: executable lookup in the helper's `PATH`, and the platform and default shell of that execution world. The helper-side AppContainer profile family, carried by [`dsh-windows-endpoint`](../../packages/experimental/windows-endpoint/README.md), owns `appcontainer-profile.ensure` and `appcontainer-profile.release` for per-session Windows profiles: the helper sweeps `dsh-ac-` prefixed profiles at startup, releases a channel's prepared profiles when it closes, and deletes remaining live profiles when the helper stops. That package also exports the host-side `AppContainerFileSystemSandbox` provider, which ensures the session profile and returns argv for the helper's private AppContainer runner mode; the `dsh-pwsh-endpoint/sandbox` executor entry selects it.

## Shared connection and providers

`ctx.endpoint` opens the channel on first use, shares one in-flight attempt and the open channel between providers, and replaces a channel that ended for later work. Each provider settles its own work when the channel ends; nothing it carried is replayed. The service closes the channel on disposal, and the remote kill-on-close Jobs terminate every process tree the channel carried.

`dsh-pwsh-endpoint` provides `ctx.shell` with `pwsh -NoLogo -NoProfile -NonInteractive -Command`; `dsh-fs-endpoint` provides `ctx.fs` with the local provider's publication and guard rules running on the remote machine; `dsh-subprocess-endpoint` provides `ctx.subprocess` for batch processes on that machine. A composition mounts one provider per seam, so neither the model tools nor their schemas differ from a local run. The endpoint executor reports its commands as `location: 'remote'`, and the confining entry's foreground results also carry the sandbox facts; the Session UI shows the location and the sandbox mode as tags on the settled row.

`glob` and `grep` run the ripgrep installed beside the helper: the helper puts that package's directory on the `PATH` its spawned processes inherit, so a remote composition names `rg` through `dsh-tool-fs-search`'s `ripgrepPath`, and an absolute path still overrides it. The subprocess provider rejects a `'pipe'` standard input and a separate control channel, which leaves an LSP server and a persistent shell on the host until the endpoint gains a runtime input and terminal primitive.

## Scoping the endpoint to selected workspaces

A deployment that also runs local sessions mounts the endpoint providers inside an Agent preset rather than at the composition root. One group row, the remote-world group (RWG), isolates the `endpoint`, `fs`, `shell`, and `subprocess` services for the rows inside it, so the tools in that group run on the Windows machine while every session under another preset keeps the host providers. [`dsh-api-session-controller`](../../packages/api/session-controller/README.md) then selects that preset for sessions created in the configured directories.

```yaml
- id: session-controller
  name: '@deepseek-ai/dsh-api-session-controller'
  config:
    presetByWorkspace:
      C:\projects\workspace: windows
- insert:
    - id: preset-windows
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: windows
        name: Windows workspace
        plugins:
          - id: remote-world
            name: cordis:group
            group: true
            isolate: { endpoint: true, fs: true, shell: true, subprocess: true }
            config:
              - id: endpoint
                name: '@deepseek-ai/dsh-endpoint'
                config: { host: 127.0.0.1, port: 3082, secret: <secret> }
              - id: files
                name: '@deepseek-ai/dsh-fs-endpoint'
                config: { allowedRoots: ['C:\projects\workspace'] }
              - id: shell-executor
                name: '@deepseek-ai/dsh-pwsh-endpoint'
                config: { cwd: 'C:\projects\workspace' }
              - id: processes
                name: '@deepseek-ai/dsh-subprocess-endpoint'
              - id: agent-instructions
                name: '@deepseek-ai/dsh-agent-instructions'
                config: { maxBytes: 65536 }
              - id: skill-filesystem
                name: '@deepseek-ai/dsh-skill-filesystem'
                config: { includeUserRoots: false, watch: false }
              - id: tool-skill
                name: '@deepseek-ai/dsh-tool-skill'
              - id: tool-document
                name: '@deepseek-ai/dsh-tool-document'
              - id: tool-pwsh
                name: '@deepseek-ai/dsh-tool-pwsh'
              - id: tool-fs
                name: '@deepseek-ai/dsh-tool-fs'
              - id: tool-fs-search
                name: '@deepseek-ai/dsh-tool-fs-search'
                config: { sampleOverCapGlobResults: false, ripgrepPath: rg }
          - id: delegation
            name: cordis:group
            group: true
            isolate: { workflowEngine: true }
            config:
              - id: tool-subagent-control
                name: '@deepseek-ai/dsh-tool-subagent-control'
                config: { interrupt: false }
              - id: tool-subagent
                name: '@deepseek-ai/dsh-tool-subagent'
                config: { provider: spawn, toolName: subagent }
              - id: tool-subagent-fork
                name: '@deepseek-ai/dsh-tool-subagent'
                config: { provider: fork, toolName: subagent_fork }
              - id: workflow-ptc
                name: '@deepseek-ai/dsh-workflow-ptc'
                config: { provider: spawn }
              - id: tool-workflow
                name: '@deepseek-ai/dsh-tool-workflow'
```

The preset's other rows — persona, context, goals, and tools that open no file or process — stay outside the group. Rows that read the workspace through `ctx.fs` sit inside it: the instruction loader, the filesystem skill provider and its `tool-skill` consumer, and the Office tools. `includeUserRoots: false` and `watch: false` keep the skill provider from probing Host configuration paths and watching remote roots from the Host. Delegation rows stay outside, and a spawned child joins the same preset revision, so its calls use the rows inside the realm. A session already running in another preset is unaffected, and `presetByWorkspace` never overrides a preset the create request names.

User-global instruction and skill roots are Host configuration directories. A provider mounted inside the realm resolves them on the remote machine, where they are normally absent, so such a Session receives the project instruction chain and project skills only; text every Session needs belongs in the remote project or a Windows-configured root.

## Browsing remote directories

`@deepseek-ai/dsh-directory-picker-endpoint` makes the in-app directory browser reach the same Windows roots. It answers the `browse` capability for both worlds: a path under a configured remote root is resolved and listed through the shared connection's filesystem family, and every other path is listed on the host by the built-in browse primitives. One provider serves the seam because a context mounts one `ctx.directoryPicker`.

```yaml
- id: directory-picker
  name: '@deepseek-ai/dsh-host-directory-picker-auto'
  config:
    kind: browse
    browseBackend:
      name: '@deepseek-ai/dsh-directory-picker-endpoint'
      config:
        remoteRoots: ['C:\\projects']
```

`kind: browse` pins the in-page browser on hosts that would otherwise resolve the native chooser, and the provider needs a host-level endpoint connection with the same peer as the preset's. Remote child creation resolves the child through the same family, refuses a target outside every configured root, and creates one non-recursive directory; an existing child reports `directory-exists`.

## Filesystem identity and allowed roots

A filesystem target key is the canonical remote Windows path. The provider resolves it on the machine that owns the file, compares roots case-insensitively and on path boundaries, and returns `FS_SANDBOX_DENIED` for a target outside every configured allowed root. Roots are canonicalized remotely on first use, so a root configured as a junction authorizes its real directory. Every target-taking operation re-checks the boundary; the helper is not trusted to enforce it.

## Process lifetime and cancellation

The host arms deadlines and observes caller aborts. A deadline that fires during preparation or the spawn round trip returns a settled `timedOut` handle; one that fires while the process runs sends `kill` and classifies the settled process. A caller abort before publication rejects the call; one after publication sends `kill` and classifies the process `aborted`. First-cause classification stays host-owned.

Losing the connection settles every process it carried `killed` with a stage-neutral note on standard error. The helper's kill-on-close Job terminates the tree, so no kill request has to arrive first. A later command opens a new channel and starts a new process; the endpoint never reconnects to replay a possibly executed action.

## Composition scope

The filesystem, shell, and subprocess seams are transport-agnostic, so remote filesystem work, PowerShell commands, and the model tools share one execution world. Consumers that assume host filesystem access — for example a Web workspace view — need separate integration; swapping providers alone does not make them remote-aware. The session workspace must be a Windows path for a composed `tool-pwsh` to accept commands.

The shipped presets mount `tool-pwsh` only when the harness process runs on Windows, because a PowerShell tool beside a POSIX shell would duplicate the shell surface. A deployment whose host is not Windows therefore enables that tool row in its own composition; otherwise the endpoint serves `ctx.shell` with no tool able to call it.

Worktree rows stay out of a remote preset. [`dsh-experimental-worktree`](../../packages/experimental/worktree/README.md) allocates its pool with a Host Node child, confines Git through the Host sandbox, and then moves the Session directory, so a workspace path that names another machine cannot reach that pipeline. Run Git through the remote shell instead; [the package's known limitations](../../packages/experimental/worktree/README.md#known-limitations-and-deferred-work) state the same boundary.

The Session's working directory is the remote workspace path, so a host accepts an absolute path in either spelling there: the session header, the working-directory service, the persistence readers, and the sandbox policy all accept a POSIX path, a Windows drive path, or a UNC share. The instruction loader and project-skill discovery select path arithmetic from that spelling, so they build and walk Windows paths on a POSIX host. `permission-presets` refuses a shell provider without a `sandboxMode`, which the endpoint's unconfined executor lacks, so a deployment using it omits that row.

<a id="deployment"></a>
## Deployment

A deployment has two sides: the Windows machine runs `dsh-endpoint-helper`, and the harness host mounts `dsh-endpoint` with the providers that use the shared channel.

### On the Windows machine

The helper publishes as two files, `package.json` and `lib/bin.js`, plus Koffi and ripgrep installations assembled on that machine. The running helper attaches the filesystem and subprocess request families to every channel. Copy the two files into a directory such as `C:\dsh-endpoint`, keeping `bin.js` under `lib\`, and install both packages from npm in that directory before the published manifest lands there: their native binaries come from the platform-specific optional packages that npm selects at install time, and the manifest names workspace dependencies that npm cannot resolve.

```text
mkdir C:\dsh-endpoint
cd C:\dsh-endpoint
npm install --no-save koffi@3.1.1 @vscode/ripgrep@1.18.0
copy <host-path>\package.json .
copy <host-path>\lib\bin.js lib\
dsh-endpoint-helper --port 3082 --secret-file C:\dsh-endpoint\secret
```

`dsh-endpoint-helper` is the package bin; where the shim is not on `PATH`, `node lib\bin.js` takes the same options. Once the release is published, `npm install @deepseek-ai/dsh-endpoint-helper` in that directory installs the same layout and the shim. The first run creates the secret file with a parent directory mode of 0700 and a file mode of 0600, prints it once as `generated secret: <secret>`, and restricts it with `icacls /inheritance:r /grant:r "<account>:F"` to the deploying account. Later runs read the file, print only `secret file: <path>`, and never rewrite or rotate it.

On npm 12, the `npm install` line above prints `npm warn install-scripts` for Koffi because npm 12 blocks the package's install script. The warning is harmless: Koffi's native binary comes from the platform-specific optional package (`@koromix/koffi-win32-x64`) and loads on the machine without that script, and ripgrep's optional binary package behaves the same way.

The helper can supervise itself: `dsh-endpoint-helper --install-service` registers a scheduled task of the deploying account that repeats every five minutes and starts the helper again after it exits, and `--uninstall-service` removes that task. The [helper package](../../packages/experimental/endpoint-helper/README.md#service-supervision) states the session it needs and the start latency it accepts.

### On the harness host

Put the printed secret into the `@deepseek-ai/dsh-endpoint` configuration and mount the providers the deployment uses:

```yaml
- id: endpoint
  name: '@deepseek-ai/dsh-endpoint'
  config:
    host: 127.0.0.1
    port: 3082
    secret: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
- id: files
  name: '@deepseek-ai/dsh-fs-endpoint'
  config:
    allowedRoots:
      - C:\projects\workspace
- id: processes
  name: '@deepseek-ai/dsh-subprocess-endpoint'
- id: pwsh
  name: '@deepseek-ai/dsh-pwsh-endpoint'
  config:
    cwd: C:\projects\workspace
```

The providers declare `inject = ['endpoint']`, so the one authenticated channel serves the filesystem, subprocess, and PowerShell providers. A deployment that mounts `tool-fs-search` names `rg` with `ripgrepPath`, which the helper's installed `@vscode/ripgrep` supplies; an absolute path still works when the deployment installs ripgrep elsewhere.

A deployment that confines commands mounts `@deepseek-ai/dsh-windows-endpoint/sandbox` and `@deepseek-ai/dsh-pwsh-endpoint/sandbox` with `runnerCommand: 'C:\Program Files\nodejs\node.exe;C:\dsh-endpoint\lib\bin.js'`, so the runner launches inside the same container as the command. The runner grants the profile SID on the workspace itself and remembers a verified grant in the profile's scratch directory; two other grant families belong to the deployment, because neither can be repeated per session on a large tree. Grant every intermediate ancestor of the workspace read-and-traverse for all application packages, once, folder-only:

```text
icacls C:\projects /grant "*S-1-15-2-1:(RX)"
```

The rule applies to each intermediate ancestor: a workspace of `C:\projects\repo\app` needs the grant on `C:\projects` and on `C:\projects\repo`, and a workspace that is itself a direct child of the drive root, such as `C:\projects`, needs none. A workspace nested below an ungranted ancestor resolves PowerShell's location to `C:\` and relative paths fail there. Measured on the acceptance host, that one folder-only rule on `C:\projects` took about 200 seconds, the same as a propagating grant, so the step is deployment work. Grant the helper's installed ripgrep directory read-and-execute with the file-inheritable clause, which is what lets a confined shell start `rg.exe` instead of only finding it:

```text
icacls C:\dsh-endpoint\node_modules\@vscode\ripgrep-win32-x64\bin /grant "*S-1-15-2-1:(OI)(RX)"
```

The helper already puts that directory on the `PATH` of every shell it starts, including a confined one, so this grant is what makes a bare `rg` work under confinement; a folder-only grant there resolves `Get-Command rg` and fails the launch with `Access is denied`.

### Network exposure

`--bind` defaults to `127.0.0.1`. Reach the helper from the harness host through an SSH tunnel or port forward and keep the host configuration on the forwarded address; the pre-shared key is the only authentication, has no forward secrecy, and should not be published by binding a network interface.

The helper can create that forward itself when `--reverse-ssh-host` and `--reverse-ssh-remote-port` are set: [`dsh-endpoint-helper`](../../packages/experimental/endpoint-helper/README.md) starts a supervised OpenSSH client with a reverse port forward, requires non-interactive authentication and a known host key, and restarts the process when it exits. The host endpoint configuration still points at the forwarded address on the SSH server; the [endpoint helper README](../../packages/experimental/endpoint-helper/README.md) lists the tunnel options.

A forward that uses `ssh -L` needs a server that carries `direct-tcpip`; the acceptance deployment's port-2225 simple-ssh server rejects it with `unknown channel type`, and the TLS handshake resets. That deployment forwards the endpoint through a second tunnel client instead: `tunnelx-client.exe -conf C:\dsh-endpoint\client-accept-3082.yml` defines tunnel `endpoint-accept` from remote 3082 to the helper's `127.0.0.1:3082` and leaves `C:\projects\client.yml` and its ssh/NFS tunnels untouched. The harness host's tunnel server owns the forwarded listener, so the port reads closed until that client registers.

### Acceptance

`scripts/verify-windows-endpoint.ts` is the endpoint acceptance driver: it boots a real composition on the harness host, connects to the started helper through the forwarded address, drives the model-facing `pwsh` and filesystem tools against the remote files and processes, creates a directory through the directory-picker browse backend, starts and resolves a built-in Windows executable through `ctx.subprocess`, and covers the PSK mismatch and provider-swap schema checks. Its `shell-path-ripgrep` scenario requires that a remote shell's `Get-Command rg.exe` answer the same file `ctx.subprocess.resolveExecutable('rg')` returns, so the packaged ripgrep must reach the `PATH` a shell inherits, not only the resolve lookup. Pass `--runner-command '<node>;<bin.js>'` to boot a second composition with the confining executor and run the AppContainer scenarios: a confined write inside the root succeeds under full enforcement, a confined write outside it reports the denial marker, a spawned child inherits the confined token, a `write`-tool, confined absolute-path script run, and `read`-tool workflow completes without a denial, a confined shell resolves and starts `rg` through `PATH`, and the `appcontainer-profile` wire operations create, release, and adopt profiles on the live helper. That last scenario reports `SKIP`, naming the ancestor grant, when the tested workspace sits below an ungranted ancestor, because the missing grant removes the shell's working directory before any command runs. Run `pnpm run verify:windows-endpoint --host 127.0.0.1 --port 3082 --secret-file <path> --root C:\projects\workspace`; it prints one `PASS`, `FAIL`, or `SKIP` line per scenario and ends with the `SUMMARY <passed>/<total> scenarios passed (<skipped> skipped)` line. Against the acceptance deployment with a workspace directly under the drive root, the driver runs 20 scenarios.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxendpoint--endpointconnection"></a>

### `ctx.endpoint` — `EndpointConnection`

Connection service registered as `ctx.endpoint`.

Providers declare `inject = ['endpoint']`, so the service is ready before they load and is disposed after them; its disposal closes the shared channel, and the remote kill-on-close Job Objects terminate every process tree that channel carried.

```ts cordis-catalog
/**
 * The channel providers share: the open one, the one being opened, or a fresh authenticated one.
 * @returns the session to send primitives over.
 * @throws EndpointExecutionError when the service was disposed, or EndpointTransportError when the
 *   secret, deadline, or handshake cannot be used.
 */
connect(): Promise<EndpointSessionApi>

/**
 * Close the shared channel and wait until it is closed.
 * @returns a promise that settles once the socket closed; idempotent.
 */
dispose(): Promise<void>
```

Source: [`packages/experimental/endpoint/src/index.ts`](../../packages/experimental/endpoint/src/index.ts)
<!-- END GENERATED cordis-surface -->
