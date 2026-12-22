# Windows 执行端点

[English](windows-endpoint.md) | 中文

Windows 端点让 Harness 宿主机保留模型、Session 日志与模型可见工具，而由另一台 Windows 机器拥有文件与进程。长驻的 Node helper 监听一条预共享密钥 TLS 连接并应答执行原语；[`dsh-endpoint`](../../packages/experimental/endpoint/README.zh.md) 拥有该连接，三个 provider 把它挂载到既有的 filesystem、subprocess 与 shell seam 之下。不存在 Windows 专属的模型工具。

## Transport 与信任

一条 TLS 1.2 连接承载 `[type][bodyLength][body]` 帧。`PSK-AES256-GCM-SHA384` 是唯一允许的密码套件，因此没有 256 位预共享密钥的对端无法完成握手，也不存在未认证的降级路径。secret 是对称且静态的：它双向认证，没有前向保密，支持单个授权 host 并靠手动轮换。第二个 host、按 host 审计或轮换需求会推动端点升级为 mTLS。

helper 以连接用户的 Windows 身份运行。它按会话管理 AppContainer profile 并携带 AppContainer runner，但进程原语自身不携带约束：executor 未选择 sandbox provider 之前，命令仍以无约束状态运行。Provider 侧的 allowed roots 限制模型提供的文件系统路径。

## 帧与原语

request、response 与 exit 的帧体是 JSON；stream 帧体是 6 字节输出头加最多 1 MiB 负载。控制帧体上限为 16 MiB，使一条文件系统请求或应答能放进一个帧；各 provider 把每个文件负载限制在该上限之下，过大的负载是类型化的文件系统失败，而不是断开的连接。

进程原语是 `spawn`、`read-stream` 与 `kill`。`spawn` 接收一条引号由 host 负责的完整命令行；helper 按 `CommandLineToArgvW` 规则切分，并把可执行文件放进 kill-on-close 的 Job Object。它的环境条目在 helper 清洗掉形似凭据的名字与 `DSH_*` 名字之后覆盖 helper 自身环境，值为 `null` 的条目会移除继承来的名字，使调用方能丢掉一项。输出是拉取而非推送：每条流有自己的有界 reader，因此写 stderr 的进程不会阻塞等待 stdout 的 host，停止拉取的 host 会阻塞进程而不是让 helper 内存增长。已结算的进程以 exit 帧到达，绝不作为 response error。标准输入在 spawn 时写入一次即关闭；请求不带标准输入时该描述符保持缺失而不是给一条空管道，因此会把标准输入当作数据源读取的命令找不到输入；既没有运行时写入原语，也没有终端原语。

扩展在进程原语之外承载其他请求族。[`dsh-fs-endpoint`](../../packages/experimental/fs-endpoint/README.zh.md) 拥有 `fs.*` 族：解析、元数据、列目录、文本与字节读取、文本流、写入、编辑、补丁、删除、移动与新建目录。[`dsh-subprocess-endpoint`](../../packages/experimental/subprocess-endpoint/README.zh.md) 拥有 `subprocess.*` 族：在 helper 的 `PATH` 中查找可执行文件，以及该执行世界的平台与默认 shell。由 [`dsh-windows-endpoint`](../../packages/experimental/windows-endpoint/README.zh.md) 承载的 helper 侧 AppContainer profile 族拥有 `appcontainer-profile.ensure` 与 `appcontainer-profile.release`，按会话管理 Windows profile：helper 在启动时清扫带 `dsh-ac-` 前缀的 profile，在通道关闭时释放该通道准备的 profile，并在 helper 停止时删除仍存活的 profile。该包还导出 host 侧 `AppContainerFileSystemSandbox` provider，它准备会话 profile，并返回以 helper 私有 AppContainer runner 模式启动的参数表；`dsh-pwsh-endpoint/sandbox` executor 入口会选择它。

## 共享连接与 provider

`ctx.endpoint` 首次使用时打开通道，在 provider 之间共享一次进行中的尝试与已打开的通道，并为后续工作替换已结束的通道。通道结束时各 provider 自行结算自己的工作；它承载过的任何工作都不会重放。服务在销毁时关闭通道，远端的 kill-on-close Job 终止该通道承载过的每一棵进程树。

`dsh-pwsh-endpoint` 以 `pwsh -NoLogo -NoProfile -NonInteractive -Command` 提供 `ctx.shell`；`dsh-fs-endpoint` 在远端机器上运行本地 provider 的发布与守卫规则来提供 `ctx.fs`；`dsh-subprocess-endpoint` 为该机器上的批处理进程提供 `ctx.subprocess`。一个组合为每个 seam 挂载一个 provider，因此模型工具及其 schema 与本地运行没有差别。端点执行器把其命令报告为 `location: 'remote'`，受限入口的前台结果还携带沙箱事实；Session UI 把位置与沙箱模式显示为已结束行上的标签。

`glob` 与 `grep` 运行 helper 旁边安装的 ripgrep：helper 把该包的目录加到 spawn 进程继承的 `PATH` 上，因此远端组合在 `dsh-tool-fs-search` 的 `ripgrepPath` 里写 `rg` 即可，绝对路径仍可覆盖它。subprocess provider 拒绝 `'pipe'` 标准输入与独立的 control 通道，因此在端点获得运行时输入与终端原语之前，LSP server 与常驻 shell 仍留在宿主机。

## 把端点限定到指定工作空间

同时运行本地会话的部署把端点 provider 挂在 Agent preset 里，而不是组合的根上。一个 group 行，即 remote-world group（RWG），给其中的行隔离 `endpoint`、`fs`、`shell` 与 `subprocess` 服务，于是该组内的工具在 Windows 机器上运行，其他 preset 下的会话继续使用宿主 provider。[`dsh-api-session-controller`](../../packages/api/session-controller/README.zh.md) 再用 `presetByWorkspace` 为在指定目录创建的会话选择该 preset。

```yaml
- id: session-controller
  name: '@deepseek-ai/dsh-api-session-controller'
  config:
    presetByWorkspace:
      C:\projects\workspace: windows
- insert:
    - id: preset-windows
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: windows
        name: Windows workspace
        plugins:
          - id: remote-world
            name: cordis:group
            group: true
            isolate: { endpoint: true, fs: true, shell: true, subprocess: true }
            config:
              - id: endpoint
                name: '@deepseek-ai/dsh-endpoint'
                config: { host: 127.0.0.1, port: 3082, secret: <secret> }
              - id: files
                name: '@deepseek-ai/dsh-fs-endpoint'
                config: { allowedRoots: ['C:\projects\workspace'] }
              - id: shell-executor
                name: '@deepseek-ai/dsh-pwsh-endpoint'
                config: { cwd: 'C:\projects\workspace' }
              - id: processes
                name: '@deepseek-ai/dsh-subprocess-endpoint'
              - id: agent-instructions
                name: '@deepseek-ai/dsh-agent-instructions'
                config: { maxBytes: 65536 }
              - id: skill-filesystem
                name: '@deepseek-ai/dsh-skill-filesystem'
                config: { includeUserRoots: false, watch: false }
              - id: tool-skill
                name: '@deepseek-ai/dsh-tool-skill'
              - id: tool-document
                name: '@deepseek-ai/dsh-tool-document'
              - id: tool-pwsh
                name: '@deepseek-ai/dsh-tool-pwsh'
              - id: tool-fs
                name: '@deepseek-ai/dsh-tool-fs'
              - id: tool-fs-search
                name: '@deepseek-ai/dsh-tool-fs-search'
                config: { sampleOverCapGlobResults: false, ripgrepPath: rg }
          - id: delegation
            name: cordis:group
            group: true
            isolate: { workflowEngine: true }
            config:
              - id: tool-subagent-control
                name: '@deepseek-ai/dsh-tool-subagent-control'
                config: { interrupt: false }
              - id: tool-subagent
                name: '@deepseek-ai/dsh-tool-subagent'
                config: { provider: spawn, toolName: subagent }
              - id: tool-subagent-fork
                name: '@deepseek-ai/dsh-tool-subagent'
                config: { provider: fork, toolName: subagent_fork }
              - id: workflow-ptc
                name: '@deepseek-ai/dsh-workflow-ptc'
                config: { provider: spawn }
              - id: tool-workflow
                name: '@deepseek-ai/dsh-tool-workflow'
```

preset 的其他行——persona、上下文、目标，以及不打开文件或进程的工具——留在组外。通过 `ctx.fs` 读取工作区的行放在组内：指令加载器、文件系统 skill provider 及其 `tool-skill` 消费方，以及 Office 工具。`includeUserRoots: false` 与 `watch: false` 让 skill provider 不再探测宿主配置路径，也不从宿主监视远端根目录。委派行留在组外；spawn 出的子级加入同一个 preset 代际，因此它的调用使用 realm 内的这些行。已在其他 preset 中运行的会话不受影响，`presetByWorkspace` 也绝不会覆盖创建请求显式指定的 preset。

用户全局指令根与 skill 根是宿主配置目录。挂在 realm 内的 provider 会在远端机器上解析它们，而那里通常并不存在，因此这类 Session 只得到项目指令链与项目 skill；所有 Session 都需要的内容应放在远端项目或 Windows 上配置的根目录中。

## 浏览远端目录

`@deepseek-ai/dsh-directory-picker-endpoint` 让应用内目录浏览器到达同一批 Windows 根。它为两个世界回答 `browse` capability：位于已配置远端根下的路径通过共享连接的文件系统族解析并列目录，其余路径由内置 browse 原语在宿主上列目录。一个 provider 即可服务该 seam，因为每个上下文只挂一个 `ctx.directoryPicker`。

```yaml
- id: directory-picker
  name: '@deepseek-ai/dsh-host-directory-picker-auto'
  config:
    kind: browse
    browseBackend:
      name: '@deepseek-ai/dsh-directory-picker-endpoint'
      config:
        remoteRoots: ['C:\\projects']
```

`kind: browse` 会在本应解析为原生选择器的宿主上固定应用内浏览器；该 provider 还需要一个宿主级端点连接，与 preset 的连接指向同一对端。远端新建子目录经同一文件系统族解析子项，拒绝落在所有已配置 root 之外的 target，并以非递归方式创建一个目录；子项已存在时报告 `directory-exists`。

## 文件系统身份与 allowed roots

文件系统 target key 是远端规范 Windows 路径。Provider 在拥有文件的机器上解析它，以不区分大小写、按路径边界的方式比较 root，并对位于所有已配置 allowed root 之外的 target 返回 `FS_SANDBOX_DENIED`。Root 在首次使用时于远端规范化，因此以 junction 形式配置的 root 会授权其真实目录。每个接收 target 的操作都会再次检查边界；不信任 helper 执行该边界。

## 进程生命周期与取消

Host 负责 arm deadline 并观察调用方 abort。在准备阶段或 spawn 往返期间触发的 deadline 返回已结算的 `timedOut` handle；在进程运行期间触发的 deadline 发送 `kill` 并分类已结算的进程。发布前的调用方 abort 会 reject 调用；发布后的 abort 发送 `kill` 并把进程分类为 `aborted`。首因分类归 host 所有。

连接丢失会把承载过的每个进程结算为 `killed`，并在标准错误上留下与阶段无关的说明。helper 的 kill-on-close Job 会终止整棵树，因此不需要先到达 kill 请求。后续命令会打开新通道并启动新进程；端点从不重连来重放可能已执行的动作。

## 组合范围

filesystem、shell 与 subprocess seam 与 transport 无关，因此远端文件系统工作、PowerShell 命令与模型工具共享同一个执行世界。假定宿主机文件系统访问的消费者——例如 Web workspace 视图——需要单独的集成；仅替换 provider 不会让它们感知远端。组合的 `tool-pwsh` 要求会话 workspace 是 Windows 路径。

随发布附带的 preset 只在 harness 进程运行于 Windows 时挂载 `tool-pwsh`，因为 POSIX shell 旁边的 PowerShell 工具会重复 shell 表面。宿主机不是 Windows 的部署因此要在自己的组合里启用该行；否则端点提供了 `ctx.shell`，却没有工具能调用它。

远端 preset 不挂载 worktree 行。[`dsh-experimental-worktree`](../../packages/experimental/worktree/README.zh.md) 用一个宿主 Node 子进程分配 worktree 池，通过宿主沙箱约束 Git，然后移动会话目录，因此指向另一台机器的 workspace 路径无法进入这条链路。请改用远端 shell 运行 Git；[该包的已知限制](../../packages/experimental/worktree/README.zh.md#known-limitations-and-deferred-work)记录了同一边界。

Session 的工作目录就是远端 workspace 路径，因此宿主机在该处接受两种写法的绝对路径：会话 header、working-directory 服务、持久化读取器与 sandbox 策略都接受 POSIX 路径、Windows 盘符路径或 UNC 共享。指令加载器与项目 skill 发现按该拼写选择路径运算，因此在 POSIX 宿主上也能构建并向上遍历 Windows 路径。`permission-presets` 拒绝没有 `sandboxMode` 的 shell provider，而端点的 executor 不受约束，所以使用它的部署会省略该行。

<a id="deployment"></a>
## 部署

部署有两侧：Windows 机器运行 `dsh-endpoint-helper`，宿主机挂载 `dsh-endpoint` 以及使用共享通道的 provider。

### 在 Windows 机器上

运行中的 helper 为每条通道挂载文件系统族与 subprocess 族。helper 以两个文件发布：`package.json` 与 `lib/bin.js`；此外还要在该机器上准备 Koffi 与 ripgrep 安装。把两个文件复制到例如 `C:\dsh-endpoint` 的目录，`bin.js` 保持在 `lib\` 下；在发布清单落位之前，先在该目录里从 npm 安装这两个包：它们的原生二进制来自 npm 在安装时按平台选择的可选包，而发布清单里含有 npm 无法解析的 workspace 依赖。

```text
mkdir C:\dsh-endpoint
cd C:\dsh-endpoint
npm install --no-save koffi@3.1.1 @vscode/ripgrep@1.18.0
copy <host-path>\package.json .
copy <host-path>\lib\bin.js lib\
dsh-endpoint-helper --port 3082 --secret-file C:\dsh-endpoint\secret
```

`dsh-endpoint-helper` 是包的 bin；当该 shim 不在 `PATH` 上时，`node lib\bin.js` 接受同样的选项。发布之后，在该目录执行 `npm install @deepseek-ai/dsh-endpoint-helper` 会安装同样的布局与 shim。首次运行会创建 secret 文件，父目录权限为 0700、文件权限为 0600，把值以 `generated secret: <secret>` 打印一次，并用 `icacls /inheritance:r /grant:r "<account>:F"` 把它限制到部署账户。之后的运行只读取文件、只打印 `secret file: <path>`，从不改写或轮换它。

在 npm 12 上，上面的 `npm install` 会为 Koffi 打印 `npm warn install-scripts`，因为 npm 12 阻止了该包的 install script。这个警告不影响部署：Koffi 的原生二进制来自平台对应的可选包（`@koromix/koffi-win32-x64`），不运行该脚本也能加载；ripgrep 的可选二进制包同理。

helper 可以监督自己：`dsh-endpoint-helper --install-service` 注册一条属于部署账户的计划任务，每五分钟重复一次并在 helper 退出后重新启动它，`--uninstall-service` 删除该任务。[helper 包](../../packages/experimental/endpoint-helper/README.zh.md#service-supervision)说明了它所需的会话条件与接受的启动延迟。

### 在宿主机上

把打印出的 secret 放进 `@deepseek-ai/dsh-endpoint` 配置，并挂载部署所用的 provider：

```yaml
- id: endpoint
  name: '@deepseek-ai/dsh-endpoint'
  config:
    host: 127.0.0.1
    port: 3082
    secret: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
- id: files
  name: '@deepseek-ai/dsh-fs-endpoint'
  config:
    allowedRoots:
      - C:\projects\workspace
- id: processes
  name: '@deepseek-ai/dsh-subprocess-endpoint'
- id: pwsh
  name: '@deepseek-ai/dsh-pwsh-endpoint'
  config:
    cwd: C:\projects\workspace
```

这些 provider 声明 `inject = ['endpoint']`，因此这一条认证通道同时服务文件系统、subprocess 与 PowerShell provider。挂载 `tool-fs-search` 的部署在 `ripgrepPath` 里写 `rg`，由 helper 安装的 `@vscode/ripgrep` 提供；部署把 ripgrep 装在别处时，绝对路径仍然有效。

受限命令的部署挂载 `@deepseek-ai/dsh-windows-endpoint/sandbox` 与 `@deepseek-ai/dsh-pwsh-endpoint/sandbox`，并设置 `runnerCommand: 'C:\Program Files\nodejs\node.exe;C:\dsh-endpoint\lib\bin.js'`，让 runner 与命令在同一个容器内启动。runner 会自行在 workspace 上授予 profile SID，并把已验证的授权记录在 profile 的 scratch 目录；另外两类授权属于部署期，因为它们都无法在大目录树上按会话重复。为 workspace 的每个中间祖先目录一次性授予仅目录的 all-application-packages 读取与遍历权限：

```text
icacls C:\projects /grant "*S-1-15-2-1:(RX)"
```

这条规则逐个作用于中间祖先：`C:\projects\repo\app` 这样的 workspace 需要在 `C:\projects` 与 `C:\projects\repo` 上各授权一次，而本身直接位于盘符根目录下的 workspace（例如 `C:\projects`）不需要任何此类授权。位于未授权祖先之下的 workspace 会把 PowerShell 的位置解析到 `C:\`，相对路径在那里失败。在验收机上实测，`C:\projects` 上的这一条仅目录规则耗时约 200 秒，与传播式授权相同，因此这一步是部署工作。为 helper 安装的 ripgrep 目录授予带文件继承子句的读执行权限，正是它让受约束的 shell 能启动 `rg.exe` 而不只是找到它：

```text
icacls C:\dsh-endpoint\node_modules\@vscode\ripgrep-win32-x64\bin /grant "*S-1-15-2-1:(OI)(RX)"
```

helper 已经把这个目录放进它启动的每个 shell（包括受约束的 shell）的 `PATH` 前面，因此这条授权才是裸 `rg` 在受限下可用的条件；仅目录的授权能让 `Get-Command rg` 解析成功，启动却以 `Access is denied` 失败。

### 网络暴露

`--bind` 默认为 `127.0.0.1`。从宿主机通过 SSH 隧道或端口转发访问 helper，并让宿主机配置指向转发后的地址；预共享密钥是唯一的认证手段、没有前向保密，不应通过绑定网络接口把它发布出去。

设置 `--reverse-ssh-host` 与 `--reverse-ssh-remote-port` 后，helper 可以自行建立该转发：[`dsh-endpoint-helper`](../../packages/experimental/endpoint-helper/README.zh.md) 启动一个带反向端口转发的受监督 OpenSSH 客户端，要求非交互认证与已知主机密钥，并在进程退出后重启。宿主机端点配置仍指向 SSH 服务器上的转发地址；[端点 helper README](../../packages/experimental/endpoint-helper/README.zh.md)列出隧道选项。

使用 `ssh -L` 的转发需要服务器支持 `direct-tcpip`；验收部署的 2225 端口 simple-ssh 服务器会以 `unknown channel type` 拒绝，随后 TLS 握手重置。该部署改用第二个 tunnel client 转发端点：`tunnelx-client.exe -conf C:\dsh-endpoint\client-accept-3082.yml` 定义从远端 3082 到 helper `127.0.0.1:3082` 的隧道 `endpoint-accept`，同时不改动 `C:\projects\client.yml` 及其 ssh/NFS 隧道。转发用的监听端口由宿主机上的 tunnel 服务器持有，因此在该 client 注册之前端口显示为关闭。

### 验收

`scripts/verify-windows-endpoint.ts` 是端点验收驱动脚本：它在宿主机上启动真实组合，通过转发地址连接到已启动的 helper，用面向模型的 `pwsh` 与文件系统工具操作远端文件与进程，经目录浏览器 browse 后端新建一个目录，通过 `ctx.subprocess` 启动并解析一个 Windows 内置可执行文件，并覆盖 PSK 不匹配与 provider 切换后的 schema 检查。`shell-path-ripgrep` 场景要求远端 shell 的 `Get-Command rg.exe` 给出与 `ctx.subprocess.resolveExecutable('rg')` 相同的路径，因此打包的 ripgrep 必须进入 shell 继承的 `PATH`，而不只是 resolve 查询。传入 `--runner-command '<node>;<bin.js>'` 会启动第二个挂载了受限执行器的组合并运行 AppContainer 场景：root 内的受限写入在完整强制下成功，root 外的受限写入报告沙箱拒绝标记，派生的子进程继承受限令牌，由 `write` 工具、绝对路径受限脚本执行与 `read` 工具组成的工作流不被拒绝地完成，受约束的 shell 通过 `PATH` 解析并启动 `rg`，`appcontainer-profile` wire 操作在在线 helper 上创建、释放并收养配置文件。当被测试的 workspace 位于未授权的祖先之下时，最后这个场景会报告 `SKIP` 并指出祖先授权步骤，因为缺少的授权会在任何命令运行前移除 shell 的工作目录。运行 `pnpm run verify:windows-endpoint --host 127.0.0.1 --port 3082 --secret-file <path> --root C:\projects\workspace`，每个场景打印一行 `PASS`、`FAIL` 或 `SKIP`，最后打印 `SUMMARY <passed>/<total> scenarios passed (<skipped> skipped)`。在 workspace 直接位于盘符根目录下的验收部署上，驱动脚本运行 20 个场景。

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.zh.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxendpoint--endpointconnection"></a>

### `ctx.endpoint` — `EndpointConnection`

Connection service registered as `ctx.endpoint`.

Providers declare `inject = ['endpoint']`, so the service is ready before they load and is disposed after them; its disposal closes the shared channel, and the remote kill-on-close Job Objects terminate every process tree that channel carried.

```ts cordis-catalog
/**
 * The channel providers share: the open one, the one being opened, or a fresh authenticated one.
 * @returns the session to send primitives over.
 * @throws EndpointExecutionError when the service was disposed, or EndpointTransportError when the
 *   secret, deadline, or handshake cannot be used.
 */
connect(): Promise<EndpointSessionApi>

/**
 * Close the shared channel and wait until it is closed.
 * @returns a promise that settles once the socket closed; idempotent.
 */
dispose(): Promise<void>
```

Source: [`packages/experimental/endpoint/src/index.ts`](../../packages/experimental/endpoint/src/index.ts)
<!-- END GENERATED cordis-surface -->
