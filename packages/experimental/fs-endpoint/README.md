---
description: "The ctx.fs provider for a remote Windows workspace: mounting it, naming the paths it may touch, attaching the helper side, and understanding its limits."
kind: "package-reference"
---

# @deepseek-ai/dsh-fs-endpoint

English | [中文](README.zh.md)

## Summary

`dsh-fs-endpoint` is the filesystem provider for a Windows machine that is not the harness host. Reads, writes, edits, patches, removals, and moves run on the machine that owns the files, over the shared channel owned by [`ctx.endpoint`](../endpoint/README.md), while the agent, the Session, and the model-facing tools stay on the host. It applies the local provider's target identity, atomic publication, version guards, and text rules, so a composition swaps providers without touching a tool or schema. A deployment names the roots the provider may touch; every resolved canonical target must stay under one of them.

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

Mount this provider when the workspace lives on a Windows machine reachable from the host and the model-facing file tools should work on that machine's files. It registers as `ctx.fs`, so `dsh-tool-fs`, `dsh-tool-fs-search` and every in-process consumer of the seam work over it unchanged. The wire family also carries one creation operation, `fs.mkdir`, used by the [in-app directory browser](../directory-picker-endpoint/README.md); the `ctx.fs` service surface has no creation method.

### When to choose it

Choose it together with [`dsh-endpoint`](../endpoint/README.md) and a Windows helper run by the deployment. Choose `dsh-fs-local` or `dsh-fs-sandbox` when the files belong on the harness host. There is no fallback between them: a composition mounts exactly one `ctx.fs` provider.

### Minimal configuration

```yaml
- id: endpoint
  name: '@deepseek-ai/dsh-endpoint'
  config:
    port: 7400
    secret: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
- id: files
  name: '@deepseek-ai/dsh-fs-endpoint'
  config:
    allowedRoots:
      - C:\projects\workspace
```

| Field | Default | Meaning |
|---|---|---|
| `allowedRoots` | required | Absolute Windows directories this provider may expose; at least one |
| `cwd` | first allowed root | Default directory relative paths resolve against; it must stay under an allowed root |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-fs-endpoint) is the exhaustive source for every accepted field and its JSDoc.

### Attaching the helper side

The deployment attaches the filesystem request family when it attaches the process primitives:

```text
const extension = createFileSystemExtension({ cwd: process.cwd() })
listenEndpointServer({
  secret,
  onConnection: channel => { attachEndpointHelper({ channel, extensions: [extension] }) },
})
```

`createFileSystemExtension` imports from `@deepseek-ai/dsh-fs-endpoint/helper`. One extension instance serves one authenticated channel and owns the local provider's locks and open text streams.

### Allowed roots

`resolve()` and `lstat()` obtain the canonical remote path from the helper before returning a target, and the provider denies a target that does not descend from an allowed root with `FS_SANDBOX_DENIED`. Every target-taking operation checks the same boundary again. Roots are canonicalized on the remote machine on first use, so a root configured as a junction still authorizes its real directory. `cwd` is checked at load against the configured roots; a relative or POSIX path, or a `cwd` outside every root, fails the plugin load instead of failing the first file operation.

The boundary fences model-supplied paths. The helper still runs with the connecting user's authority; kernel-grade isolation of remote code remains the separate Windows ACL sandbox work.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

### Design concept

The provider is the filesystem Service Provider for the `ctx.fs` seam whose execution world is a remote Windows machine. Small metadata travels as request/response frames; text and byte payloads travel as base64 in one frame, and whole-text streams are pulled one bounded chunk at a time. The helper runs the shipping local provider, so a remote write and a local write share publication, guard, and normalization rules. Sizes are bounded below the endpoint's control-frame limit, so an oversized payload is `FS_TOO_LARGE` rather than a broken connection.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: `EndpointFileSystem`, `Config`, allowed-root enforcement, request mapping |
| [`src/wire.ts`](src/wire.ts) | Filesystem request/response families, payload bounds, and base64 conversions |
| [`src/helper.ts`](src/helper.ts) | `createFileSystemExtension` and the local provider it runs |
| `tests/` | Provider mapping and boundaries, helper operations on a real directory, and a TLS round trip |

### Main flow

`resolve()` sends the path and working directory to the helper, receives the canonical target, and authorizes it. Every other operation re-checks the target key and sends its request over the shared session. Text streams open one remote iterator, pull chunks until `done`, and close it in a `finally`; provider disposal closes any stream still open. The family also carries `fs.mkdir`: the caller resolves and authorizes the child target, and the helper creates one non-recursive directory. An existing target is `FS_ALREADY_EXISTS`, a missing parent is `FS_NOT_FOUND`, a permission failure is `FS_PERMISSION_DENIED`, and any other failure is `FS_IO_ERROR`.

### Invariants and ownership

- A target's key is the canonical remote path. `processPath()` returns that path and `fileUrl()` encodes it with Windows rules whatever the host platform is.
- `contains()` compares canonical Windows paths case-insensitively and on path boundaries.
- Every mutation is authorized by its target before the request is sent; the provider does not rely on the helper for the boundary.
- `writeText` derives the LF-normalized new content from the caller's own text, so the helper returns only the previous basis.
- `done` is not part of this seam: every call settles or rejects with a filesystem failure.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Endpoint connection](../endpoint/README.md) — the shared channel this provider uses.
- [Windows execution endpoint](../windows-endpoint/README.md) — the frames, TLS channel, and helper primitives the extension runs over.
- [filesystem seam](../../fs/fs/README.md) — the provider contract this package implements.
- [local filesystem](../../fs/fs-local/README.md) — the provider whose publication, guard, and text rules the helper runs.
- [SSH filesystem](../../ssh/fs-ssh/README.md) — the POSIX remote counterpart.
- [Windows execution endpoint decision](../../../.agents/notes/implemented/architecture/2026-12-09-windows-remote-execution-endpoint.md) — the four layers and the file-tool acceptance evidence.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through the existing filesystem consumers: `dsh-tool-fs` and `dsh-tool-fs-search` render this provider's contents, diffs, versions, and failures exactly as they render a local run. The model-visible schema and result format are identical; only the machine that reads and writes the files differs.

#### KV Cache effect

No direct invalidation; the consumer tools own any request-prefix changes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **The whole-text bound is smaller than SSH's** — a whole-file read, edit, patch, or text write carries at most 4 MiB of UTF-8 text, and a move keeps its source and destination at 2 MiB. Larger files fail as `FS_TOO_LARGE`; `streamText` handles larger reads chunk by chunk. Exact-byte reads and writes carry at most 8 MiB; a whole-byte read bound narrows to that cap, and a larger byte window is rejected. The bounds keep one answer inside the endpoint's control frame.
- **A cancellation does not roll back a sent mutation** — the provider stops waiting and reports `FS_ABORTED`, but a write, edit, patch, delete, or move already on the wire may still complete remotely.
- **No sandbox mode** — the provider reports no `sandboxMode` and ignores a per-call sandbox policy. Allowed roots fence model-supplied paths; they are not a kernel sandbox.
- **No watch support** — the base provider's rejection applies; remote file watching needs a separate wire primitive.
- **A large directory listing fails rather than truncates** — a listing whose encoded entries exceed 8 MiB reports `FS_TOO_LARGE`.
- **Filesystem work runs inside the helper process** — it uses that process's account and environment; the credential scrub applies to spawned children, not to the helper itself.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Allowed roots are canonicalized through the same helper the operations use, so a deployment that renames or moves a root while the provider is loaded keeps authorizing the old canonical path until the plugin reloads. That matches the fixed connection geometry: roots are deployment configuration, not live settings.

</details>
