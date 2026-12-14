---
description: "远端 Windows workspace 的 ctx.subprocess provider：如何挂载、在那里运行批处理进程，以及这条通道不能承载什么。"
kind: "package-reference"
---

# @deepseek-ai/dsh-subprocess-endpoint

[English](README.md) | 中文

## 概述

`dsh-subprocess-endpoint` 是用于「不是 harness 宿主机」的 Windows 机器的 `ctx.subprocess` provider。批处理进程——文件系统搜索工具、格式化器、仓库操作——都在拥有文件的机器上启动，经由 [`ctx.endpoint`](../endpoint/README.zh.md) 拥有的共享通道，而 agent、Session 与模型可见工具都留在宿主机。可执行文件查找与 shell 选择事实同样来自那台机器，因此没有任何东西是从 harness 宿主机推断出来的。

这条通道在 spawn 时写入一次标准输入，没有终端原语，因此需要向运行中的进程写入的交互式协议会被直接拒绝，而不是放任它挂住。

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

当进程属于一台可由宿主机访问的 Windows 机器时，挂载本 provider。它以 `ctx.subprocess` 注册，因此该 seam 的每个进程内消费者——包括 `dsh-tool-fs-search`——都会在那台机器上原样 spawn。

### 何时选择它

与 [`dsh-endpoint`](../endpoint/README.zh.md)、[`dsh-fs-endpoint`](../fs-endpoint/README.zh.md) 以及由部署方运行的 Windows helper 一起选择它。当进程属于 harness 宿主机时选择 `subprocess-local`。两者之间没有回退：一个组合只挂载一个 `ctx.subprocess` provider。

### 最小配置

```yaml
- id: endpoint
  name: '@deepseek-ai/dsh-endpoint'
  config:
    port: 7400
    secret: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
- id: processes
  name: '@deepseek-ai/dsh-subprocess-endpoint'
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `graceMs` | `3,000` | 进程结算后仍由 helper 缓冲的输出排空上限；存活进程继续握住的管道只会损失该流的尾部，不影响结算 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-subprocess-endpoint)是每个可用字段及其 JSDoc 的完整来源。

### 接入 helper 侧

部署方在挂载进程原语时一并挂载 subprocess 事实族。本包自带的 helper 进程同时挂载文件系统族与 subprocess 族：

```text
import { createSubprocessExtension } from '@deepseek-ai/dsh-subprocess-endpoint/helper'
listenEndpointServer({
  secret,
  onConnection: channel => {
    attachEndpointHelper({ channel, extensions: [createSubprocessExtension()] })
  },
})
```

`createSubprocessExtension` 从 `@deepseek-ai/dsh-subprocess-endpoint/helper` 导入。它用那台机器的 `PATH` 与 `PATHEXT` 回答可执行文件查找，并报告其平台；请求之间不保留状态。

### 在远端机器上指定 ripgrep

`glob` 与 `grep` 通常运行打包的 ripgrep 二进制，其路径属于 harness 宿主机。当进程在别处运行时，组合用 [`dsh-tool-fs-search`](../../fs/tool-fs-search/README.zh.md) 的 `ripgrepPath` 指定那台机器的可执行文件，本 provider 会在自己的执行世界中解析它之后再 spawn。

<a id="understand-the-implementation"></a>
## 理解实现

### 通道承载的 stdio

标准输出与标准错误是拉取式的：collect 流进入一个有界、可落盘的收集器，调用方不读时也持续接收；pipe 流只在消费者索取时拉取，因此停止读取的消费者会阻塞进程，而不会让宿主机内存增长。inherit 流被重新发射到 harness 宿主机自己的流上，因为 helper 没有可以透传的描述符。

标准输入是批处理形态。`'ignore'` 关闭它，`{ data }` 写入一次后关闭，`'pipe'` 会被拒绝：线上没有运行时写入原语，因此需要它的调用方会收到类型化的 `SUBPROCESS_SPAWN_FAILED`，而不是一个卡在无人可喂的管道上的进程。独立的 `control` 通道同样被拒绝。

### 进程生命周期

终止与结算遵循线上语义。`terminate` 发送 `kill`，helper 终止持有进程树的 Job；exit 帧是结果，不是错误。若连接在 exit 之前结束，该进程的 `done` 以 `ENDPOINT_CLOSED` 拒绝，`waitForExit` 也以同样方式报告无法观测的范围：helper 的 kill-on-close Job 已终止该树，而重放 spawn 会第二次运行命令。

进程被终止时仍在途的 spawn 往返会在下一个检查点被取消，helper 之后发布的 handle 会被杀掉，以免它在无人知晓的情况下运行。

### 源码地图

- `src/index.ts` —— provider、配置校验、可执行文件与环境事实，以及清理。
- `src/process.ts` —— 一个存活进程：流泵、pipe reader、退出分类与断连。
- `src/wire.ts` —— `subprocess.*` 请求族的 schema。
- `src/helper.ts` —— helper 侧的事实族：可执行文件查找与平台事实。

<a id="further-exploration"></a>
## 延伸阅读

- [`dsh-windows-endpoint`](../windows-endpoint/README.zh.md) —— 本 provider 使用的帧、PSK 通道与进程原语。
- [`dsh-endpoint`](../endpoint/README.zh.md) —— 共享的已认证连接。
- [`dsh-fs-endpoint`](../fs-endpoint/README.zh.md) —— 同一台机器上的文件系统 provider。

<a id="model-experience"></a>
## 模型体验

间接地，经由通过 `ctx.subprocess` spawn 的消费者：`dsh-tool-fs-search` 会渲染本 provider 收集的 stdout/stderr 尾部及其失败文本，模型可见的 schema 与结果格式不变。

#### KV Cache 影响

不会直接失效；具名消费者拥有任何请求前缀变化。

## 已知限制与延后项

<a id="known-limitations-and-deferred-work"></a>

- **没有交互式标准输入或终端** —— 线上只在 spawn 时写入一次标准输入，没有 `write-stdin` 或终端原语，因此 LSP server、常驻 shell 与 `spawnTerminal` 都不受支持；`terminalEnvironment` 仍会报告 helper 的平台，因为消费者会在分配之前读取它。
- **helper 的环境就是子进程的基础环境** —— 条目会覆盖它，`null` 会移除某个名字。helper 与 `subprocess-local` 一样，会从继承的环境里清洗掉形似凭据的名字和 `DSH_*` 名字；以无关名字保存的密钥，或调用方显式传入的密钥，仍会被子进程看到。
- **Store 版 PowerShell 不在 Windows Job 收容内** —— Microsoft Store（MSIX）版 PowerShell 7 会在自己的 breakaway Job 下启动子进程，因此杀 handle 只结束 `pwsh`，不结束它启动的东西；任何启动它的命令都受此影响。
- **永不结束的流会丢失尾部** —— exit 之后的排空受 `graceMs` 约束，被放弃的拉取会一直挂在该通道上直到连接关闭。
- **可执行文件查找读取 helper 的账号** —— 搜索使用 helper 的 `PATH` 与 `PATHEXT`（叠加显式覆盖项），因此只有在其他账号环境下才能访问的命令找不到。
- **没有限制** —— 命令以连接用户的身份运行；`dsh-fs-endpoint` 的 allowed roots 约束文件工具，不约束进程。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

provider 用与 `dsh-windows-endpoint` 中的切分器同一套规则拼出命令行，因此宿主机的参数向量会原样到达子进程。引号由这里负责而不是 helper，因为 helper 负责切分，而只有按同一套规则拼出的行才能被正确切分。

</details>
