---
description: "Browse backend of the directory picker that serves configured remote roots over a Windows execution endpoint."
kind: "package-reference"
---

# @deepseek-ai/dsh-directory-picker-endpoint

English | [中文](README.zh.md)

## Summary

Lets the in-app directory browser reach a Windows workspace: a path under a configured remote root is listed and created on the Windows machine through the endpoint's filesystem family, and every other path is served on this host. Mount it in place of the built-in browse backend when a deployment runs sessions in a remote workspace. Remote creation follows the built-in backend's rules: the parent is the directory the browser shows, the child is one path segment, and an existing child is reported as `directory-exists`.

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

Compose this provider with a host-level endpoint connection and the adaptive picker that names it as its browse backend. The in-page browser then lists both worlds, so the operator can add a remote workspace by choosing its directory instead of typing a path.

### When to choose it

Choose it when sessions run in a Windows workspace and the operator adds workspaces through the browser. Avoid it when every workspace is local: the built-in [`host-directory-picker-browse`](../../host/directory-picker-browse/README.md) serves that case without a connection. Compose it in place of the built-in backend rather than alongside it — a context mounts one `ctx.directoryPicker`.

### Minimal configuration

```yaml
- id: endpoint
  name: '@deepseek-ai/dsh-endpoint'
  config:
    host: 127.0.0.1
    port: 3082
    secret: <secret>
- id: directory-picker
  name: '@deepseek-ai/dsh-host-directory-picker-auto'
  config:
    kind: browse
    browseBackend:
      name: '@deepseek-ai/dsh-directory-picker-endpoint'
      config:
        remoteRoots:
          - 'C:\\projects'
```

| Field | Default | Meaning |
|---|---:|---|
| `remoteRoots` | required | Fully qualified Windows directories served over the endpoint; every listed or created remote target must stay under one |
| `maxEntries` | `1000` | Complete-result bound of one listing level, applied to remote and local listings alike |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-directory-picker-endpoint) is the exhaustive source for every accepted field and its JSDoc.

An empty `remoteRoots`, or a root that is not a fully qualified Windows directory, fails the plugin load rather than the first listing.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

### Design concept

The browse capability is answered for two worlds by one provider because the seam mounts one `ctx.directoryPicker` per context. A path is routed by spelling and root: a fully qualified Windows path under a configured root goes to the endpoint, everything else — including the omitted-path home listing — delegates to the built-in local primitives in [`dsh-host-directory-picker-browse`](../../host/directory-picker-browse/README.md).

### Main flow

`list` sends `fs.resolve` and then `fs.list` on the connection from `ctx.endpoint`. The resolved canonical target is refused unless it stays under a configured root, so a junction cannot leave the declared roots. Entries are filtered to `directory`, sorted by name, cut at `maxEntries`, and reported with `truncated` when more child directories exist. Breadcrumbs use the Windows path rules, so `C:\` remains the root crumb. `createDirectory` sends `fs.resolve` for the requested child, refuses a resolved target outside the canonical roots, and then sends `fs.mkdir`; the created path is that target's display path.

### Invariants and ownership

- Remote roots are deployment configuration: they are validated at load, never taken from a model or a wire value.
- The resolved target — not the requested spelling — decides whether a listing is remote, so a link cannot redirect a rooted path outside the roots.
- A caller abort surfaces its own reason; a connection or send failure maps to `directory-unreadable` for a listing and `directory-create-failed` for a creation, with the endpoint's message.
- Remote creation authorizes the resolved child against the canonical roots before `fs.mkdir`, reports `directory-exists` for an existing child, and reports an invalid name or an unresolvable root as `directory-create-failed`; local creation keeps the built-in backend's behavior and validation.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Endpoint connection](../endpoint/README.md) — the shared channel this provider reads through.
- [filesystem family](../fs-endpoint/README.md) — the wire operations and the allowed-roots fence.
- [directory-picker seam](../../host/directory-picker/README.md) — the capability this package implements.
- [built-in browse backend](../../host/directory-picker-browse/README.md) — the local primitives and the interaction it advertises.
- [Windows execution endpoint subsystem](../../../docs/subsystems/windows-endpoint.md) — the composition and its constraints.

-----

<a id="model-experience"></a>
## Model Experience

None, as the provider answers the operator's directory-picker seam and registers no prompt, schema, tool, or result.

#### KV Cache effect

No effect; the provider adds nothing to a model request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Symlinked remote directories are not followed.** A remote listing keeps `directory` entries only; a symlink row is omitted rather than probed on every listing.
- **A Windows path outside every root is not served.** It falls through to the local provider, whose fully-qualified fence refuses it on a POSIX host.
- **The listing is bounded, not streamed.** A level larger than `maxEntries` reports `truncated`; the missing rows are the name-sorted tail.
- **A lost answer leaves creation unconfirmed.** If the channel ends after `fs.mkdir` was sent, the directory may exist; the browser reports `cannot confirm creation of '…'`, and a retry reports `directory-exists` when it does.
- **Creation needs a helper that serves `fs.mkdir`.** A helper built before that operation answers with the endpoint's unsupported-request failure, which the browser reports as `directory-create-failed`.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The provider imports the wire schemas from the filesystem provider's public `wire` subpath instead of duplicating them, so a protocol change lands in one place. The listing bound and the local delegation are the same ones the built-in backend uses, which keeps the two browsers consistent for shared paths.

</details>
