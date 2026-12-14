---
description: "远端 Windows workspace 的 ctx.fs provider：如何挂载、声明它可访问的路径、接入 helper 侧，以及理解它的限制。"
kind: "package-reference"
---

# @deepseek-ai/dsh-fs-endpoint

[English](README.md) | 中文

## 概述

`dsh-fs-endpoint` 是用于「不是 harness 宿主机」的 Windows 机器的文件系统 provider。读取、写入、编辑、打补丁、删除与移动都在拥有文件的机器上运行，经由 [`ctx.endpoint`](../endpoint/README.zh.md) 拥有的共享通道，而 agent、Session 与模型可见工具都留在宿主机。它沿用本地 provider 的 target 身份、原子发布、版本守卫与文本规则，因此组合层互换 provider 时无需改动工具或 schema。部署方声明 provider 可访问的根目录；每个解析出的规范 target 都必须位于其中之一之下。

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

当 workspace 位于宿主机可达的 Windows 机器上、且模型可见的文件工具应当操作该机器的文件时挂载本 provider。它注册为 `ctx.fs`，因此 `dsh-tool-fs`、`dsh-tool-fs-search` 以及所有进程内的 seam 消费者都原样工作。请求族还承载一项目录创建操作 `fs.mkdir`，供[应用内目录浏览器](../directory-picker-endpoint/README.zh.md)使用；`ctx.fs` 服务本身不提供创建方法。

### 何时选择它

当 workspace 位于宿主机可达的 Windows 机器上、且模型可见的文件工具应当操作该机器的文件时，把它与 [`dsh-endpoint`](../endpoint/README.zh.md) 以及部署方运行的 Windows helper 一起选择。当文件属于 harness 宿主机时选择 `dsh-fs-local` 或 `dsh-fs-sandbox`。二者之间没有回退：一个组合只挂载一个 `ctx.fs` provider。

### 最小配置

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

| 字段 | 默认值 | 含义 |
|---|---|---|
| `allowedRoots` | 必填 | 本 provider 可暴露的绝对 Windows 目录；至少一个 |
| `cwd` | 第一个 allowed root | 相对路径解析所用的默认目录；它必须位于某个 allowed root 之下 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-fs-endpoint)是每个可接受字段及其 JSDoc 的完整来源。

### 接入 helper 侧

部署方在接入进程原语的同时接入文件系统请求族：

```text
const extension = createFileSystemExtension({ cwd: process.cwd() })
listenEndpointServer({
  secret,
  onConnection: channel => { attachEndpointHelper({ channel, extensions: [extension] }) },
})
```

`createFileSystemExtension` 从 `@deepseek-ai/dsh-fs-endpoint/helper` 导入。一个 extension 实例服务于一条认证通道，并拥有本地 provider 的锁与已打开的文本流。

### Allowed roots

`resolve()` 与 `lstat()` 在返回 target 之前先向 helper 取得远端规范路径；provider 以 `FS_SANDBOX_DENIED` 拒绝不位于任何 allowed root 之下的 target。每个接收 target 的操作都会再次检查同一边界。Root 在首次使用时于远端机器上规范化，因此以 junction 形式配置的 root 仍会授权其真实目录。`cwd` 在加载时对照配置的 root 检查；相对路径、POSIX 路径或位于所有 root 之外的 `cwd` 会让插件加载失败，而不是让第一次文件操作失败。

该边界限制模型提供的路径。helper 仍以连接用户的权限运行；远端代码的内核级隔离属于另外的 Windows ACL 沙箱工作。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部细节——点击展开</summary>

### 设计理念

本 provider 是 `ctx.fs` seam 的 filesystem Service Provider，其执行世界是一台远端 Windows 机器。小型元数据作为 request/response 帧传输；文本与字节负载以 base64 放在一个帧里；整文本流按一次一个受限 chunk 拉取。helper 运行仓库中发布用的本地 provider，因此远端写入与本地写入共享发布、守卫与规范化规则。尺寸被限制在端点的控制帧上限以下，因此过大的负载是 `FS_TOO_LARGE`，而不是断开的连接。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：`EndpointFileSystem`、`Config`、allowed root 执行、请求映射 |
| [`src/wire.ts`](src/wire.ts) | 文件系统请求/响应族、负载上限与 base64 转换 |
| [`src/helper.ts`](src/helper.ts) | `createFileSystemExtension` 及其运行的本地 provider |
| `tests/` | provider 映射与边界、真实目录上的 helper 操作，以及一次 TLS 往返 |

### 主流程

`resolve()` 把路径与工作目录发给 helper，取得规范 target 并授权它。其余每个操作都会再次检查 target key，并在共享会话上发送请求。文本流打开一个远端迭代器，拉取 chunk 直到 `done`，并在 `finally` 中关闭；provider 销毁时会关闭仍然打开的任何流。请求族还承载 `fs.mkdir`：调用方解析并授权子 target，helper 以非递归方式创建一个目录。target 已存在时报告 `FS_ALREADY_EXISTS`，父目录缺失时报告 `FS_NOT_FOUND`，权限失败报告 `FS_PERMISSION_DENIED`，其他失败报告 `FS_IO_ERROR`。

### 不变量与归属

- target 的 key 是远端规范路径。`processPath()` 返回该路径，`fileUrl()` 无论宿主机平台为何都按 Windows 规则编码它。
- `contains()` 以不区分大小写、按路径边界的方式比较规范 Windows 路径。
- 每个变更在发送请求之前先由 target 授权；provider 不依赖 helper 执行该边界。
- `writeText` 从调用者自己的文本推导 LF 规范化后的新内容，因此 helper 只返回旧内容基准。
- `done` 不属于本 seam：每次调用都以文件系统结果或失败结算。

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [端点连接](../endpoint/README.zh.md) —— 本 provider 使用的共享通道。
- [Windows 执行端点](../windows-endpoint/README.zh.md) —— extension 所运行的帧、TLS 通道与 helper 原语。
- [文件系统 seam](../../fs/fs/README.zh.md) —— 本包实现的 provider 契约。
- [本地文件系统](../../fs/fs-local/README.zh.md) —— helper 运行的、定义发布、守卫与文本规则的 provider。
- [SSH 文件系统](../../ssh/fs-ssh/README.zh.md) —— POSIX 侧的远端对照实现。
- [Windows 执行端点决策](../../../.agents/notes/implemented/architecture/2026-12-09-windows-remote-execution-endpoint.zh.md) —— 四层模型与文件工具验收证据。

-----

<a id="model-experience"></a>
## 模型体验

间接地经由既有文件系统消费者：`dsh-tool-fs` 与 `dsh-tool-fs-search` 渲染本 provider 的内容、diff、版本与失败，方式与渲染本地运行完全一致。模型可见的 schema 与结果格式相同；只有读写文件的机器不同。

#### KV Cache 影响

不直接导致缓存失效；消费者工具拥有任何请求前缀变化。

## 已知限制与延后项

<a id="known-limitations-and-deferred-work"></a>

- **整文本上限小于 SSH** —— 整文件读取、编辑、补丁或文本写入最多承载 4 MiB UTF-8 文本，移动的源与目标各自保持在 2 MiB。更大的文件以 `FS_TOO_LARGE` 失败；`streamText` 按 chunk 处理更大的读取。精确字节读写最多承载 8 MiB；整字节读取的上限会被收窄到该值，更大的字节窗口会被拒绝。这些上限让单个应答保持在端点的控制帧之内。
- **取消不会回滚已发送的变更** —— provider 停止等待并报告 `FS_ABORTED`，但已经上线的写入、编辑、补丁、删除或移动仍可能在远端完成。
- **没有沙箱模式** —— provider 不报告 `sandboxMode`，也忽略每次调用的沙箱策略。Allowed roots 限制模型提供的路径；它们不是内核沙箱。
- **不支持 watch** —— 适用基类的拒绝行为；远端文件监听需要单独的线上原语。
- **过大的目录列表直接失败而非截断** —— 编码后条目超过 8 MiB 的列表报告 `FS_TOO_LARGE`。
- **helper 的本地 provider 继承 helper 的环境** —— 端点以连接用户的身份运行，且不会清理 helper 自身的环境。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>面向维护者的工作上下文——点击展开</summary>

Allowed roots 通过与操作相同的 helper 规范化，因此在 provider 加载期间重命名或移动 root 的部署会一直授权旧的规范路径，直到插件重新加载。这与固定的连接几何一致：root 是部署配置，不是热更新设置。

</details>
