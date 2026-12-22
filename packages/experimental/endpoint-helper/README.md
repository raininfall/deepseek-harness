---
description: "The deployable Windows execution endpoint helper: first-run secret generation with a restricted ACL, the PSK listener, the filesystem and subprocess request families, and the dsh-endpoint-helper command."
kind: "package-library"
---

# @deepseek-ai/dsh-endpoint-helper

English | [中文](README.zh.md)

## Summary

This package is the process a Windows machine runs to serve a Harness host. It loads or generates the 256-bit endpoint secret, restricts the secret file to the deploying account, listens for one pre-shared-key TLS connection, and gives every accepted channel the `spawn`, `read-stream`, and `kill` primitives plus the filesystem and subprocess request families. The `dsh-endpoint-helper` command drives it for an operator, and the library exports `startEndpointHelper` for an embedding process. The same command registers the helper as a scheduled task that starts it again every five minutes. It is the deployment entry for [`dsh-windows-endpoint`](../windows-endpoint/README.md), [`dsh-fs-endpoint`](../fs-endpoint/README.md), [`dsh-subprocess-endpoint`](../subprocess-endpoint/README.md), and [`dsh-endpoint`](../endpoint/README.md).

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

Run this package on the Windows machine that owns the workspace. The harness host keeps the model, the Session log, and the model-facing tools; the helper only listens and executes the requests the host sends.

Choose it instead of writing a process entry by hand when the deployment should generate its own secret, bind loopback, and attach the filesystem family without a composition. An embedding process that already owns its startup and supervision can call `startEndpointHelper` directly.

No `cordis.yml` row names this package. It is a process, not a plugin, so no profile mounts it.

### Running the helper

| Option | Default | Meaning |
|---|---|---|
| `--port <n>` | `3082` | TCP port to listen on; 1 through 65535 |
| `--bind <addr>` | `127.0.0.1` | Interface to bind |
| `--secret-file <path>` | `<dsh home>/endpoint/secret` | Secret file to read or create; used verbatim, with no `~` expansion |
| `--show-secret` | off | Print the secret and exit without listening |
| `--install-service` | off | Register the scheduled task that supervises this helper, then exit |
| `--uninstall-service` | off | Delete that scheduled task, then exit |
| `--service-task-name <name>` | `dsh-endpoint-helper` | Task name the two service options create or delete |
| `--reverse-ssh-host <host>` | off | SSH server host or alias; setting it enables the helper's reverse SSH tunnel |
| `--reverse-ssh-port <n>` | OpenSSH configuration | SSH server port |
| `--reverse-ssh-user <user>` | OpenSSH configuration | SSH user |
| `--reverse-ssh-identity-file <path>` | OpenSSH configuration | Private key file |
| `--reverse-ssh-program <path>` | `ssh` | OpenSSH client executable |
| `--reverse-ssh-remote-bind <addr>` | `127.0.0.1` | Bind address of the forwarded port on the SSH server |
| `--reverse-ssh-remote-port <n>` | required with `--reverse-ssh-host` | Port opened on the SSH server |
| `--reverse-ssh-retry-ms <n>` | `5000` | Delay before restarting a tunnel process that exited |
| `--appcontainer-runner ...` | off | Private first-argument mode the host AppContainer provider uses for one confined command; operator use is not supported |
| `--help` | — | Print the usage text and exit 0 |

```text
dsh-endpoint-helper --port 3082 --secret-file C:\dsh-endpoint\secret
```

Both `--flag value` and `--flag=value` are accepted; anything the table does not name, except the private leading `--appcontainer-runner`, is rejected with the offending option in the message. SIGINT and SIGTERM close the listener and every open channel and exit 0, a usage error exits 2, and a startup failure prints its error and exits 1.

The `--appcontainer-runner` mode is how the host `AppContainerFileSystemSandbox` provider drives one confined command through the same copied `lib/bin.js` bundle. It reads the profile name and SID, policy mode, workspace, scratch directory, and wrapped argv from its remaining arguments, grants the profile SID's file access, and starts the child in the profile. It prints `dsh-appcontainer-run: <detail>` to standard error and exits 127 when the runner fails before the child runs.

A successful start prints three kinds of line in order: `secret file: <path>`, `generated secret: <secret>` when the file was just created, and `listening on <bind>:<port>`. Connection lines follow as clients arrive.

<a id="service-supervision"></a>
### Service supervision

`--install-service` registers a scheduled task instead of listening. The task runs the same Node executable from the helper's own directory with `--port`, `--bind`, an absolute `--secret-file`, and any reverse SSH tunnel options, so a supervised start reproduces the settings this command was given. It runs as the installing account through an interactive token: it holds no stored credentials, registers without elevation, starts only in that account's session, and stops when the account logs off or a hard terminate ends it.

The trigger repeats every five minutes and ignores a start while a helper is still running, so a helper that exited comes back at the next repetition, at most five minutes later, and two helpers never share the port. The task has no execution time limit, does not stop on battery power, and sets `StartWhenAvailable`. Repetition is the whole recovery mechanism: Task Scheduler's restart-on-failure policy did not retry a killed or non-zero-exit action on the acceptance host, so the task carries none. The acceptance run measured the first scheduled start after registration and the repetition that started a killed helper again five minutes later; a logoff, a logon, and a power cycle were not exercised.

The task runs without a console, so `--install-service` creates the secret before registering the task and prints `secret file:` and `generated secret:` exactly as a first run does; copy that value into the host configuration before the task first starts. `--uninstall-service` deletes the task by name, and `--service-task-name` names another deployment's task. Both options reject every platform but Windows and cannot combine with `--show-secret` or each other.

### First run and the secret

The first run creates `<dsh home>/endpoint/secret` with a parent directory mode of 0700 and a file mode of 0600. The file holds 32 random bytes written as 64 lowercase hexadecimal characters plus a trailing newline, and the helper prints the value once so an operator can copy it into the host configuration. On Windows the file is then restricted with `icacls <path> /inheritance:r /grant:r "<account>:F"`, which removes inherited entries and grants full control to the deploying account alone. Other platforms apply the file mode instead.

A later run reads the existing file, trims it, and validates it as exactly 64 hexadecimal characters, accepting either case and normalizing the value to lowercase. It never rewrites the file and never rotates the secret behind the host's configuration. To rotate, delete the file, restart the helper, and copy the new value into the host configuration.

Malformed content fails the start. The error names the file and says whether it is empty, how many characters it holds, or that it contains characters outside `0-9a-f`; it never prints the value, and it never appears in a log line written by the helper.

`--show-secret` prints `secret: <secret>` and exits without listening, which is how an operator reads a secret that is already deployed.

### Deployment layout

The published package is copied to the Windows machine as two files, and two npm installs bring Koffi and ripgrep beside them:

| Entry | Content |
|---|---|
| `package.json` | The published manifest; Node reads `"type": "module"` and the bin mapping from it |
| `lib/bin.js` | The bundle; every dependency except Koffi is inside it |
| `node_modules/koffi` | Koffi installed from npm on the Windows machine |
| `node_modules/@vscode/ripgrep` | ripgrep installed from npm on the Windows machine; the helper puts its directory on the child `PATH` |

The build marks Koffi external so it stays outside the bundle: the bundled [`dsh-windows-endpoint`](../windows-endpoint/README.md) loads it through `createRequire` when it creates its first Job Object, and the bundled filesystem provider's Windows ACL path imports it by name. Its native binary comes from a platform-specific optional package that npm selects at install time, so it must be installed on the machine that runs the helper. A missing Koffi fails the first `spawn`, not the listener.

Ripgrep is a second optional install. At startup the helper resolves `@vscode/ripgrep` from its own directory and prepends that package's executable directory to the `PATH` every spawned process inherits, so a remote composition names `rg` in `dsh-tool-fs-search`'s `ripgrepPath` instead of an absolute path. A deployment that omits the package still starts and serves every other primitive: it logs one `ripgrep:` line, and remote searches then need an explicit executable.

Install Koffi in the deployment directory before the helper files land there, so npm never reads a manifest that names workspace dependencies:

```text
mkdir C:\dsh-endpoint
cd C:\dsh-endpoint
npm install --no-save koffi@3.1.1 @vscode/ripgrep@1.18.0
copy <host-path>\dsh-endpoint-helper\package.json .
copy <host-path>\dsh-endpoint-helper\lib\bin.js lib\
node lib\bin.js --port 3082
```

### Host configuration

Put the secret into the `@deepseek-ai/dsh-endpoint` configuration on the harness host, and mount one provider per execution seam:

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
```

The providers declare `inject = ['endpoint']`, so the shared channel opens on their first use. See [Endpoint connection](../endpoint/README.md) for the connection settings, [Endpoint filesystem](../fs-endpoint/README.md) for the allowed roots, and [PowerShell endpoint executor](../pwsh-endpoint/README.md) for the shell provider.

On Windows the helper also owns AppContainer profile lifecycle: startup sweeps every profile whose name starts with `dsh-ac-`, each channel serves the `appcontainer-profile.ensure` and `appcontainer-profile.release` request family, and closing the helper deletes the live profiles it still tracks. Sweep and cleanup failures are logged without stopping the listener or the close sequence.

### Network exposure

`--bind` defaults to `127.0.0.1`, so the helper accepts connections from the Windows machine only. The pre-shared key is the only authentication: there is no certificate, no forward secrecy, and one secret authorizes one host. Reach the helper through a tunnel from the harness host instead of binding a network address:

```text
ssh -N -L 3082:127.0.0.1:3082 <user>@<windows-machine>
```

Point the host configuration's `host` and `port` at the forwarded socket (`127.0.0.1:3082` above). Binding a LAN address publishes a static symmetric key to that network, so do not do it to avoid a tunnel.

Alternatively, the helper can open the tunnel itself with `--reverse-ssh-host` and `--reverse-ssh-remote-port`. It runs the configured OpenSSH client with `-N -T` and `-R <remote-bind>:<remote-port>:<helper-bind>:<helper-port>`, taking authentication, user, port, and known hosts from the Windows account's OpenSSH configuration unless the tunnel options override them. The helper requires `BatchMode=yes`, `ExitOnForwardFailure=yes`, and `StrictHostKeyChecking=yes`, so the host key must already be in the client's known-hosts file and authentication must not prompt. It logs tunnel diagnostics, restarts the client after `--reverse-ssh-retry-ms` when it exits, and stops the client with the helper.

```text
dsh-endpoint-helper --port 3082 --secret-file C:\dsh-endpoint\secret --reverse-ssh-host mac.local --reverse-ssh-remote-port 3082
```

Point the host configuration at `--reverse-ssh-remote-bind` and `--reverse-ssh-remote-port` (`127.0.0.1:3082` with the defaults above). The helper keeps serving its TLS-PSK listener inside the SSH tunnel; the tunnel changes only how the host reaches that listener.

### Verification

`scripts/verify-windows-endpoint.ts` is the endpoint acceptance driver. Run it from the repository checkout against a started helper; it exercises the process primitives, the filesystem and subprocess families, and the AppContainer profile operations over a real authenticated channel. The [Windows execution endpoint subsystem](../../../docs/subsystems/windows-endpoint.md#deployment) states the complete deployment sequence and the acceptance criteria this package serves.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

**One process, one listener, one helper per channel.** `startEndpointHelper` validates and binds the listener, then attaches `attachEndpointHelper({ channel, extensions: [createFileSystemExtension({ cwd }), createSubprocessExtension()] }, internals)` to every accepted channel. Each channel gets its own filesystem and subprocess extensions, so the local provider's locks, open text streams, and runtime fiber end when that channel closes. The helper disposes itself when its channel settles, and the process close disposes every helper, closes every channel, and closes the listener through the transport's own `close`, which is why a repeated close is a no-op that resolves.

**Peer address logging.** The TLS listener reports the peer socket before it invokes the connection callback, so the helper queues each `secureConnection` address and takes one for each accepted channel. The log lines are `connection accepted from <remoteAddress>` and `connection closed (<kind>)`, where the kind is `closed` for a local close or clean remote end and `failed` when the socket or framing ended the channel.

**Secret handling.** `loadOrCreateSecret` reads the file first: an existing file is trimmed and validated and never touched again. An absent file takes 32 bytes from `randomBytes`, writes `wx` so a file created by another process is not truncated, and then applies the platform restriction. Validation errors carry the file path, the character count, and the wrong-character range, never the value, because a secret in a log line or an error report is the one leak this deployment cannot undo.

**The ACL runner.** `restrictSecretFileAcl` takes an injectable runner so the Windows argument list is testable on any host, and an optional platform override so tests can simulate `win32` without the command. The default runner starts `icacls` without a shell and reports a spawn failure, a non-zero exit, and its standard error through `EndpointSecretError` with code `SECRET_ACL_FAILED`.

**The supervised task.** `renderServiceTaskXml` builds a time trigger that repeats every five minutes for one interactive-token account, with `MultipleInstancesPolicy` `IgnoreNew`, `StartWhenAvailable`, and no execution time limit. Its action argument line is quoted with `windowsCommandLine`, the platform's `CommandLineToArgvW` grammar, so a spaced path reaches the started process as one argument; the unit test round-trips the rendered line through the repository's splitter, which implements that grammar, and the acceptance run deployed under a directory with a space. Registration writes the XML as UTF-16 with a byte-order mark, because Task Scheduler reads the declared encoding literally, and removes the file after `schtasks` returns, including when the call fails.

**The bundle.** `tsdown.config.ts` builds `index` with the ordinary externals and builds `bin` with `noExternal: [/.*/]`, `external: ['koffi']`, and `inlineDynamicImports`, so the deployment copies one file. Koffi stays external because its native binary belongs to the machine that installs it; the deployment puts it beside `lib/bin.js`. `@vscode/ripgrep` also stays outside the bundle: [`src/ripgrep.ts`](src/ripgrep.ts) resolves it from the deployment directory with `createRequire`, so the platform binary comes from the npm install on the Windows machine rather than from the build host. The stage-3 decorators other workspace packages use are lowered by the same tsdown decorator plugin the repository build applies. The bin banner records the package name, version, and the Node engine range it was built against.

| File | Responsibility |
|---|---|
| [`src/index.ts`](src/index.ts) | `startEndpointHelper`, channel acceptance, helper attachment, close lifecycle |
| [`src/secret.ts`](src/secret.ts) | Default path, first-run generation, validation, ACL restriction |
| [`src/ripgrep.ts`](src/ripgrep.ts) | Packaged ripgrep lookup and the `PATH` entry spawned processes inherit |
| [`src/args.ts`](src/args.ts) | Command-line parsing, the typed usage error, and the help text |
| [`src/reverse-ssh.ts`](src/reverse-ssh.ts) | Reverse SSH argument construction, process logging, restart, and close |
| [`src/bin.ts`](src/bin.ts) | The executable entry: output lines, signal shutdown, exit codes |
| [`src/service.ts`](src/service.ts) | Scheduled-task XML, `schtasks` registration and deletion |
| `tests/` | Argument parsing, secret creation and reuse, simulated Windows ACLs, task registration through a stand-in `schtasks`, and a real ephemeral-port channel round trip |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Windows execution endpoint](../../../docs/subsystems/windows-endpoint.md) — the transport, primitives, shared connection, and the deployment section this package implements.
- [Windows execution endpoint decision](../../../.agents/notes/implemented/architecture/2026-12-09-windows-remote-execution-endpoint.md) — the four layers, the authentication decision, and the acceptance evidence.
- [Windows endpoint wire and primitives](../windows-endpoint/README.md) — the package this helper listens and dispatches through.
- [Endpoint filesystem](../fs-endpoint/README.md) — the provider whose helper-side extension this package attaches.
- [Endpoint connection](../endpoint/README.md) — the host-side connection service the secret is configured into.
- [PowerShell endpoint executor](../pwsh-endpoint/README.md) — the `ctx.shell` provider a deployment pairs with the filesystem provider.
- [Execution environment](../environment/README.md) — the existing one-file daemon bundle whose `noExternal` build this package follows.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **One static symmetric secret** — one secret authenticates both directions, has no forward secrecy, and rotates by deleting the file and updating the host configuration. A second host, per-host audit, or automated rotation moves the endpoint to mTLS.
- **No confinement** — the helper runs with the deploying account's authority and carries no sandbox primitive. Allowed roots fence model-supplied filesystem paths in the provider; a command the shell executor runs can still reach what that account can reach.
- **The Windows ACL is not portable** — copying the secret file to another account or machine does not carry the restriction. Run the helper once on the destination or apply `icacls` again.
- **Koffi is installed by hand** — the bundle starts without it, but the first `spawn` needs `node_modules/koffi` beside `lib/bin.js`; nothing in the helper installs or repairs it.
- **Ripgrep is installed by hand** — the helper only adds an npm-installed `@vscode/ripgrep` to the child `PATH`; without it remote searches must name `ripgrepPath` explicitly.
- **Loopback needs a tunnel** — the default bind has no certificate path, so reaching the helper from another machine requires host-side SSH port forwarding, the helper's reverse SSH tunnel, or an equivalent tunnel. There is no relay, discovery, or TLS fallback.
- **Supervision needs a logged-on account** — the registered task runs through an interactive token, so it starts only while the installing account is logged on and stops when that account logs off. There is no boot-time start and no start for another account, and the first start after a logon is not measured. A deployment that needs a helper before anyone logs on runs its own supervisor around `lib/bin.js`.
- **No configuration files or environment overrides** — every setting arrives as a command-line option, and `--secret-file` is used verbatim, so a shell-computed path must already be expanded.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
