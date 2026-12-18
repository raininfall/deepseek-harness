---
description: "用于远端 Windows 机器的 PowerShell execor：选择、配置并排查通过 Windows 执行端点发送的命令。"
kind: "package-reference"
---

# @deepseek-ai/dsh-pwsh-endpoint

[English](README.md) | 中文

## 概述

`dsh-pwsh-endpoint` 是用于「不是 harness 宿主机」的 Windows 机器的 PowerShell executor。每条命令都在拥有文件与进程的机器上以全新的非交互 `pwsh -Command` 进程运行，而 agent、Session 与模型可见工具都留在宿主机。它是 `dsh-pwsh-local` 的远端孪生：argv、默认值与结果格式完全一致，因此组合层可以直接互换两者，而无需改动任何工具 schema。它的 `./sandbox` 入口孪生于 `dsh-pwsh-sandbox`，经 AppContainer provider 约束命令。共享认证通道属于 [`@deepseek-ai/dsh-endpoint`](../endpoint/README.zh.md)；帧与 helper 原语属于 [`@deepseek-ai/dsh-windows-endpoint`](../windows-endpoint/README.zh.md)。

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

当 agent 要运行的命令属于另一台 Windows 机器时挂载本 executor：harness 保留模型、Session 日志与工具定义，本 provider 把拼好的命令行发送到那里的 helper。它注册为 `ctx.shell`，因此模型可见的 `pwsh` 工具与所有进程内 seam 消费者都原样工作。

### 何时选择它

当 workspace 位于宿主机可达的 Windows 机器上、且那里有 helper 进程在运行时选择它。命令应当跑在 harness 宿主机自身时选择 `dsh-pwsh-local`。二者之间没有回退：一个组合只挂载一个 `ctx.shell` provider，同一个 context 内绝不混用。当远端命令不能以连接用户的完整文件权限运行时，选择下一节的 `./sandbox` 入口。

helper 归部署方所有：部署方用 256 位 secret 启动 `listenEndpointServer`，并对每条被接受的通道调用 `attachEndpointHelper`。部署方还挂载共享连接服务，由它拥有本 executor 使用的通道。本包只负责宿主机侧的命令执行。

### 最小配置

连接是另一个插件；执行预算可热更新，无需重新加载。

```yaml
- id: endpoint
  name: '@deepseek-ai/dsh-endpoint'
  config:
    host: 127.0.0.1
    port: 7400
    secret: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
- id: pwsh
  name: '@deepseek-ai/dsh-pwsh-endpoint'
  config:
    cwd: C:\projects\workspace
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `cwd` | 无——回退到宿主机进程目录，且该目录必须是 Windows 路径 | Windows 机器上的默认工作目录 |
| `timeoutMs` | `120,000` | 默认前台超时，毫秒 |
| `maxTimeoutMs` | `600,000` | 单次调用超时覆盖的上限 |
| `maxOutputBytes` | `64,000` | 每流内存输出上限；溢出写入宿主机临时文件 |
| `maxSpillBytes` | `67,108,864` | 每流完整输出 spill 上限 |
| `graceMs` | `3,000` | 进程结算后继续排空远端缓冲输出的时间上限 |
| `pwshPath` | `pwsh` | Windows 机器上的 PowerShell 可执行文件；不会远端探测 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-pwsh-endpoint)是全部字段及其 JSDoc 的权威来源。

<a id="confining-remote-commands"></a>
### 约束远端命令

当远端命令不能以连接用户的完整文件权限运行时，用 `@deepseek-ai/dsh-pwsh-endpoint/sandbox` 取代本包，并同时挂载 AppContainer sandbox provider 与 `@deepseek-ai/dsh-sandbox-policy`。带约束的 executor 原样继承本包的配置与进程机制，并要求这两个额外服务：它在拼命令行之前把 pwsh argv 交给 `ctx.sandbox` 包装，因此每条结果都携带 `sandbox: { mode, denied, enforcement }`，与本地的 `dsh-pwsh-sandbox` 一致。策略的 workspace root 变成该次调用在 Windows 机器上的工作目录——宿主机侧的根在那边不对应任何路径，会被丢弃。

```yaml
- id: endpoint
  name: '@deepseek-ai/dsh-endpoint'
  config:
    host: 127.0.0.1
    port: 7400
    secret: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
- id: sandbox
  name: '@deepseek-ai/dsh-windows-endpoint/sandbox'
  config:
    runnerCommand: ['node', 'C:\\dsh\\endpoint-helper\\lib\\bin.js']
    scratchRoot: 'C:\\dsh-scratch'
- id: sandbox-policy
  name: '@deepseek-ai/dsh-sandbox-policy'
  config:
    mode: read-only
    workspaceRoot: !!js process.cwd() # fallback for calls without a session cwd
- id: pwsh
  name: '@deepseek-ai/dsh-pwsh-endpoint/sandbox'
  config:
    cwd: C:\projects\workspace
```

`danger-full-access` 完全跳过 provider。runner 未能启动命令时会自报失败：打印一行 `dsh-appcontainer-run:` 并以 127 退出——此时受约束的前台调用抛出 `SANDBOX_UNAVAILABLE`，后台进程携带 `runnerFailed`，绝不会出现静默的无约束运行。被 helper 拒绝的 spawn 保持本 executor 的结算——备注写入标准错误、`result()` reject——因为在 Windows 上「工作目录不存在」与「runner 程序不存在」到达宿主机时都是同一句 `spawn <program> ENOENT`，无法据此把拒绝归因给 runner。

### 运行命令

与本地 executor 一样先 resolve 再 execute；非零退出、超时、取消都会带描述地 resolve，只有基础设施失败才 reject。`executionLocation` 为 `remote`，因此 shell 工具结果携带 `location: 'remote'`，Session UI 在已结束的行上标记远程；受限入口的结果还携带该行显示的沙箱模式。

```text
const execution = await ctx.shell.execute(ctx.shell.resolve({ command: 'Get-ChildItem' }))
const result = await execution.result()
if (result.timedOut) console.log('timed out after', result.timeoutMs)
```

命令字符串作为 `-Command` 的单个参数传递，与本地完全一致：PowerShell 自己解析文本，中间没有 shell 层。宿主机拼出完整命令行，helper 用平台分词规则把它拆回参数表，因此子进程收到的正是宿主机引号所表达的参数。每条命令都先固定 UTF-8 输出，并以 `NO_COLOR=1 PAGER=cat GIT_PAGER=cat` 运行，调用方的显式条目与受管理的 `DSH_*` 事实随后叠加。

准备阶段只在宿主机进行且快速失败：在产生任何进程之前，provider 要求一个远端机器无需知道宿主机目录即可解析的工作目录——形如 `C:\work` 的盘符路径或 UNC 共享。相对路径或 POSIX 路径会以 `ENDPOINT_WORKDIR` 拒绝调用，而不是悄悄跑到别处。

deadline 在 spawn 往返之前启动，因此准备期间或往返期间的到期会返回一个已结算、无输出的 `timedOut` handle。进程发布前触发的调用方 `AbortSignal` 会让调用 reject；发布之后触发则发送 `kill`，并把结算的进程分类为 `aborted`。两种分类都取首个原因：退出前竞速的超时与取消只报告先触发的那一个。

### 后台进程

用 `onExpiry: 'none'` 解析并 await `execute` 即可在后台运行；此时不 arm 任何 deadline。`readOutput()` 把流增量合并为一次消费式读取，stderr 收在 `[stderr]` 小节下；`kill()` 请求终止整棵进程树；`done` 在 helper 报告结果后结算，且永不 reject。job id、归属、轮询与通知属于通用 `ctx.jobs` 运行时。

连接中断会把此前承载的每个进程结算为 `killed`，并在标准错误末尾追加一条与阶段无关的说明；远端机器的 kill-on-close Job 会终止整棵树，kill 请求没来得及发出也不要紧。之后的新命令会建立新连接并启动新进程——丢失的命令绝不重放。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部细节——点击展开</summary>

### 设计概念

本 provider 是 `ctx.shell` seam 的 PowerShell Service Provider，其执行世界是一台远端 Windows 机器。它负责所有 pwsh 相关部分——命令默认值与上限、argv 与编码前导、deadline 融合与首因分类、面向模型的终端环境、消费式输出合并——而线上原语、请求/响应关联、helper 的拉取缓冲与 kill-on-close Job Object 属于端点包。输出被持续拉入宿主机侧有界、带 spill 的 collector，这与本地 executor 一致：调用方不读时字节继续累积，内存不超过上限，spill 文件在自己的上限内保留完整流。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：`PwshEndpointExecutor`、`Config`、deadline 接线、共享连接的使用 |
| [`src/sandbox.ts`](src/sandbox.ts) | 带约束的 `ctx.shell` provider：`SandboxPwshEndpointExecutor`、包装、结算事实 |
| [`src/config.ts`](src/config.ts) | schema 无法表达的配置取值范围，在命令运行前检查 |
| [`src/process.ts`](src/process.ts) | 单个已发布执行：输出泵、结算、`readOutput`、`result` |
| [`src/command-line.ts`](src/command-line.ts) | Windows 参数引号与共享的 PowerShell 调用 |
| `tests/` | 脚本化 helper 行为、真实 helper 端到端套件、本地 executor 一致性 |

### 主流程

一次调用经过四步。`resolve()` 从配置填充 `workdir`、`timeoutMs`、`stdoutMaxBytes`，并对单次覆盖值封顶。准备阶段拒绝远端机器无法解析的工作目录，并把调用拼成一条带引号的命令行——`pwsh -NoLogo -NoProfile -NonInteractive -Command <编码前导 + 命令>`。provider 向 `ctx.endpoint` 索取共享通道，然后发送 `spawn`；答复会发布 handle。此后该 handle 持续拉取两条输出流直到结束，helper 用独立的 exit 帧报告已结算的进程。

调用在 argv 级的接缝处拼装——`argv()`、`executeArgv()` 与 `onProcessSettled()`——`./sandbox` 入口正是消费这个接缝。带约束的 executor 把普通 argv 连同本次调用的策略交给 `ctx.sandbox.confine`，改为拼接包装后的 argv，并在结算的 handle 与其 `result()` 投影上盖下模式、完整度、拒绝与 runner 失败事实。

被拒绝的 spawn 把 handle 结算为 `killed`，只 reject 它的 `result()` 投影——这正是 seam 的基础设施失败情形；`spawn failed: …` 说明会成为消费式读取和偏移读取器共同看到的标准错误。deadline 之后才到达的 spawn 答复会被杀掉，因此命令绝不可能在没有宿主机报告的情况下于远端启动。

### 不变量与归属

- deadline 在宿主机侧，覆盖 spawn 往返；helper 从不 arm 超时。
- 首因分类归宿主机所有，即便 exit 帧可以携带标志：seam 保证 `timedOut` 与 `aborted` 互斥，而这只有融合后的 deadline 能决定。
- `done` 永不 reject。它在退出结果与排空输出之后结算，并受 `graceMs` 约束，使永不结束的流无法拖住拆除流程。
- handle 身份按连接隔离。共享服务绝不复用已结算的通道，本 provider 也绝不在新通道上重放任何进程、拉取或响应。
- helper 以连接用户的权限运行。文件系统 provider 用它的 allowed roots 限制模型提供的路径；命令仍能触达连接用户可达的一切，约束不在协议里，而在 host 侧改写参数表。helper 会从继承的环境里清洗掉形似凭据的名字与 `DSH_*` 名字，而显式 `env` 条目仍会到达命令。

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [端点连接](../endpoint/README.zh.md) — 本 executor 使用的共享通道。
- [Windows 执行端点](../windows-endpoint/README.zh.md) — 本 executor 驱动的帧、PSK 通道与 helper 原语。
- [端点文件系统](../fs-endpoint/README.zh.md) — 面向同一远端 workspace 的 `ctx.fs` provider。
- [pwsh-local](../../shell/pwsh-local/README.zh.md) — 本 provider 逐调用镜像的本地 executor。
- [pwsh-sandbox](../../shell/pwsh-sandbox/README.zh.md) — `./sandbox` 入口逐调用镜像的本地带约束 executor。
- [AppContainer sandbox provider](../windows-endpoint/README.zh.md) — `./sandbox` 入口消费的 `ctx.sandbox` provider。
- [shell seam](../../shell/shell/README.zh.md) — 本 provider 实现的 executor 契约。
- [tool-pwsh](../../shell/tool-pwsh/README.zh.md) — 架在本 executor 上的模型可见 `pwsh` 工具。
- [Windows 执行端点决策](../../../.agents/notes/implemented/architecture/2026-12-09-windows-remote-execution-endpoint.zh.md) — 本 provider 补全的四层模型与决策。

-----

<a id="model-experience"></a>
## 模型体验

间接地通过 `dsh-tool-pwsh` 体现：它渲染本 executor 的有界 stdout/stderr 尾部、后台进程增量（经由通用 job 运行时）、spill 文件路径与基础设施失败。模型可见的 schema 与结果格式与本地运行完全相同；只有执行命令的机器不同。

#### KV Cache effect

没有直接影响；任何请求前缀变化由上述消费者负责。

## 已知限制与延后项

<a id="known-limitations-and-deferred-work"></a>

- **文件系统 provider 是独立插件** — 当文件工具也应操作同一台远端机器时，把 [`dsh-fs-endpoint`](../fs-endpoint/README.zh.md) 与本 executor 一起挂载。没有它，组合进来的 `tool-fs` 读写宿主机，而 `pwsh` 在远端运行。
- **会话 workspace 必须是 Windows 路径** — `tool-pwsh` 把会话 workspace 作为 `workdir` 传入，并用宿主机自己的路径规则解析模型给出的相对路径，因此 workspace 是宿主机路径的组合会让每条命令都以 `ENDPOINT_WORKDIR` 失败。请把 workspace 指向远端机器。
- **helper 是独立的包** — 本包只发布宿主机一侧；Windows 机器运行 [`dsh-endpoint-helper`](../endpoint-helper/README.zh.md)，由它提供进程原语与各请求族，嵌入进程也可以用 `listenEndpointServer` 与 `attachEndpointHelper` 启动同一个 helper。
- **不带 sandbox 的入口无约束** — 命令以连接用户的 Windows 权限运行；要约束它们就挂载 [`./sandbox`](#confining-remote-commands) 并使用 AppContainer provider。命令也没有工作目录白名单，因此该入口下即便文件系统 provider 的 allowed roots 限制了文件工具，命令仍能触达该用户可达的一切。
- **约束只覆盖文件效应** — AppContainer runner 授予 workspace 与 scratch 访问；网络出口、注册表写入，以及命令启动前 shell 需要的读取仍取决于 profile 的内置授权，与该 provider 记录的限制一致。
- **环境清洗只按名字匹配** — helper 与本地 subprocess 服务一样，从命令继承的环境里清洗掉形似凭据的名字和所有 `DSH_*` 名字，因此以无关名字保存的密钥仍会到达命令，而显式 `env` 条目总是保留。
- **被拒绝的 spawn 会 reject 前台结果** — 与本地 seam 一致，`result()` reject 而 `done` resolve；`spawn failed: …` 是读取路径唯一能看到的故事。
- **永不结束的流会丢掉自己的尾部** — 退出后的排空受 `graceMs` 约束。某个存活进程（例如 Microsoft Store PowerShell 的 breakaway 子进程）握住输出管道，代价是该流剩余尾部，而不是结算本身。
- **商店版 PowerShell 不保证整棵树被终止** — Microsoft Store（MSIX）版 PowerShell 7 的子进程运行在它自己的 breakaway Job 下，因此杀 handle 只结束 `pwsh`，不结束它启动的进程。当终止必须覆盖孙进程时，把 `pwshPath` 指向 Windows PowerShell 5.1 或 MSI/WinGet 版 PowerShell 7；已在验收机上实测（商店版 7.7.0 留下子进程，5.1.26100 一并结束）。
- **没有常驻 shell 或 PTY** — 每次调用都启动全新的 `pwsh -Command`；交互式终端需要 terminal seam 和另一套线上原语。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

端点 helper 的 `spawn` 请求把环境条目叠加在 helper 自身环境之上，而不是替换它，因此宿主机只发送自己负责的覆盖项；完整替换会丢掉 `PATH`、`SystemRoot` 以及 `pwsh` 启动所需的其他一切。

</details>
