---
description: "可部署的 Windows 执行端点 helper：首跑生成带受限 ACL 的 secret、PSK 监听器、文件系统与 subprocess 请求族，以及 dsh-endpoint-helper 命令。"
kind: "package-library"
---

# @deepseek-ai/dsh-endpoint-helper

[English](README.md) | 中文

## 概述

本包是一台 Windows 机器为 Harness 宿主机运行的那个进程。它读取或生成 256-bit 端点 secret，把 secret 文件限制到部署账户，监听一条 PSK TLS 连接，并为每条被接受的通道接上 `spawn`、`read-stream`、`kill` 原语以及文件系统与 subprocess 请求族。`dsh-endpoint-helper` 命令让运维人员直接运行它，库侧则导出 `startEndpointHelper` 供嵌入进程调用。同一条命令还能把 helper 注册成每五分钟重新启动它的计划任务。它是 [`dsh-windows-endpoint`](../windows-endpoint/README.zh.md)、[`dsh-fs-endpoint`](../fs-endpoint/README.zh.md)、[`dsh-subprocess-endpoint`](../subprocess-endpoint/README.zh.md) 与 [`dsh-endpoint`](../endpoint/README.zh.md) 的部署入口。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [已知限制与延后项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

### 何时使用

在拥有 workspace 的 Windows 机器上运行本包。宿主机保留模型、Session 日志与模型可见工具；helper 只负责监听并执行宿主机发来的请求。

当部署应当自行生成 secret、绑定 loopback，并在没有组合层的情况下接入文件系统请求族时，选择本包，而不是手写一个进程入口。已经拥有自身启动与监督逻辑的嵌入进程可以直接调用 `startEndpointHelper`。

没有任何 `cordis.yml` 行会命名本包。它是一个进程，不是插件，因此没有 profile 挂载它。

### 运行 helper

| 选项 | 默认值 | 含义 |
|---|---|---|
| `--port <n>` | `3082` | 监听的 TCP 端口；1 到 65535 |
| `--bind <addr>` | `127.0.0.1` | 绑定的网络接口 |
| `--secret-file <path>` | `<dsh home>/endpoint/secret` | 读取或创建的 secret 文件；按原样使用，不展开 `~` |
| `--show-secret` | 关闭 | 打印 secret 后退出，不监听 |
| `--install-service` | 关闭 | 注册监督该 helper 的计划任务后退出 |
| `--uninstall-service` | 关闭 | 删除该计划任务后退出 |
| `--service-task-name <name>` | `dsh-endpoint-helper` | 两个 service 选项创建或删除的任务名 |
| `--reverse-ssh-host <host>` | 关闭 | SSH 服务器主机或别名；设置后启用 helper 的反向 SSH 隧道 |
| `--reverse-ssh-port <n>` | OpenSSH 配置 | SSH 服务器端口 |
| `--reverse-ssh-user <user>` | OpenSSH 配置 | SSH 用户 |
| `--reverse-ssh-identity-file <path>` | OpenSSH 配置 | 私钥文件 |
| `--reverse-ssh-program <path>` | `ssh` | OpenSSH 客户端可执行文件 |
| `--reverse-ssh-remote-bind <addr>` | `127.0.0.1` | SSH 服务器上转发端口的绑定地址 |
| `--reverse-ssh-remote-port <n>` | 与 `--reverse-ssh-host` 同时必填 | SSH 服务器上打开的端口 |
| `--reverse-ssh-retry-ms <n>` | `5000` | 隧道进程退出后的重启延迟 |
| `--appcontainer-runner ...` | 关闭 | host 侧 AppContainer provider 用来执行一条受约束命令的私有首参模式；不支持人工使用 |
| `--help` | — | 打印用法后以 0 退出 |

```text
dsh-endpoint-helper --port 3082 --secret-file C:\dsh-endpoint\secret
```

同时接受 `--flag value` 与 `--flag=value` 两种写法；表格未列出、且不是私有首参 `--appcontainer-runner` 的任何选项都会被拒绝，错误消息里带有该选项。SIGINT 与 SIGTERM 会关闭监听器与所有已打开的通道并以 0 退出，用法错误以 2 退出，启动失败会打印错误并以 1 退出。

`--appcontainer-runner` 模式是 host 侧 `AppContainerFileSystemSandbox` provider 借助同一份已复制的 `lib/bin.js` bundle 驱动一条受约束命令的方式。它从后续参数读取 profile 名与 SID、策略模式、workspace、scratch 目录与被包装的参数表，授予 profile SID 的文件访问权限，并在该 profile 中启动子进程。runner 在子进程运行前失败时向标准错误打印 `dsh-appcontainer-run: <detail>` 并以 127 退出。

成功启动时按顺序打印三类行：`secret file: <path>`、文件刚创建时的 `generated secret: <secret>`，以及 `listening on <bind>:<port>`。之后随客户端到达打印连接行。

<a id="service-supervision"></a>
### 服务监督

`--install-service` 注册一个计划任务，而不是直接监听。任务从 helper 自身目录运行同一个 Node 可执行文件，并带上 `--port`、`--bind`、绝对的 `--secret-file` 与任意反向 SSH 隧道选项，因此被监督的启动复现了本条命令收到的设置。它以安装账户的交互令牌运行：不保存凭据，注册无需提权，只在该账户的会话中启动，并在账户注销或被强制终止时停止。

触发器每五分钟重复一次，且已有 helper 在运行时忽略这次启动，因此退出的 helper 会在下一次重复时回来，最多五分钟后，两个 helper 也绝不会共用同一个端口。任务没有执行时限，不会因为使用电池而停止，并设置了 `StartWhenAvailable`。重复本身就是全部恢复机制：在验收机器上，Task Scheduler 的失败重启策略并没有重试被杀掉或以非零码退出的 action，因此任务里不带该策略。验收测了注册后的首次计划启动，以及五分钟后把被结束的 helper 重新拉起的重复；注销、重新登录与断电重启都没有实测。

任务没有控制台，因此 `--install-service` 会在注册前先创建 secret，并像首次运行那样打印 `secret file:` 与 `generated secret:`；请在任务首次启动前把该值复制进宿主机配置。`--uninstall-service` 按名称删除任务，`--service-task-name` 用来命名另一个部署的任务。这两个选项在 Windows 之外的任何平台都会被拒绝，也不能与 `--show-secret` 或彼此组合。

### 首次运行与 secret

首次运行会创建 `<dsh home>/endpoint/secret`，父目录权限为 0700，文件权限为 0600。文件内容为 32 个随机字节写成的 64 个小写十六进制字符，末尾带一个换行；helper 会把这个值打印一次，便于运维人员复制到宿主机配置。在 Windows 上，随后用 `icacls <path> /inheritance:r /grant:r "<account>:F"` 收紧该文件：移除继承条目，只给部署账户完全控制。其他平台改为应用文件权限。

之后的运行会读取已存在的文件、去掉首尾空白，并校验它恰好是 64 个十六进制字符，大小写都接受并把值规范为小写。它从不改写该文件，也从不背着宿主机配置轮换 secret。需要轮换时，删除文件、重启 helper，并把新值复制到宿主机配置。

内容不合法会让启动失败。错误会指出文件路径，并说明文件为空、字符数是多少，或含有 `0-9a-f` 之外的字符；它从不打印 secret 值，helper 写出的日志行里也不会出现该值。

`--show-secret` 打印 `secret: <secret>` 后不监听直接退出，运维人员用它读取已经部署好的 secret。

### 部署布局

发布包以两个文件的形式复制到 Windows 机器，并另用两条 npm 安装把 Koffi 与 ripgrep 放在旁边：

| 条目 | 内容 |
|---|---|
| `package.json` | 发布清单；Node 从中读取 `"type": "module"` 与 bin 映射 |
| `lib/bin.js` | 打包产物；除 Koffi 之外的所有依赖都在其中 |
| `node_modules/koffi` | 在 Windows 机器上从 npm 安装的 Koffi |
| `node_modules/@vscode/ripgrep` | 在 Windows 机器上从 npm 安装的 ripgrep；helper 把它的目录加入子进程 `PATH` |

构建把 Koffi 标记为外部依赖，因此它留在打包产物之外：打包进来的 [`dsh-windows-endpoint`](../windows-endpoint/README.zh.md) 在创建第一个 Job Object 时通过 `createRequire` 加载它，打包进来的文件系统 provider 的 Windows ACL 路径也按名字 import 它。它的原生二进制来自 npm 在安装时按平台选择的可选包，因此必须安装在运行 helper 的机器上。缺少 Koffi 只会让第一次 `spawn` 失败，不会影响监听器。

ripgrep 是第二条可选安装。helper 启动时从自己的目录解析 `@vscode/ripgrep`，并把该包的可执行文件目录加到每个 spawn 进程继承的 `PATH` 前面，因此远端组合在 `dsh-tool-fs-search` 的 `ripgrepPath` 里写 `rg` 即可，不必给绝对路径。没有安装该包时 helper 仍然启动并服务其余全部原语：它只打印一行 `ripgrep:`，此后的远端搜索需要显式指定可执行文件。

先在部署目录里安装 Koffi，再放入 helper 文件，这样 npm 就不会读取含有 workspace 依赖的清单：

```text
mkdir C:\dsh-endpoint
cd C:\dsh-endpoint
npm install --no-save koffi@3.1.1 @vscode/ripgrep@1.18.0
copy <host-path>\dsh-endpoint-helper\package.json .
copy <host-path>\dsh-endpoint-helper\lib\bin.js lib\
node lib\bin.js --port 3082
```

### 宿主机配置

把 secret 放进宿主机的 `@deepseek-ai/dsh-endpoint` 配置，并为每个执行 seam 挂载一个 provider：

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
```

这些 provider 声明 `inject = ['endpoint']`，因此共享通道在首次使用时打开。连接设置见[端点连接](../endpoint/README.zh.md)，allowed roots 见[端点文件系统](../fs-endpoint/README.zh.md)，shell provider 见[PowerShell 端点执行器](../pwsh-endpoint/README.zh.md)。

在 Windows 上，helper 还负责 AppContainer profile 生命周期：启动时清扫名称以 `dsh-ac-` 开头的每个 profile，每条通道提供 `appcontainer-profile.ensure` 与 `appcontainer-profile.release` 请求族，关闭 helper 时删除它仍跟踪的存活 profile。清扫与清理失败只记录日志，不会停止监听器或关闭流程。

### 网络暴露

`--bind` 默认为 `127.0.0.1`，因此 helper 只接受来自该 Windows 机器的连接。预共享密钥是唯一的认证手段：没有证书、没有前向保密，一个 secret 只授权一台宿主机。从宿主机通过隧道访问 helper，而不要绑定网络地址：

```text
ssh -N -L 3082:127.0.0.1:3082 <user>@<windows-machine>
```

把宿主机配置里的 `host` 与 `port` 指向转发后的套接字（上面的 `127.0.0.1:3082`）。绑定局域网地址会把这个静态对称密钥发布到该网络；不要为了省掉隧道而这么做。

也可以由 helper 自己建立隧道：设置 `--reverse-ssh-host` 与 `--reverse-ssh-remote-port`。helper 用 `-N -T` 与 `-R <remote-bind>:<remote-port>:<helper-bind>:<helper-port>` 运行配置的 OpenSSH 客户端；认证、用户、端口与 known hosts 默认取自 Windows 账户的 OpenSSH 配置，隧道选项可以覆盖它们。helper 要求 `BatchMode=yes`、`ExitOnForwardFailure=yes` 与 `StrictHostKeyChecking=yes`，因此主机密钥必须已在客户端的 known-hosts 文件中，且认证不能交互提示。它会记录隧道诊断信息，在客户端退出后按 `--reverse-ssh-retry-ms` 重启，并在 helper 关闭时停止客户端。

```text
dsh-endpoint-helper --port 3082 --secret-file C:\dsh-endpoint\secret --reverse-ssh-host mac.local --reverse-ssh-remote-port 3082
```

把宿主机配置指向 `--reverse-ssh-remote-bind` 与 `--reverse-ssh-remote-port`（使用上面的默认值时是 `127.0.0.1:3082`）。helper 继续在 SSH 隧道内提供其 TLS-PSK 监听器；隧道只改变宿主机到达该监听器的方式。

### 验证

`scripts/verify-windows-endpoint.ts` 是端点验收驱动脚本。在仓库检出目录中针对已启动的 helper 运行它；它会通过一条真实的认证通道覆盖进程原语、各请求族与 AppContainer profile 操作。[Windows 执行端点子系统](../../../docs/subsystems/windows-endpoint.zh.md#deployment)给出完整的部署顺序，以及本包服务的验收标准。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部细节——点击展开</summary>

**一个进程、一个监听器、每条通道一个 helper。** `startEndpointHelper` 先校验并绑定监听器，然后为每条被接受的通道接上 `attachEndpointHelper({ channel, extensions: [createFileSystemExtension({ cwd }), createSubprocessExtension()] }, internals)`。每条通道拥有自己的文件系统与 subprocess extension，因此本地 provider 的锁、已打开的文本流与运行时 fiber 都会在该通道关闭时结束。helper 在通道结算时自行销毁；进程关闭则销毁每个 helper、关闭每条通道，并通过 transport 自己的 `close` 关闭监听器，因此重复关闭是一个会正常 resolve 的空操作。

**对端地址日志。** TLS 监听器在调用连接回调之前先报告对端套接字，因此 helper 为每个 `secureConnection` 地址排队，并为每条被接受的通道取走一个。日志行为 `connection accepted from <remoteAddress>` 与 `connection closed (<kind>)`；本地关闭或对端正常结束记为 `closed`，套接字或帧格式导致通道结束记为 `failed`。

**secret 处理。** `loadOrCreateSecret` 先读取文件：已存在的文件去掉首尾空白并校验后不会再被改动。文件不存在时，从 `randomBytes` 取 32 字节，以 `wx` 写入（避免截断另一个进程刚创建的文件），然后应用平台限制。校验错误携带文件路径、字符数与不合法字符范围，从不携带 secret 值——secret 出现在日志或错误报告里，是这次部署无法撤销的唯一泄漏。

**ACL 执行器。** `restrictSecretFileAcl` 接受可注入的执行器，使 Windows 参数列表可在任意宿主机上测试；它还接受可选的平台覆盖，让测试无需该命令即可模拟 `win32`。默认执行器不经过 shell 直接启动 `icacls`，并通过 `EndpointSecretError` 的 `SECRET_ACL_FAILED` 报告启动失败、非零退出码及其标准错误。

**被监督的任务。** `renderServiceTaskXml` 为一个交互令牌账户生成每五分钟重复一次的时间触发器，并把 `MultipleInstancesPolicy` 设为 `IgnoreNew`、打开 `StartWhenAvailable`、不设执行时限。它的 action 参数行用 `windowsCommandLine`（平台的 `CommandLineToArgvW` 语法）加引号，因此含空格的路径会作为单个参数抵达被启动的进程；单元测试把渲染出的这一行经仓库的拆分器往返，该拆分器实现同一套语法，验收部署的目录本身也含空格。注册时把 XML 写成带字节顺序标记的 UTF-16，因为 Task Scheduler 会照字面读取声明的编码；`schtasks` 返回后即删除该文件，调用失败时也照样删除。

**打包产物。** `tsdown.config.ts` 按普通外部依赖构建 `index`，并以 `noExternal: [/.*/]`、`external: ['koffi']` 与 `inlineDynamicImports` 构建 `bin`，因此部署只需复制一个文件。Koffi 保持外部，因为它的原生二进制属于安装它的机器；部署把它放在 `lib/bin.js` 旁边。`@vscode/ripgrep` 同样留在打包产物之外：[`src/ripgrep.ts`](src/ripgrep.ts) 用 `createRequire` 从部署目录解析它，因此平台二进制来自 Windows 机器上的 npm 安装，而不是构建宿主机。其他 workspace 包使用的 stage-3 装饰器由仓库构建所用的同一个 tsdown 装饰器插件降级。bin 的 banner 记录包名、版本与构建时的 Node 引擎范围。

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `startEndpointHelper`、通道接受、helper 接入与关闭生命周期 |
| [`src/secret.ts`](src/secret.ts) | 默认路径、首跑生成、校验与 ACL 限制 |
| [`src/ripgrep.ts`](src/ripgrep.ts) | 打包 ripgrep 的查找，以及 spawn 进程继承的 `PATH` 条目 |
| [`src/args.ts`](src/args.ts) | 命令行解析、类型化用法错误与帮助文本 |
| [`src/reverse-ssh.ts`](src/reverse-ssh.ts) | 反向 SSH 参数构造、进程日志、重启与关闭 |
| [`src/bin.ts`](src/bin.ts) | 可执行入口：输出行、信号关闭与退出码 |
| [`src/service.ts`](src/service.ts) | 计划任务 XML、`schtasks` 注册与删除 |
| `tests/` | 参数解析、secret 创建与复用、模拟 Windows ACL、用替身 `schtasks` 验证任务注册，以及真实临时端口上的通道往返 |

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [Windows 执行端点](../../../docs/subsystems/windows-endpoint.zh.md) —— 本包实现的传输、原语、共享连接与部署一节。
- [Windows 执行端点决策](../../../.agents/notes/implemented/architecture/2026-12-09-windows-remote-execution-endpoint.zh.md) —— 四层模型、认证决策与验收证据。
- [Windows 端点线路与原语](../windows-endpoint/README.zh.md) —— 本 helper 监听并分发的包。
- [端点文件系统](../fs-endpoint/README.zh.md) —— 本包接入其 helper 侧 extension 的 provider。
- [端点连接](../endpoint/README.zh.md) —— secret 配置进去的宿主机侧连接服务。
- [PowerShell 端点执行器](../pwsh-endpoint/README.zh.md) —— 部署中与文件系统 provider 配对的 `ctx.shell` provider。
- [执行环境](../environment/README.zh.md) —— 本包 `noExternal` 构建方式所遵循的既有单文件 daemon 打包产物。

## 已知限制与延后项

<a id="known-limitations-and-deferred-work"></a>

- **单个静态对称 secret** —— 一个 secret 双向认证、没有前向保密，轮换方式是删除文件并更新宿主机配置。第二台宿主机、按宿主机审计或自动轮换会推动端点转向 mTLS。
- **命令没有 confinement** —— helper 以部署账户的权限运行，AppContainer profile 只作为状态管理；shell 执行器跑的命令仍能触达该账户可达的一切。Allowed roots 在 provider 侧限制模型提供的文件系统路径。
- **Windows ACL 不可携带** —— 把 secret 文件复制到另一个账户或另一台机器不会带上该限制。在目标机器上运行一次 helper，或重新执行 `icacls`。
- **Koffi 需手工安装** —— 打包产物没有它也能启动，但第一次 `spawn` 需要 `lib/bin.js` 旁边的 `node_modules/koffi`；helper 不负责安装或修复它。
- **ripgrep 需手工安装** —— helper 只把 npm 安装的 `@vscode/ripgrep` 加入子进程 `PATH`；没有它时远端搜索必须显式给出 `ripgrepPath`。
- **loopback 需要隧道** —— 默认绑定没有证书路径，因此从另一台机器访问 helper 需要宿主侧 SSH 端口转发、helper 的反向 SSH 隧道或等价隧道。没有中继、发现或 TLS 回退。
- **监督需要已登录账户** —— 注册的任务通过交互令牌运行，因此只有安装账户登录时才启动，账户注销时停止。没有开机即启动，也不为其他账户启动，且登录后的首次启动没有实测。需要任何人登录前就运行 helper 的部署应在 `lib/bin.js` 之外自行提供监督。
- **没有配置文件或环境变量覆盖** —— 每个设置都通过命令行选项传入，`--secret-file` 按原样使用，因此由 shell 计算出的路径必须已经展开。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作备注——点击展开</summary>

无。

</details>
