---
description: "目录选择器的 browse 后端：通过 Windows 执行端点服务配置的远端根目录。"
kind: "package-reference"
---

# @deepseek-ai/dsh-directory-picker-endpoint

[English](README.md) | 中文

## 概述

让应用内目录浏览器到达 Windows 工作空间：位于已配置远端根下的路径通过端点的文件系统族在 Windows 机器上列目录与新建目录，其余路径在宿主上服务。当部署在远端工作空间中运行会话时，用它替换内置 browse 后端。远端新建沿用内置后端的规则：父目录是浏览器当前显示的目录，子项是单个路径段，已存在的子项报告 `directory-exists`。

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

把本 provider 与宿主级端点连接、以及把它命名为 browse 后端的自适应选择器组合。应用内浏览器因此同时列出两个世界，操作者可以通过选择目录来添加远端工作空间，而不是输入路径。

### 何时选择它

当会话运行在 Windows 工作空间、且操作者通过浏览器添加工作空间时选择它。所有工作空间都在本地时不要用它：内置的 [`host-directory-picker-browse`](../../host/directory-picker-browse/README.zh.md) 无需连接即可服务该场景。用它替换内置后端，而不是与其并存——一个上下文只挂一个 `ctx.directoryPicker`。

### 最小配置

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

| 字段 | 默认值 | 含义 |
|---|---:|---|
| `remoteRoots` | 必填 | 通过端点服务的 Windows 绝对目录；每个列目录或新建的远端 target 都必须位于其中之一 |
| `maxEntries` | `1000` | 单层完整结果的界，远端与本地列目录同样适用 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-directory-picker-endpoint)是所有受支持字段及其 JSDoc 的完整来源。

`remoteRoots` 为空，或某个根不是 Windows 绝对目录时，插件加载即失败，而不是等到第一次列目录。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部细节——点击展开</summary>

### 设计概念

一个 provider 为两个世界回答 browse capability，因为每个上下文只挂一个 `ctx.directoryPicker`。路径按写法与根路由：位于已配置根下的 Windows 绝对路径走端点，其余（包括省略路径时的 home 列目录）委托给 [`dsh-host-directory-picker-browse`](../../host/directory-picker-browse/README.zh.md) 的内置本地原语。

### 主流程

`list` 在 `ctx.endpoint` 的连接上先发 `fs.resolve` 再发 `fs.list`。解析出的规范目标若不在配置根下就会被拒绝，因此 junction 无法离开声明的根。条目过滤为 `directory`、按名称排序、在 `maxEntries` 处截断，还有更多子目录时报告 `truncated`。面包屑按 Windows 路径规则计算，使 `C:\` 保持为根 crumb。`createDirectory` 先为请求的子项发送 `fs.resolve`，拒绝解析到规范根之外的目标，再发送 `fs.mkdir`；返回的创建路径就是该目标的显示路径。

### 不变量与归属

- 远端根是部署配置：加载时校验，绝不取自模型或线上值。
- 判定远端的是解析后的目标而不是请求的写法，因此链接无法把带根的路径重定向到根外。
- 调用方 abort 时抛出其自身原因；连接或发送失败在列目录时映射为 `directory-unreadable`，在新建时映射为 `directory-create-failed`，并带上端点的消息。
- 远端新建在 `fs.mkdir` 之前用规范根授权解析出的子项，已存在的子项报告 `directory-exists`，无效名称或无法解析的 root 报告 `directory-create-failed`；本地新建保持内置后端的校验与行为。

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [端点连接](../endpoint/README.zh.md) —— 本 provider 读取所用的共享通道。
- [文件系统族](../fs-endpoint/README.zh.md) —— 线操作与 allowed-roots 围栏。
- [目录选择器 seam](../../host/directory-picker/README.zh.md) —— 本包实现的 capability。
- [内置 browse 后端](../../host/directory-picker-browse/README.zh.md) —— 本地原语与它通告的交互。
- [Windows 执行端点子系统](../../../docs/subsystems/windows-endpoint.zh.md) —— 组合方式与约束。

-----

<a id="model-experience"></a>
## 模型体验

无，因为本 provider 只回答操作者的目录选择器 seam，不注册任何 prompt、schema、工具或结果。

#### KV Cache 影响

无影响；本 provider 不向模型请求添加任何内容。

## 已知限制与延后项

<a id="known-limitations-and-deferred-work"></a>

- **不跟随远端符号链接目录。** 远端列目录只保留 `directory` 条目；符号链接行会被略过，而不是在每次列目录时探测。
- **不在任何根下的 Windows 路径不被服务。** 它会落到本地 provider，在 POSIX 宿主上被其绝对路径围栏拒绝。
- **列目录是有界的，不是流式的。** 超过 `maxEntries` 的层报告 `truncated`；缺失的行是名称排序的尾部。
- **应答丢失时新建结果未确认。** 如果 `fs.mkdir` 发出后通道结束，目录可能已经存在；浏览器会报告 `cannot confirm creation of '…'`，重试时若已存在则报告 `directory-exists`。
- **新建需要支持 `fs.mkdir` 的 helper。** 早于该操作的 helper 会以端点的 unsupported-request 失败作答，浏览器将其报告为 `directory-create-failed`。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作背景——点击展开</summary>

本 provider 从文件系统 provider 的公开 `wire` 子路径导入线 schema，而不是复制它们，因此协议变更只需落在一处。列目录的界与本地委托和内置后端相同，使两个浏览器对共享路径保持一致。

</details>
