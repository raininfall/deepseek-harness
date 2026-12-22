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

**Confinement 按 executor 入口显式选择——普通入口仍是现实风险。** 约束不会作为独立的线原语存在：AppContainer provider 在宿主机拼命令行之前包装命令的参数表。`@deepseek-ai/dsh-pwsh-endpoint/sandbox` 挂载该 provider，并发布与本地带约束 executor 相同的 sandbox 事实；不带 sandbox 的 `dsh-pwsh-endpoint` 入口仍以连接用户的完整 token 运行命令，因此挂载它的组合里，远端写入只受该 Windows 账户可达范围的限制。实测要求见下节「远端命令约束」；`scripts/verify-windows-endpoint.ts --runner-command` 会针对在线 helper 运行带约束的路径。

**认证：PSK 走 `node:tls` 的 `pskCallback`。** helper 首跑生成 256-bit secret 并写入 ACL 收紧的私有文件；用户把它放进 host 配置字段，对应 POSIX helper 的 deployment-owned `helperHash`。不匹配即 TLS 握手失败，无未认证降级。复用仓库已证明的 [SSH 流安全选项](../../../../packages/ssh/ssh/src/stream-security.ts)。

**通过 SSH 到达 helper。** 监听器仍使用 loopback TLS-PSK。对于需要向外建立连接的部署，设置反向 SSH 选项后，helper 可以启动并监督一个带反向端口转发的 OpenSSH 客户端；宿主机的 `dsh-endpoint` 行随后指向 SSH 服务器上的转发地址。OpenSSH 负责可达性与主机真实性，PSK 握手仍然在隧道内运行。helper 要求非交互认证与已知主机密钥，记录客户端诊断信息，在客户端退出后按配置延迟重启，并在 helper 关闭时停止它。宿主侧转发或其他隧道仍然等价，因为端点只看到转发后的 TCP 地址。

### 远端命令约束

helper 拥有 AppContainer profile 的生命周期：`appcontainer-profile.ensure` 创建或接管按 session key 命名的 profile，`appcontainer-profile.release` 删除它，helper 在启动时清扫所有 `dsh-ac-` 前缀的 profile，通道关闭时释放该通道准备的 profile。host 侧 `AppContainerFileSystemSandbox`（`@deepseek-ai/dsh-windows-endpoint/sandbox`）通过通道准备会话 profile，并返回参数表：以 helper 的私有 `--appcontainer-runner` 模式启动端点 helper。runner 为 profile SID 授予策略要求的 workspace 与 scratch 访问权限，准备位于 scratch 内的 `LOCALAPPDATA`，并通过下文的进程属性路径启动子进程。`@deepseek-ai/dsh-pwsh-endpoint/sandbox` 就是调用它的 executor 入口：把端点 pwsh 参数表与本次调用的策略交给 `ctx.sandbox.confine`，改用返回的参数表拼命令行，并按 provider 的拒绝方言与 runner 失败规则给结算的进程分类。策略的 workspace root 变成该次调用在 Windows 机器上的目录，因为宿主机侧的根在那边不对应任何路径。不带 sandbox 的 `dsh-pwsh-endpoint` 入口从不询问该 provider。executor 通过 shell seam 报告 `executionLocation: 'remote'`；shell 工具在每条结果上公布位置、在前台结果上公布沙箱事实，Session UI 把它们显示为已结束行上的标签，因此用户能从一行读出所在机器与约束状态。

实测的启动路径是受支持的进程属性路径。`CreateProcessW` 使用 `EXTENDED_STARTUPINFO_PRESENT` 与一份属性列表，其中携带 `PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES`（`0x00020009`），其值是指向该 profile SID 的一个 `SECURITY_CAPABILITIES` 的指针；`user32!CreateProcessForAppContainer` 是私有 API，不使用。在 x64 上 `SECURITY_CAPABILITIES` 为 24 字节，属性值是指向它的 8 字节指针，`STARTUPINFOEXW` 为 112 字节且 `lpAttributeList` 位于偏移 104。`STARTUPINFO` 到 `hStdError` 为止；在它后面追加指针会移动 `cb` 与属性指针的位置，启动会以未约束状态成功。把 `SECURITY_CAPABILITIES` 传给 `PROC_THREAD_ATTRIBUTE_JOB_LIST`（`0x0002000D`）会以 `ERROR_INVALID_HANDLE` 失败。

实测的策略映射是：`workspace-write` 在 workspace root 上授予 Modify 加执行，`read-only` 在该处授予读加执行，其余没有授权的路径一律拒绝。workspace 是本地 NTFS，因为 `setup-nfs.ps1` 把 `C:\projects` 导出给 Mac，Windows 进程不经过重定向器。受约束的子进程既没有环境读取权限也没有环境遍历权限：`C:\Windows\System32\drivers\etc\hosts` 等系统路径依赖内置的 ALL APPLICATION PACKAGES 读取 ACE，runner 在应用每个授权后回读它，因为缺失的路径授权表现为不透明的启动失败而不是拒绝。runner 只授权 workspace 与 scratch 目录本身，不授权 workspace 的祖先目录。当 workspace 是盘符根目录的直接子目录（部署中的 `C:\projects`）时，受约束的 PowerShell 从该目录启动，相对路径正常解析；当 workspace 位于未授权中间祖先目录之下时，PowerShell 会把位置解析为 `C:\` 并导致相对路径失败，在中间祖先目录上授予读取与遍历 ACE 可恢复——2026-12-21 经 shipped provider 实测，修正了此前基于验收根目录得出的“盘符根目录也需要授权”的结论。就 workspace 路径而言，盘符根目录本身不需要授权。PATH 查找遵循同一规则，而写入的条款决定它是否可用：`C:\Windows` 下的系统可执行文件能解析，`C:\dsh-endpoint` 之类目录需要授权；那里的仅目录 `(RX)` 能让 `Get-Command rg` 解析出 `rg.exe`，启动却以 `Access is denied` 失败，因为文件本身没有继承到权限；`(OI)(RX)` 把读执行放到文件上，受约束的 shell 就能运行它（打包目录实测 61 ms）。复制进已授权 workspace 的可执行文件在那里仍不可运行，因为继承作用于授权传播所创建的条目，而不是任意写入。runner 会把已验证的 workspace 授权记录在 profile 的 scratch 目录中；后续一次运行若回读仍显示该 SID，就跳过会传播的 `icacls` 授权。祖先与可执行目录的授权属于部署期而不属于每个会话，因为授权耗时取决于目录的条目数而不是规则本身：验收机上对 `C:\projects` 的一条仅目录、不传播授权耗时 199 秒，传播式的为 213 秒，`Set-Acl` 写同一条规则耗时 198 秒，而浅层目录只需 49-169 毫秒；仅 `(X)` 的遍历授权不能恢复 PowerShell 的驱动器提供方。交给受约束子进程的输出捕获句柄使用 `FILE_SHARE_READ | FILE_SHARE_WRITE`，因为子进程不能删除父进程的文件。当 workspace 的祖先目录没有容器授权时，受约束的 PowerShell 会向 stderr 写一行启动输出 `Attempting to perform the InitializeDefaultDrives operation on the 'FileSystem' provider failed.`；executor 在 stderr 上原样转发这一行，检查子串的驱动场景会对它放行。该行不经过滤也不加注释：它报告的是缺失的祖先目录授权，去掉它会隐藏一条真实的 PowerShell 诊断。

探针以启动用户主 token 上的 `CreateEnvironmentBlock(token, NULL, FALSE)` 为起点构建子进程环境；交付的 runner 则从 helper 自身的环境中起步，以保留其凭据清洗与 `PATH` 追加，并以 `CREATE_UNICODE_ENVIRONMENT` 传入排序后的 UTF-16 覆盖块。helper 把打过 ripgrep 补丁的环境作为该基座交给 endpoint helper，因此 `resolve-executable` 使用的那个目录同样是 shell 继承到的目录。`LOCALAPPDATA` 必须存在，否则 `CreateProcessW` 以 `ERROR_ENVVAR_NOT_FOUND` 失败；Windows 把子进程的 `LOCALAPPDATA` 重定向到 `<LOCALAPPDATA>\Packages\<profile>\AC`，把 `TEMP` 重定向到该目录的 `Temp`，runner 在启动前创建它。runner 发布自己的 scratch 变量而不是信任 `TEMP`，并把 `LOCALAPPDATA` 指向一个 profile 授权包含 Modify 的目录。

命令的二进制与仓库祖先链必须对容器可读。带 `<root>\bin\git.exe` 与 `<root>\.portable` 标记的可移植 Git 目录树会通过 `libexec` 与 `share` 自行定位；装在其他位置的安装需要显式设置 `GIT_EXEC_PATH` 与 `GIT_TEMPLATE_DIR`，并且仍会为 `gitattributes` 发警告。向上查找 `.git` 会对每个祖先执行 stat，被拒绝时直接硬失败：在验收机上，`C:\`、`C:\projects` 与 `C:\Users\<name>` 都没有 ALL APPLICATION PACKAGES ACE，未授权的祖先链会对所有 profile 拒绝祖先遍历；`C:\Windows` 之下的系统路径（含 hosts 文件）凭内置授权对容器可读，runner 授权过的目录凭 profile SID 的 ACE 可读，而两者之间未授权的祖先仍会失败。部署账户无法在非提权令牌下修改这些系统 DACL。`GIT_CEILING_DIRECTORIES` 在 Windows 上不可用，因为它的 `:` 分隔符会切开盘符。受约束的 `node <file>` 需要 `--preserve-symlinks-main`；普通 `node <file>` 在 `lstat 'C:\'` 上以 `EPERM` 失败，而 `node -e` 与 `node --preserve-symlinks-main <file>` 都能运行。

约束只覆盖文件效果。网络出口与注册表写入不在模式词汇之内；AppContainer 以后可以通过能力 SID（出口用 `internetClientServer`，回环用 loopback 能力）与注册表授权加入它们。transport、线上协议、文件系统 provider 与 subprocess provider 都不变：受约束的命令从 helper 的视角仍是一个在本地 spawn 的进程，provider 位于 `confine` seam。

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

第二个族服务进程 seam 的其余事实：`subprocess.resolve-executable` 用 helper 的 `PATH` 与 `PATHEXT` 解析裸名字，并把绝对路径校验为可执行文件；`subprocess.environment` 回报该执行世界的平台与默认 shell。[`dsh-subprocess-endpoint`](../../../../packages/experimental/subprocess-endpoint/README.zh.md) 经它们为批处理进程提供 `ctx.subprocess`，于是通过 seam spawn 的消费者就在它所读的文件旁边运行。[`dsh-tool-fs-search`](../../../../packages/fs/tool-fs-search/README.zh.md) 通过其 `ripgrepPath` 配置触达 helper 旁边安装的 ripgrep：helper 把该包的目录加入它 spawn 的每个进程的 `PATH`，也加入 `resolve-executable` 的查找，因此裸 `rg` 可以解析，绝对路径仍可覆盖它。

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

Confinement 按入口显式选择，而普通入口仍是端点最尖锐的一面：allowed roots 约束模型提供的 `ctx.fs` 路径，但挂载普通 `dsh-pwsh-endpoint` 的组合执行的命令能触达连接账户可达的一切，只有带约束入口的结果会说明模式、拒绝与 runner 事实。「远端命令约束」一节记录了实测启动路径、策略授权与环境约束；[Windows ACL 受限令牌沙箱](../feature/2026-08-08-windows-acl-restricted-token-sandbox.zh.md)是它必须协调的前置事实，因为那条已上线路径出于自身需求选择了写受限令牌而非 AppContainer。若在其他部署中按 profile 约束确实不可用，退路是给 helper 一个专用的低权限账户——按账户约束，而非按 profile 约束。

**监督是每账户的计划任务。** `dsh-endpoint-helper --install-service` 注册一条 Task Scheduler 记录，其时间触发器以 `IgnoreNew` 每五分钟重复一次，并以安装账户的交互令牌、按注册时的监听设置运行 helper。重复本身就是恢复机制：在验收机器上，Task Scheduler 的失败重启策略并没有重试被杀掉或以非零码退出的 action，因此任务里不带该策略。注册保持免提权，因为登录触发器会被拒绝给中等完整性调用方，这也是触发器改成重复的原因；因此任务只在该账户的会话中运行，验收也没有实测注销或重新登录。

通道只承载批处理标准输入。`'pipe'` stdin、独立的 `control` 通道与 `spawnTerminal` 都以类型化失败拒绝，因此交互式协议会显式失败，而不是阻塞在无人能喂的通道上。

连接一次性使用：它结算承载过的每个进程，后续操作打开新连接。任何东西都不重放，因为重复 `spawn` 会把命令跑两次。

`glob` 与 `grep` 继续沿用既有的 `tool-fs-search` 工具定义，改变的只是它们解析到的可执行文件。把部署从 `subprocess-local` 迁到 `subprocess-endpoint` 需要用 `ripgrepPath` 指向 `rg`（由 helper 安装的包提供）或绝对可执行文件，否则搜索会在 spawn 之前以 `SEARCH_FAILED` 失败。

## 验证

[`scripts/verify-windows-endpoint.ts`](../../../../scripts/verify-windows-endpoint.ts) 在宿主机启动真实组合，用面向模型的工具、目录浏览器 browse 后端与 subprocess seam 驱动 Windows 机器。在 N403060（Windows 11 Enterprise、Node 26.13.0、PowerShell 7.7.1）上 14 个基础场景通过：列目录、读、写、经 browse 后端新建目录、命令输出、退出码、allowed root 拒绝、启动 `where.exe` 并收集其输出、`resolveExecutable('where.exe')` 返回远端路径、远端 shell 把 `rg.exe` 解析到 seam 解析出的同一个打包二进制、错误 secret 握手失败，以及 `pwsh` 与文件系统定义在端点与本地组合之间逐字相同。传入 `--runner-command` 会启动第二个组合，其 executor 经 AppContainer provider 施加约束，共 20 个场景通过：新增 workspace root 内与 root 外的受限写入、派生子进程继承受限令牌、由 `write` 工具、绝对路径受限脚本执行与 `read` 工具组成且不被拒绝的一条工作流、受约束的 shell 通过 `PATH` 解析并启动 `rg`，以及在在线 helper 上完成 `appcontainer-profile` 的创建、释放、收养与通道关闭清扫；不带该标志时受限场景报 SKIP，运行仍然通过。当被测试的 workspace 位于未授权的祖先之下时，受限 `rg` 场景报 SKIP 并指出祖先授权步骤。证据在 `build/live-evidence/windows-endpoint-helper/`。

单元套件钉住 POSIX 宿主上无法实测的部分：帧编码、会话路由、命令行切分与引号往返、helper 对继承环境的清洗（形似凭据的名字与 `DSH_*` 名字被剔除、显式条目保留、且与 `dsh-subprocess` 公布的清洗定义一致）、helper 子进程环境合并（含移除标记）、subprocess provider 的 stdio 处置、终止、取消、断连，以及 helper 侧可执行文件查找。

2026-12-15 在验收机上的一次探测确认了受支持的 attribute-list 启动：新建的每会话 profile 从 helper 自身的非提权进程上下文中启动子进程，子进程只在 SID 被授予的位置读写，授权之外的写入被拒绝而同一启动器的未约束对照成功，孙进程 PowerShell 继承同样的拒绝。容器内 `ping` 失败，因为没有授予网络能力 SID。

2026-12-16 在验收机上对构建后的 helper bundle 的私有 `--appcontainer-runner` 模式做了一次 live 运行，确认了 runner 路径：新 profile 的子进程在已授权的 workspace 内写入、读取 workspace 标记文件，对授权之外的写入收到 `Access is denied.`。探测 profile 与 scratch 目录随后已删除。

AppContainer profile 生命周期由 `packages/experimental/windows-endpoint/tests/appcontainer-profile.spec.ts`（每会话复用、按派生 SID 接管、创建、SID 派生与绑定失败、释放与删除失败重试、遗留 profile 清扫、dispose、请求校验、扩展归属）与 `packages/experimental/endpoint-helper/tests/appcontainer-wiring.spec.ts`（启动清扫、扩展挂载、清扫与清理失败的日志）钉住。provider 与 runner 由 `appcontainer-sandbox.spec.ts`（profile 准备、参数表、错误映射、取消）与 `appcontainer-runner.spec.ts`（参数、模式到 ACL 的翻译、环境、授权、启动、清理）钉住；共享的属性列表启动路径由 `packages/subprocess/win32-process/tests/appcontainer-process.spec.ts` 钉住。带约束的端点 executor 入口由 `packages/experimental/pwsh-endpoint/tests/endpoint-sandbox.spec.ts` 钉住：该套件最后一段把同样的受约束场景分别交给本地带约束 executor 与经脚本化 subprocess 与 helper 的端点 executor，断言两者的工具结果携带相同的 sandbox 事实。驱动脚本的 `confine-allowed`、`confine-denied`、`confine-child`、`confine-workflow` 与 `profile-sweep` 场景在真实机器上重复这些检查，其清理步骤会移除 runner 遗留在 workspace 与 scratch 根上的持久 ACL 授权。

`fs.mkdir` 由 helper 套件（创建、已存在的 target、缺失的父目录）、wire 套件、TLS 往返（创建，以及再次创建返回 `FS_ALREADY_EXISTS`）与目录浏览器 provider 套件（路径段校验、规范根围栏、`directory-exists`、无法解析的 root、应答丢失后的未确认结果、畸形应答）覆盖。一个仅 Windows 的 Loader 组合测试经真实端点服务驱动列目录与新建。验收驱动的 `fs-mkdir` 场景经 browse 后端新建一个目录，用远端 `Test-Path -PathType Container` 确认远端把它报告为目录，并在重复同一新建时收到 `directory-exists`。

`dsh-endpoint-helper --install-service` 在 N403060 上从路径含空格的部署目录中免提权完成注册：action 行给 helper 入口与 secret 路径都加了引号，触发器的首次启动在 18:33:43 把 helper 拉起到 `3082`，一秒后被结束的 helper 在下一次重复（18:38:39，实测 18:38:46，新的进程号）重新监听，`--uninstall-service` 删除该任务。同一台机器拒绝给该账户登录触发器的任务，并且在失败重启策略下从不重试失败的 action，因此任务使用重复触发器且不携带重启策略。

整轮 agent 循环也在同一套线上对远端机器跑通。一个 headless 组合挂载端点 provider、把 Windows workspace 作为工作目录、并指定该机器上的 `ripgrepPath`，提供了 `pwsh`、`write`、`read`、`glob` 与 `grep`；模型创建了 `notes/agent-loop.txt`、读回、用 glob 列出、用 grep 找到，并打印了 PowerShell 主版本号，每个结果都带 Windows 路径与 `cwd: C:\projects\_tmp_endpoint_accept`。证据与驱动脚本的留痕放在 `build/live-evidence/windows-endpoint-helper/`。

在 `C:\projects` 下创建的 Web Session 运行 `windows` preset：它读取了工作区 `AGENTS.md` 与一个项目 skill，spawn 出的子级在同一 preset 上用自己的 `read` 调用读取了 `AGENTS.md`，并通过 `document_convert` 把文档转换为 `C:\projects\_tmp_verify\report.pdf`；根请求的工具目录中没有 worktree 工具。远端 preset 挂载 agent 指令加载器、项目 skill provider 及其 `tool-skill` 消费方、委派行，以及 Office 工具。指令加载器与 skill provider 位于隔离 realm 内，因此它们的读取都经过端点；skill provider 在那里关闭 watcher 与宿主用户根，spawn 出的子级加入同一个 preset 代际，因此它的工具调用也在该 realm 中执行。`permission-presets` 仍然不挂载，因为它拒绝没有 `sandboxMode` 的 shell provider；worktree 行也不挂载，因为该服务在宿主上分配池并运行 Git。`document_convert` 与 `document_recalculate` 通过 `ctx.fs` 把产出的字节写到 `output` 路径，因此远端 workspace 能收到它们；未指定 `output` 时以 `OFFICE_UNSUPPORTED_REMOTE_WORKSPACE` 失败。

反向 SSH 监督逻辑由 `packages/experimental/endpoint-helper/tests/reverse-ssh.spec.ts` 钉住（参数构造、诊断信息、重启与关闭、启动失败以及默认 spawn），同一包的 `args.spec.ts`、`service.spec.ts` 与 `helper.spec.ts` 覆盖选项校验、计划任务保留与 helper 接线。

## 延后项

`cmd` executor、多 host 认证（mTLS）、断线重连与重放语义、运行时标准输入与终端原语（因此 LSP server 与常驻 shell 仍在宿主机）、helper 的开机即启动或多账户监督（需要 Windows 服务或由管理员注册的任务）、远端 Session 的宿主用户全局指令根与 skill 根，以及远端机器上的 worktree 创建（远端池分配与经端点的 Git）。
