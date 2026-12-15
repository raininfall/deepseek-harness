# Agent Note: Windows 远程执行端点

Status: implemented

[English](2026-12-09-windows-remote-execution-endpoint.md) | 中文

## 问题

[POSIX SSH 提供方](2026-09-11-posix-ssh-runtime.zh.md)把 Harness 连到远端 POSIX helper，但其部署要求两端都是 Linux 或 macOS，打包也不提供 Windows 支持。文件和进程都在 Windows 机器上的 agent，若不把整个 Harness 搬过去就无法访问它们。这些提供方所实现的 seam——`ctx.fs`、`ctx.subprocess`、`ctx.shell`——是 transport 无关的，已经能把 Bash、PTY 和 LSP 一起搬动；被绑死 POSIX 的只有 transport。

## 决策

Windows 执行端点由同一组 seam 之下的姊妹提供方家族提供。一个长驻的 Node helper 跑在 Windows 机器上，在单条 TLS socket 上讲一套 transport 无关的执行原语协议；Harness 保留模型传输、Session 存储和面向模型的工具。它扩展而不是取代 POSIX 实现：复用 seam，但不复用 OpenSSH transport。

### 在 Harness 中的位置

seam 已经把执行与 agent 分开：`ctx.fs`、`ctx.subprocess` 与 `ctx.shell` 是 transport 无关的服务契约，[`dsh-ssh`](../../../../packages/ssh/ssh/README.zh.md) 在 OpenSSH 之上实现它们，使宿主运行模型、Session 日志与模型可见工具，而 POSIX helper 提供文件与进程。文件系统与 subprocess provider 共享同一个执行世界，因此把它们指向远端沙箱会一并搬动 Bash、PTY 与 LSP，无需分叉 provider。被绑死 POSIX 的只有 transport，这正是本端点切入的地方。

四层把边界说明白：模型可见工具（`bash`、`pwsh`、`grep`、文件工具）的 schema 由工具层固定，与机器无关；seam 是 transport 无关的契约；执行原语协议才是真正过线的东西；transport 是那条 TLS 通道。本端点替换 transport 与原语协议，seam 契约与工具 schema 保持不变。唯一例外是 `pwsh` 工具按 Session 目录的方言解析相对 `workdir`，Windows 语义一节有说明。

这个分层纠正了早先「通信 + 统一 tool call」两部分式方案的四点。tool call 不上线：它是循环与工具实现之间的进程内契约，schema 必须稳定且对本地与远端完全一致，序列化它等于把模型 schema 冻进线协议。OS 差异靠选 executor（POSIX 用 `bash -c`、Windows 用 `pwsh -Command`）抹平，而不是在一侧模拟另一侧的 shell。统一的 `grep`/ripgrep 界面是单个工具的实现细节，不是协议层。真正的空白是 transport，本决策补的就是它。

挂载 Session 界面与绑定 endpoint 是两个独立操作，因此运行在 Windows endpoint 上的 Session 会保留本地工具：在宿主机执行的 `Bash`、`subprocess-local`、`shell-local`、`terminal`、`process`、`git`、`worktree` 仍与端点工具并列挂载。这是明确写下的决策，不是组合的意外：用户的 Mac 与端点属同一信任域，端点是便利路径而非安全边界，且本地工具正是远端 Session 仍能读取自己仓库的原因。其后果是端点 Session 也能在宿主机上写入——这与宿主 Session 本有的触达范围相同——真正的边界只能来自 confinement 设计，而不是删掉工具。

### 范围决策

**Transport：长驻 Node helper + TLS-over-TCP，而不是 Windows OpenSSH。** OpenSSH 能免费带认证，但 POSIX helper 的 Unix-socket 转发加逐流 TLS 在 Windows 上没有等价实现，而一个普通的 TLS 监听器更容易部署。helper 与 host 平台无关。

**Executor：pwsh。** host 拼好 `pwsh -NoLogo -NoProfile -NonInteractive -Command "<cmd>"`——等价于 `bash-local` 拼 `bash -c`——并发送完整命令行。helper 在启动前按 `CommandLineToArgvW` 规则切分该行：Node 的 Windows spawn 会不加引号地追加可执行文件 token，含空格的程序路径无法原样传递。引号仍归 host，因为同一个参数表到达子进程。`cmd` 延后。

**Confinement 延后——这是现实风险，不是中性观察。** 线上没有 `confine` 原语，端点的 `pwsh` executor 只透传请求里的 sandbox policy 而不执行它。远端 executor 以连接用户的完整 token 运行：每一次远端写入、每一个远端进程，只受该 Windows 账户可达范围的限制。

**认证：PSK 走 `node:tls` 的 `pskCallback`。** helper 首跑生成 256-bit secret 并写入 ACL 收紧的私有文件；用户把它放进 host 配置字段，对应 POSIX helper 的 deployment-owned `helperHash`。不匹配即 TLS 握手失败，无未认证降级。复用仓库已证明的 [SSH 流安全选项](../../../../packages/ssh/ssh/src/stream-security.ts)。

### 线上协议

单条 TLS 连接承载带长度前缀的类型化帧：

```text
[type:1B][len:4B BE][body: len bytes]
```

| type | body |
|---|---|
| `0 request` / `1 response` | JSON 控制帧，至多 16 MiB；文件原语的单体负载也走这里 |
| `2 stream` | 二进制 `[handle:4B][stream:1B][flags:1B][payload]`；stream `1`=stdout，`2`=stderr，flags bit0=eof，payload 至多 1 MiB |
| `3 exit` | JSON `{ handle, code?, signal?, timedOut?, aborted? }` |

三个进程原语加一个事件：

- `spawn` `{ commandLine, cwd?, env?, stdin?: base64|null }` → `{ handle }` 或 error。`stdin` 写一次即关闭；值缺失时描述符保持缺失而不是给一条空管道，符合 seam 的[无交互输入词汇](../../../../packages/shell/shell/README.zh.md#known-limitations-and-deferred-work)；没有单独的 `write-stdin` 原语。进程加入 kill-on-close job object，因此 transport 丢失或 `kill` 会终止整棵树。`env` 中值为 `null` 的条目会移除继承来的名字——Windows 上不区分大小写——于是 seam 的环境 tombstone 契约在线上成立，而不是被 JSON 序列化丢掉。子进程环境从 helper 自身环境出发，并先清洗掉形似凭据的名字与 `DSH_*` 名字——与本地每次 spawn 的清洗一致；显式条目在该清洗之后叠加，因此调用方只有刻意为之才会转发凭据。
- `read-stream` `{ handle, stream: 1|2, maxBytes }` → 以 eof 结束的 stream 帧。拉取模型：helper 把每条 OS 管道泵进有界逐流缓冲——每流一个 reader，二者不会互相死锁——`read-stream` 从缓冲拉取、释放容量。
- `kill` `{ handle }` → ack；helper 随后发 `exit`。

`ctx.endpoint` 服务拥有这条唯一的认证通道。PowerShell executor、文件系统 provider 与 subprocess provider 共享它，而不是各自开一条；通道结束会为后续工作重新打开。

扩展在同一条通道上承载其余请求族，经 helper 的 extension 点分派。`fs.resolve`、`fs.lstat`、`fs.stat`、`fs.list`、`fs.readText`、`fs.readBytes`、`fs.readRange`、`fs.streamOpen`/`fs.streamNext`/`fs.streamClose`、`fs.write`、`fs.writeBytes`、`fs.edit`、`fs.patch`、`fs.delete`、`fs.move` 与 `fs.mkdir` 是其中之一；文本与字节负载以 base64 传输，整文本读取按 chunk 拉取。helper 运行仓库的本地文件系统 provider，因此发布、版本守卫与文本规则与本地运行一致；`fs.mkdir` 是例外，它用 `node:fs/promises.mkdir` 在目录浏览器 provider 已授权的 target 上按每个请求创建一个目录，非递归，target 已存在时报告 `FS_ALREADY_EXISTS`。部署方声明 allowed roots；对于 `ctx.fs` 操作，`dsh-fs-endpoint` 在拥有文件的机器上解析规范 target，并在每个操作前后以 `FS_SANDBOX_DENIED` 拒绝所有 root 之外的 target。目录浏览器 provider 在发送 `fs.mkdir` 之前按同一组 root 授权，并把 root 之外的 target 报告为 `directory-create-failed`。

第二个族服务进程 seam 的其余事实：`subprocess.resolve-executable` 用 helper 的 `PATH` 与 `PATHEXT` 解析裸名字，并把绝对路径校验为可执行文件；`subprocess.environment` 回报该执行世界的平台与默认 shell。[`dsh-subprocess-endpoint`](../../../../packages/experimental/subprocess-endpoint/README.zh.md) 经它们为批处理进程提供 `ctx.subprocess`，于是通过 seam spawn 的消费者就在它所读的文件旁边运行。[`dsh-tool-fs-search`](../../../../packages/fs/tool-fs-search/README.zh.md) 通过其 `ripgrepPath` 配置触达 helper 旁边安装的 ripgrep：helper 把该包加入 spawn 进程的 `PATH`，因此 `rg` 可以解析，绝对路径仍可覆盖它。

不变量：transport 丢失即进程消亡（kill-on-close job，不重连、不重放）；`exit` 是结果，不是 response 错误；deadline 由 host 侧 arm；一个 context 一条共享连接；allowed roots 在 provider 侧执行，不在 helper。

### Handle 生命周期

`execute(spec)` 解析命令行并校验 cwd 作为准备——失败在发布前 reject——发布 handle，然后异步发送 `spawn`。`spawn` 错误把 handle 结算为 `killed`，并在 stderr 留下 "spawn failed" 说明而不是 reject；spawn 往返未回、deadline 先到则结算 `timedOut`。

`result()` 循环 `read-stream` 拉两流到 eof，超预算 spill；`exit` 按 code / timedOut / aborted 分类结果。`readOutput()` 是一次 `read-stream` 拉取——消费式、不回读的 cursor。`kill()` 发送 `kill`。`done` 在 `exit` 时结算且永不 reject；provider 拒绝或断连把进程结算为 `killed`，并在 stderr 留下与阶段无关的说明。

subprocess provider 具备 seam 定义的对应形态：`spawn` 发布 handle，collect 流进入有界收集器，pipe 流由消费者拉取；连接在 exit 之前结束则 `done` 以 provider 的 closed-channel 失败 reject，因为该进程范围已无法观测。

### 端点归一化的 Windows 语义

实现过程中浮现两个事实。Microsoft Store（MSIX）版 PowerShell 7 运行在应用模型自己的 breakaway Job 下，其子进程不进入端点的 kill-on-close Job，杀 handle 只结束 `pwsh` 本身；而 MSI/WinGet 版或 Windows PowerShell 5.1 能收容整棵树。Node 的 Windows spawn 无法原样传递含空格的程序路径，因此 helper 借助平台的分词规则还原 host 的引号。

Session 的工作目录就是远端 workspace 路径，因此凡是校验或比较 Session 目录的地方都接受两种写法的绝对路径：会话 header、working-directory 服务、持久化读取器与 sandbox 策略。把宿主路径拼到该目录上的消费者按该拼写选择路径运算：agent 指令加载器的 `.git` 向上查找与项目 skill 发现在任何宿主上都使用 Windows 规则，并通过组合的 `ctx.fs` 读取。`permission-presets` 同样拒绝没有 `sandboxMode` 的 shell provider，因此省略约束的部署也省略该行。

`pwsh` 模型工具解析相对 `workdir` 时使用 Session 目录的路径方言，而不是宿主的：Windows 会话目录（远端 workspace）在任何宿主机上都用 Windows 规则解析，而两种方言下的绝对路径都原样透传。没有这一点，POSIX 宿主会把 `C:\work` 当成相对段拼接，把 Windows 会话里的 `sub` 变成宿主分隔符路径。

## 考虑过的备选方案

**用 Windows OpenSSH 作 transport。** Windows 自带 OpenSSH 服务端，但 POSIX helper 的 socket 转发和逐流 TLS-PSK 无法移植，仍需单通道上另建应用协议。TLS 监听器保留一套 transport 无关协议，而不是两套 OpenSSH 专用协议。

**mTLS 客户端 + 服务端证书。** 分离身份、支持有效期、按 host 审计、有前向保密，但配给——生成证书、共享 CA、分发、续签——超出「单 host 单 helper」的部署范围。PSK 复用 SSH stream 已用的同一 `pskCallback` 机制；第二个 host、按 host 审计或轮换需求是升级触发条件。

**推送 stream 帧。** helper 随到随推契合 spill 文件设想，但需要 host 侧缓冲和流控。拉取带来天然背压，直接映射到消费式 `readOutput()` cursor；helper 的逐流缓冲消除了死锁风险。

**单独的 `write-stdin` 原语。** seam 在 spawn 时写一次 stdin 即关闭，无运行时喂入通道。该操作无当前消费者，属于未来 PTY/terminal 端点。

**模拟统一的 bash 或 grep 界面。** 否决：seam 已通过选 executor（POSIX 用 `bash`、Windows 用 `pwsh`）抹平 OS 差异，而不是模拟；`rg` 配 `grep` 兜底是单个工具的实现细节，不是协议层。

## 后果

PSK 对称且静态：一个 secret 双向认证、无前向保密、单授权 host、轮换靠手动。这是单 host 部署接受的取舍；第二个 host、按 host 审计或轮换需求出现时触发升 mTLS。

Confinement 延后，这是端点最尖锐的一面：allowed roots 约束模型提供的 `ctx.fs` 路径，但远端 shell 执行的命令能触达连接账户可达的一切，而且端点工具的结果不会告诉读者这条命令未经约束。设计方向是在 `confine` seam 上提供一个 AppContainer 提供方——复用本地 shell executor 已在调用的 `sandbox.confine(argv, policy, signal)`——并以真实探测为前置分阶段构建。[Windows ACL 受限令牌沙箱](../feature/2026-08-08-windows-acl-restricted-token-sandbox.zh.md)是它必须协调的前置事实：那条已上线的路径刻意选了写受限令牌而非 AppContainer，因为 AppContainer 令牌没有环境读取权限，子进程读的每个路径都要预先授权；远端命令场景恰好反转了这个前提（授权 workspace 读写、拒绝其余）。2026-12-15 在验收机上的一次探测已确定这两个悬而未决的问题：受支持的 attribute-list 启动路线能在 helper 自身的非提权进程上下文中把进程启动进一个新建 profile；该子进程只在其 SID 被授权处可写，它派生的孙进程仍被拒绝；这些授权就是本地 NTFS 普通 ACL，因为 `setup-nfs.ps1` 是把 Windows 上的 workspace 导出给 Mac，而不是在这里挂载网络共享。尚未构建的是提供方本身：它必须预先授权 shell 启动前就要读取的文件，并去掉受限 PowerShell 写到 stdout 的那行启动噪声。若在其他部署中按 profile 约束确实不可用，退路是给 helper 一个专用的低权限账户——按账户约束，而非按 profile 约束。

**监督是每账户的计划任务。** `dsh-endpoint-helper --install-service` 注册一条 Task Scheduler 记录，其时间触发器以 `IgnoreNew` 每五分钟重复一次，并以安装账户的交互令牌、按注册时的监听设置运行 helper。重复本身就是恢复机制：在验收机器上，Task Scheduler 的失败重启策略并没有重试被杀掉或以非零码退出的 action，因此任务里不带该策略。注册保持免提权，因为登录触发器会被拒绝给中等完整性调用方，这也是触发器改成重复的原因；因此任务只在该账户的会话中运行，验收也没有实测注销或重新登录。

通道只承载批处理标准输入。`'pipe'` stdin、独立的 `control` 通道与 `spawnTerminal` 都以类型化失败拒绝，因此交互式协议会显式失败，而不是阻塞在无人能喂的通道上。

连接一次性使用：它结算承载过的每个进程，后续操作打开新连接。任何东西都不重放，因为重复 `spawn` 会把命令跑两次。

`glob` 与 `grep` 继续沿用既有的 `tool-fs-search` 工具定义，改变的只是它们解析到的可执行文件。把部署从 `subprocess-local` 迁到 `subprocess-endpoint` 需要用 `ripgrepPath` 指向 `rg`（由 helper 安装的包提供）或绝对可执行文件，否则搜索会在 spawn 之前以 `SEARCH_FAILED` 失败。

## 验证

[`scripts/verify-windows-endpoint.ts`](../../../../scripts/verify-windows-endpoint.ts) 在宿主机启动真实组合，用面向模型的工具、目录浏览器 browse 后端与 subprocess seam 驱动 Windows 机器。在 N403060（Windows 11 Enterprise、Node 26.13.0、PowerShell 7.7.0）上 13/13 通过：列目录、读、写、经 browse 后端新建目录、命令输出、退出码、allowed root 拒绝、启动 `where.exe` 并收集其输出、`resolveExecutable('where.exe')` 返回远端路径、错误 secret 握手失败，以及 `pwsh` 与文件系统定义在端点与本地组合之间逐字相同。证据在 `build/live-evidence/windows-endpoint-helper/`。

单元套件钉住 POSIX 宿主上无法实测的部分：帧编码、会话路由、命令行切分与引号往返、helper 对继承环境的清洗（形似凭据的名字与 `DSH_*` 名字被剔除、显式条目保留、且与 `dsh-subprocess` 公布的清洗定义一致）、helper 子进程环境合并（含移除标记）、subprocess provider 的 stdio 处置、终止、取消、断连，以及 helper 侧可执行文件查找。

`fs.mkdir` 由 helper 套件（创建、已存在的 target、缺失的父目录）、wire 套件、TLS 往返（创建，以及再次创建返回 `FS_ALREADY_EXISTS`）与目录浏览器 provider 套件（路径段校验、规范根围栏、`directory-exists`、无法解析的 root、应答丢失后的未确认结果、畸形应答）覆盖。一个仅 Windows 的 Loader 组合测试经真实端点服务驱动列目录与新建。验收驱动的 `fs-mkdir` 场景经 browse 后端新建一个目录，用远端 `Test-Path -PathType Container` 确认远端把它报告为目录，并在重复同一新建时收到 `directory-exists`。

`dsh-endpoint-helper --install-service` 在 N403060 上从路径含空格的部署目录中免提权完成注册：action 行给 helper 入口与 secret 路径都加了引号，触发器的首次启动在 18:33:43 把 helper 拉起到 `3082`，一秒后被结束的 helper 在下一次重复（18:38:39，实测 18:38:46，新的进程号）重新监听，`--uninstall-service` 删除该任务。同一台机器拒绝给该账户登录触发器的任务，并且在失败重启策略下从不重试失败的 action，因此任务使用重复触发器且不携带重启策略。

整轮 agent 循环也在同一套线上对远端机器跑通。一个 headless 组合挂载端点 provider、把 Windows workspace 作为工作目录、并指定该机器上的 `ripgrepPath`，提供了 `pwsh`、`write`、`read`、`glob` 与 `grep`；模型创建了 `notes/agent-loop.txt`、读回、用 glob 列出、用 grep 找到，并打印了 PowerShell 主版本号，每个结果都带 Windows 路径与 `cwd: C:\projects\_tmp_endpoint_accept`。证据与驱动脚本的留痕放在 `build/live-evidence/windows-endpoint-helper/`。

在 `C:\projects` 下创建的 Web Session 运行 `windows` preset：它读取了工作区 `AGENTS.md` 与一个项目 skill，spawn 出的子级在同一 preset 上用自己的 `read` 调用读取了 `AGENTS.md`，并通过 `document_convert` 把文档转换为 `C:\projects\_tmp_verify\report.pdf`；根请求的工具目录中没有 worktree 工具。远端 preset 挂载 agent 指令加载器、项目 skill provider 及其 `tool-skill` 消费方、委派行，以及 Office 工具。指令加载器与 skill provider 位于隔离 realm 内，因此它们的读取都经过端点；skill provider 在那里关闭 watcher 与宿主用户根，spawn 出的子级加入同一个 preset 代际，因此它的工具调用也在该 realm 中执行。`permission-presets` 仍然不挂载，因为它拒绝没有 `sandboxMode` 的 shell provider；worktree 行也不挂载，因为该服务在宿主上分配池并运行 Git。`document_convert` 与 `document_recalculate` 通过 `ctx.fs` 把产出的字节写到 `output` 路径，因此远端 workspace 能收到它们；未指定 `output` 时以 `OFFICE_UNSUPPORTED_REMOTE_WORKSPACE` 失败。

## 延后项

`cmd` executor、`confine` 线上原语、多 host 认证（mTLS）、断线重连与重放语义、运行时标准输入与终端原语（因此 LSP server 与常驻 shell 仍在宿主机）、helper 的开机即启动或多账户监督（需要 Windows 服务或由管理员注册的任务）、远端 Session 的宿主用户全局指令根与 skill 根，以及远端机器上的 worktree 创建（远端池分配与经端点的 Git）。
