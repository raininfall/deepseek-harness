---
description: "Windows 执行端点的帧编解码、PSK 认证 TLS 通道，以及 helper 侧执行原语（spawn、read-stream、kill）。"
kind: "package-library"
---

# @deepseek-ai/dsh-windows-endpoint

[English](README.md) | 中文

## 概述

本包在 harness host 与 Windows 机器上的 helper 进程之间承载执行原语。它编码 `[type][length][body]` 帧，运行预共享密钥 TLS 1.2 通道，维护 host 侧会话，并实现 helper 侧的 `spawn`、`read-stream` 与 `kill`：每个进程一个 kill-on-close Job Object，每条输出流一个独立且有界的 reader，拉取式输出与天然背压，每个结算的进程一帧 exit。扩展请求族共享这条通道；`./sandbox` 入口提供 AppContainer 的 `ctx.sandbox` provider。连接归 [`dsh-endpoint`](../endpoint/README.zh.md) 所有；[`dsh-pwsh-endpoint`](../pwsh-endpoint/README.zh.md) 与 [`dsh-fs-endpoint`](../fs-endpoint/README.zh.md) 是架在这套线上的 provider。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

### 何时使用

在实现或评审 Windows 执行端点时使用本包：Windows 机器上的 helper 进程监听，host 连接，双方交换帧。它是 provider 包之下的传输与 helper 原语层，不是组合挂载的一层；没有 `cordis.yml` 行指向它，filesystem、subprocess 与 shell 的 seam 仍归各 provider。

### 入口

helper 用写成 64 个十六进制字符的 256 位密钥监听，并把原语挂到每条被接受的通道上；host 用同一密钥连接。

```text
helper:  const server = await listenEndpointServer({
           secret,
           onConnection: channel => { attachEndpointHelper({ channel }) },
         })
host:    const channel = await connectEndpointChannel({ host, port, secret, timeoutMs })
both:    channel.onFrame(listener); await channel.send({ type: 'request', payload })
```

格式错误的密钥在任何 socket 建立前抛出错误码为 `INVALID_SECRET` 的 `EndpointTransportError`；密钥不匹配、PSK 身份不同，或客户端不带预共享密钥，都会使 TLS 握手失败，并以错误码 `HANDSHAKE` 报告。双方都通过 `channel.closed` 读取通道停止的原因。

### 原语

每个请求携带 host 分配的 `id`，响应回显它。

| 请求 | 回复 |
|---|---|
| `{ id, op: 'spawn', commandLine, cwd?, env?, stdin? }` | 带新 `handle` 的 response，或 `SPAWN_FAILED` |
| `{ id, op: 'read-stream', handle, stream, maxBytes }` | 一帧 `stream`，带 `eof` 时表示该流结束 |
| `{ id, op: 'kill', handle }` | 一次确认；随后收到 `exit` 帧 |

结算的进程以 `exit` 帧到达，携带 `{ handle, code?, signal? }`，绝不用 response 报错。`spawn` 写入一次 `stdin` 即关闭，没有流式输入原语。`read-stream` 对未知 handle 等失败用 response 帧回复，因此成功的拉取总是 stream 帧。helper 先从自身环境中清洗掉形似凭据的名字和所有 `DSH_*` 名字，`spawn` 的条目再叠加其上——同名条目替换继承值，未出现的名字保持继承——因此 host 只发送自己负责的覆盖项，凭据只有调用方显式转发时才会到达命令。 `EndpointHelperOptions.env` 决定继承的环境基座，默认为 helper 自身的 `process.env`；打包的 helper 传入把已安装 ripgrep 目录放进 `PATH` 的那个环境，因此它启动的每个 shell 都能解析裸 `rg`。

```text
host → helper: { id: 1, op: 'spawn', commandLine: 'pwsh -NoProfile -NonInteractive -Command "Write-Output hi"' }
helper → host: { id: 1, ok: true, handle: 1 }
host → helper: { id: 2, op: 'read-stream', handle: 1, stream: 1, maxBytes: 1048576 }
helper → host: stream frame { handle: 1, stream: stdout, eof: false, payload: "hi\r\n" }
helper → host: stream frame { handle: 1, stream: stdout, eof: true, payload: "" }
helper → host: exit frame { handle: 1, code: 0 }
```

**AppContainer profile。** `appcontainer-profile.ensure` 与 `appcontainer-profile.release` 扩展请求按会话管理一个 Windows AppContainer profile：`{ id, op, sessionKey }` 创建或接管由会话键命名的 profile，并回复 `{ profile: { name, sid } }`；`release` 删除它并回复 `{ released }`。helper 在启动时清扫带 `dsh-ac-` 前缀的 profile，并在通道关闭时释放该通道准备的 profile。失败使用 `AppContainerProfileError`，其 code 指明失败的操作。

**AppContainer confinement。** `@deepseek-ai/dsh-windows-endpoint/sandbox` 导出 `AppContainerFileSystemSandbox`，它是给命令经由 Windows 端点执行的组合使用的 `ctx.sandbox` provider。它的 `confine` 用 `appcontainer-profile.ensure` 准备调用会话的 profile，然后返回参数表：以 helper 的私有首参 `--appcontainer-runner` 模式启动端点 helper，依次传入 `--profile-name`、`--profile-sid`、`--workspace`、`--mode`、`--scratch`、`--` 与被包装的参数表。`runnerCommand` 配置为启动已复制 helper bundle 的 Windows 参数前缀（provider 自己追加 runner 标志），`scratchRoot` 配置为一个已存在的 Windows 目录。runner 在 `workspace-write` 下为 workspace 与 scratch 授予 profile SID Modify，在 `read-only` 下授予读执行，准备位于 scratch 内的 `LOCALAPPDATA`，并以 `EXTENDED_STARTUPINFO_PRESENT` 与 `PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES` 调用 `CreateProcessW` 启动子进程。runner 侧失败打印 `dsh-appcontainer-run: <detail>` 并以 127 退出；子进程绝不会在无约束状态下启动。hosts 文件等系统路径依赖其既有的 ALL APPLICATION PACKAGES 读取 ACE。Windows 进程约束会忽略额外可写根，网络出口与注册表写入不在模式词表范围内。带约束的 shell 在 workspace 是盘符根目录直接子目录时从该目录启动并解析相对路径；嵌套 workspace 需要为中间祖先目录授予读取与遍历权限，见下文的限制。runner 从 helper 自身的环境启动子进程，helper 前置到 `PATH` 的打包 ripgrep 目录因此可在容器内解析，前提是该目录同时带有可继承到文件的读执行授权。runner 会把已验证的 workspace 授权记录在 profile 的 scratch 目录中；后续一次运行在回读仍显示该 SID 时跳过会传播的 `icacls` 授权。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内幕——点击展开</summary>

一条 TLS 1.2 连接承载整个会话：四种帧、一条组帧规则，没有第二条控制通道。`PSK-AES256-GCM-SHA384` 是唯一允许的密码套件，因此没有密钥的 peer 既无法协商证书路径，也无法协商更弱的记录层；共享密钥就是全部身份模型。

解码器在缓冲帧体之前，按帧类型校验声明的帧体长度：request、response 与 exit 的帧体上限为 16 MiB，stream 帧为一个 6 字节输出头加 1 MiB 负载。控制帧体比进程原语所需更大，以便一条文件系统请求或应答放进一个帧；各 provider 把每个文件负载限制在该上限之下。被拒绝的字节块会让解码器作废；通道随之失败，而不是在猜测的偏移处重新同步。

`send` 按调用顺序串行写入并等待 socket 背压，因此一条大的 stdout 帧或一阵帧突发都不会在线上交错。监听器抛出的异常会以该错误使通道失败；一条通道只会结算为 `closed` 或 `failed`，绝不同时两者，且任何帧都不会在另一条连接上重放。

**spawn。** host 发送完整命令行。helper 用 `CommandLineToArgvW` 的规则切分它——引号前的反斜杠串折半并决定该引号是字面量，带引号参数中的 `""` 表示一个字面引号——再用得到的参数表启动可执行文件。之所以在这里切分而不是原样透传，是因为 Node 的 Windows spawn 会不加引号地追加可执行文件 token；可执行路径含空格时原样传递会被切成两段。helper 每个进程创建一个设置了 `KILL_ON_JOB_CLOSE` 的匿名 Job Object，把启动的进程放进该 Job，然后才发布 handle。标准输入写入一次并关闭；请求不带标准输入时该描述符保持缺失。

**输出。** stdout 与 stderr 各有自己的 reader，把数据填进 1 MiB 缓冲；缓冲满了就停止读取操作系统管道。因此向 stderr 写入的进程不会阻塞正在等待 stdout 的 host，而停止拉取的 host 会阻塞进程，而不是让 helper 内存增长。`read-stream` 从缓冲拉取并释放容量，背压就是操作系统管道的背压，与本地子进程完全一致。

**kill 与结算。** `kill` 终止 Job 并确认；进程随后结算，`exit` 帧随之到达。进程自行退出时，helper 也终止 Job，使命令留下的任何进程都无法继续占用输出管道，然后报告退出码。关闭通道——或 helper 进程本身丢失——会关闭所有 Job handle，`KILL_ON_JOB_CLOSE` 在没有任何 kill 请求、没有重放的情况下终止每棵进程树。

handle 由 helper 分配，只在其产生的连接上有意义。结算后的 handle 在被抽干的缓冲仍可读，直到连接结束；没有释放原语。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [Windows 执行端点决策](../../../.agents/notes/implemented/architecture/2026-12-09-windows-remote-execution-endpoint.zh.md)——四层模型、transport 与 executor 决策，以及本包服务的验收证据。
- [端点连接](../endpoint/README.zh.md)——host 侧 provider 使用的共享连接服务。
- [PowerShell 端点 executor](../pwsh-endpoint/README.zh.md)——从 host 驱动这套线的 `ctx.shell` provider。
- [端点文件系统](../fs-endpoint/README.zh.md)——用文件系统请求扩展这套线的 `ctx.fs` provider。
- [Windows 执行端点决策](../../../.agents/notes/implemented/architecture/2026-12-09-windows-remote-execution-endpoint.zh.md)——考虑过的备选方案与静态预共享密钥的风险。
- [Win32 进程库](../../subprocess/win32-process/README.zh.md)——仓库共享的 sandbox 与普通进程运行器 Win32 绑定；本包的 Job 调用单独绑定，以保持 helper 自包含。
- [POSIX SSH provider](../../ssh/README.zh.md)——本传输层将要服务的既有远端 provider 家族。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **本包不含任何请求族**——线上通过扩展承载它们，各 provider 包各自拥有：[`dsh-fs-endpoint`](../fs-endpoint/README.zh.md) 提供 `fs.*`，[`dsh-subprocess-endpoint`](../subprocess-endpoint/README.zh.md) 提供 `subprocess.*` 并基于这些原语提供 `ctx.subprocess`。
- **商店版 PowerShell 的子进程逃出 Job**——Microsoft Store（MSIX）版 PowerShell 7 运行在应用模型自己的 breakaway Job 下，其子进程会离开端点 Job：杀 handle 会结束 `pwsh`，但不会结束 `pwsh` 启动的进程。MSI/WinGet 版 PowerShell 7 或 Windows PowerShell 5.1 能保证整棵树被收容。已在验收机上用 Node 26.13.0 实测：商店版 PowerShell 7.7.0 在父进程正常退出与杀 handle 之后都留下了 `ping` 子进程，而 Windows PowerShell 5.1.26100 会一并结束。该延期与设计记录的 confinement 风险一致。
- **Job 分配发生在进程创建之后**——进程先启动，helper 随后把它放进 Job；该窗口内创建的子孙进程会留在 Job 之外，从而躲过 kill。仓库的普通 Windows 运行器用挂起创建消除了这个窗口；要做到同样效果，helper 需要在内部使用 `CreateProcess` 及其管道，而不是 Node 的 spawn。实践上进程启动远长于这次分配。
- **命令行被切分而非原样透传**——helper 应用 `CommandLineToArgvW` 规则，并让 Node 重新给每个参数加引号，因为 Node 的 Windows spawn 无法重现可执行路径含空格的原样命令行。引号仍归 host：同一个参数表到达子进程。会检查原始 `GetCommandLineW` 文本的程序看到的是规范化形式。
- **单 host、静态对称密钥**——一个对称密钥双向认证双方，没有前向保密，轮换靠修改 helper 文件与 host 配置。第二个 host、按 host 审计或轮换需求会把端点升级为 mTLS。
- **需要显式挂载带约束的 executor 入口**——[`dsh-pwsh-endpoint/sandbox`](../pwsh-endpoint/README.zh.md#confining-remote-commands) 会挂载本 provider 并包装每条命令的参数表；不带的 `dsh-pwsh-endpoint` 入口仍以连接用户身份启动命令。`pnpm run verify:windows-endpoint --runner-command <argv>` 会针对在线 helper 运行带约束的路径。
- **AppContainer 文件约束的边界**——只应用 workspace、每 profile scratch 目录与 hosts 文件读取授权。网络出口与注册表写入不受约束；shell 在命令运行前需要的读取若没有 ACE 覆盖，会表现为不透明的启动失败；helper 删除 profile 时不会撤销 profile SID 的目录授权。当 workspace 的祖先目录没有容器授权时，受约束的 PowerShell 会把 `InitializeDefaultDrives` 启动诊断写到标准错误；executor 原样转发这一行。
- **祖先目录授权适用于嵌套 workspace 与非系统可执行文件**——容器没有缺省遍历权。直接位于盘符根目录下的 workspace 会在该目录启动，仅凭 runner 的 workspace 授权就能解析相对路径与 `cmd /c`；位于未授权中间祖先目录之下的 workspace 会把 PowerShell 的位置解析到 `C:\` 并使相对路径失败，在每个这样的祖先目录上授予一条仅目录的读取与遍历 ACE 即可恢复（`icacls <ancestor> /grant "*S-1-15-2-1:(RX)"`，即 ALL APPLICATION PACKAGES，所有 profile 共用它，因此不需要按会话授权或清理）。盘符根目录本身不需要授权。PATH 查找遵循同一规则，且写入的条款很关键：仅目录的 `(RX)` 能让 PATH 查到文件，启动却以 `Access is denied` 失败，因为文件本身没有继承到权限；`(OI)(RX)` 才会把读执行放到文件上。验收机实测：打包 ripgrep 目录上的 `(OI)(RX)` 耗时 61 ms，受约束的 shell 随后就能运行 `rg`；仅目录的授权能解析 `Get-Command rg` 却让启动失败。复制进已授权 workspace 的可执行文件在那里仍然不可运行。祖先授权应放在部署期而非每会话：同一台机器上，浅层目录的一次 `icacls` 授权耗时 49-169 ms，而 `C:\projects` 即使不传播也要约 200 秒，`Set-Acl` 写一条规则开销相同。runner 会把已验证的 workspace 授权记录在 profile 的 scratch 目录中；在 `C:\projects` 这样的大目录上首次授权仍需数分钟。
- **不重连、不重放**——连接丢失会结算它承载的每个进程。恢复是 provider 的职责，因为重放一次 `spawn` 会再启动一个进程。
- **Job ABI 面向 64 位 Windows**——扩展限制记录与 handle 宽度覆盖仓库当前的 Windows 目标；另一种指针宽度需要重新评审绑定表。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
