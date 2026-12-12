---
description: "Windows 执行端点的 ctx.endpoint 共享连接服务：配置、通道复用、连接丢失后的替换，以及销毁。"
kind: "package-reference"
---

# @deepseek-ai/dsh-endpoint

[English](README.md) | 中文

## 概述

`dsh-endpoint` 拥有 Harness 宿主机与一个 Windows 执行端点之间的唯一认证通道。面向同一远端 workspace 的 PowerShell executor 与文件系统 provider 都通过 `ctx.endpoint` 连接，而不是各自打开通道，因此一个 TLS 会话服务于所有进程与文件操作。该服务首次使用时打开通道，在并发调用者之间共享，通道结束后为后续工作替换它，并在插件卸载时关闭它。它从不重放丢失通道承载过的工作。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延后项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

把本服务与至少一个在该端点执行世界中工作的 provider 一起挂载：用于 `ctx.shell` 的 [`dsh-pwsh-endpoint`](../pwsh-endpoint/README.zh.md)，或用于 `ctx.fs` 的 [`dsh-fs-endpoint`](../fs-endpoint/README.zh.md)。这些 provider 声明 `inject = ['endpoint']`，因此组合层把连接行列在它们之前，且在销毁期间该服务比它们更晚退出。

### 最小配置

对端地址、secret 与握手期限在插件生命周期内固定。

```yaml
- id: endpoint
  name: '@deepseek-ai/dsh-endpoint'
  config:
    host: 127.0.0.1
    port: 7400
    secret: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `host` | `127.0.0.1` | Windows helper 监听的地址 |
| `port` | 必填 | helper 监听的 TCP 端口 |
| `secret` | 必填 | 256 位预共享密钥，写作 64 个十六进制字符 |
| `connectTimeoutMs` | `10,000` | TLS 握手期限；它不约束握手之后的任何工作 |

### 连接生命周期

第一个 provider 操作会打开通道。并发调用者共享这一次尝试，后续调用者共享已打开的通道，结束的通道会从服务中移除，并在下一次工作需要时被替换。销毁会关闭通道；远端机器上 kill-on-close 的 Job Object 随后终止该通道承载过的每一棵进程树。

失败或已结束的通道绝不复用。每个 provider 自行结算自己的工作——进程结算为 `killed`，文件系统调用结算为 `FS_IO_ERROR`——后续工作在新连接上开始，而不是重放一个可能已经生效的请求。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部细节——点击展开</summary>

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `EndpointConnection`、`Config`、惰性打开、共享尝试、替换与销毁 |
| [`src/config.ts`](src/config.ts) | schema 无法表达的取值范围，在插件加载时检查 |
| `tests/` | 共享通道行为、丢失后的替换、销毁，以及加载期校验 |

### 主流程

`connect()` 返回已打开的通道、正在打开它的尝试，或一条全新的认证通道。`open()` 用配置的 secret 与端点 transport 的握手期限完成认证，然后接纳该会话。若通道打开期间服务已被销毁，它会关闭该通道并报告 `ENDPOINT_CLOSED`，而不是接纳它。

### 不变量与归属

- 一个 context 一条通道。provider 从不自行打开通道，也从不关闭共享通道。
- 握手失败只抛给需要该连接的调用者；没有调用者等待的尝试不会变成未处理的 rejection。
- 销毁是幂等的，并以 `ENDPOINT_CLOSED` 拒绝后续连接。
- 服务只拥有连接几何。执行预算与路径边界仍归属于解析它们的 provider。

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [Windows 执行端点](../windows-endpoint/README.zh.md) —— 消费者发送原语所依赖的帧、TLS 通道与会话。
- [PowerShell 端点 executor](../pwsh-endpoint/README.zh.md) —— 共享此连接的 `ctx.shell` provider。
- [端点文件系统](../fs-endpoint/README.zh.md) —— 共享此连接并对路径设限的 `ctx.fs` provider。
- [Windows 执行端点决策](../../../.agents/notes/implemented/architecture/2026-12-09-windows-remote-execution-endpoint.zh.md) —— 本服务落实的四层模型与决策。

-----

<a id="model-experience"></a>
## 模型体验

无，因为本服务传输私有 provider 操作，模型可见的所有工具与结果归各 provider 所有。

#### KV Cache 影响

不直接导致缓存失效；命名消费者拥有任何请求前缀变化。

## 已知限制与延后项

<a id="known-limitations-and-deferred-work"></a>

- **单一静态预共享密钥** —— secret 双向认证，没有前向保密，轮换需要同时修改 helper 文件与本配置。第二个 host、按 host 审计或轮换需求会推动端点升级为 mTLS。
- **无重连与重放** —— 丢失的通道会为后续工作替换，但它承载过的任何工作都不会重放。远端结果未知的操作是否重做由调用者决定。
- **无隔离** —— 通道不携带沙箱原语；它以连接用户的身份运行。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>面向维护者的工作上下文——点击展开</summary>

本服务刻意不把通道作为自有资源暴露给 provider。自行卸载时关闭共享通道的 provider 会破坏仍在使用的另一个 provider，因此销毁归本服务所有，provider 只结算或替换自己的工作。

</details>
