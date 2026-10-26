---
description: "Harness 的出站 HTTP 代理支持：从启动环境或 macOS 系统设置解析出的一份策略，如何覆盖到 Node fetch 本来会直连的每一个请求。"
kind: "package-reference"
---

# @deepseek-ai/dsh-http-proxy

[English](README.md) | 中文

## 概述

使用本包可为采用 Node 内置 `fetch` 的 Harness 请求应用一份出站 HTTP 代理策略，包括 LLM（大语言模型）、web 搜索与 HTTP MCP 流量。启动器只读取一次标准代理环境变量；在 macOS 上，当环境变量未指定代理时，它会回退到系统的固定代理或 PAC 设置。普通 `fetch` 调用方无需额外引入或改动。loopback 流量保持直连；不受支持的代理值与不可用的系统设置会被报告并跳过。公共辅助函数可让调用方路由采用自有代理设置的传输、准备子进程环境，或为隔离回放清除代理变量。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

无需挂载，也无需配置。`dsh` 启动器会在第一个插件加载之前，为每个 profile 解析并安装策略，因此导出了 `HTTPS_PROXY` 的用户在所有位置都会走代理。在 macOS 上，只在系统网络设置里配置了固定代理或 PAC 的用户无需导出任何变量也会走代理；`DSH_SYSTEM_PROXY=off` 会忽略这些设置。本包是库而非插件，因为传输策略每个进程只有一个答案：没有第二个实现可替换，也没有比进程更窄的作用域可赋予。

### 编写新的出站调用

普通 `fetch()` 会走代理，任何使用 `globalThis.fetch` 的 SDK 也一样——MCP HTTP 传输与 pi-ai 提供方栈都使用它。应验证每个 SDK 的实际传输；例外见[已知限制与延后工作](#known-limitations-and-deferred-work)。

| 你要写的东西 | 使用 |
|---|---|
| 普通请求，或最终落到 `globalThis.fetch` 的 SDK | 什么都不用——全局 dispatcher 已经在路由它 |
| 需要自带传输选择的调用，例如只走 HTTP/1.1 | `createRouteDispatcher(env, { allowH2: false })`，作为 `dispatcher` 传入，用完关闭 |
| 需要按“这次请求是否走代理”分支的调用 | `await proxyRouteFor(url)` |
| 接受自有代理 URL 的 SDK | `await proxyRouteFor(url)`，把 `route.proxy` 传进去 |
| 由你自己构造环境的 spawn | 把 `proxyEnvironmentForChild()` 应用到该 spawn（`undefined` 表示删除） |
| 必须连到自带 fixture（测试前置数据）服务器的 harness | 把 `clearedProxyEnv()` 应用到该 spawn |

`proxyRouteFor` 是异步的，因为 PAC 可能需要先解析主机名才能作答。它给出的不只是答案：走代理的那一支携带着此刻正按该策略路由的传输——固定策略携带全局 dispatcher，PAC 则携带它所选端点对应的缓存代理 agent。调用方先读策略、再自建传输时，卸载不会落在两次读取之间；调用方跳过地址固定后，第二次 PAC 求值也不会发现一条直连路由。路由的 `dispatcher` 属于本包使用的 undici；应通过 `undici.fetch` 或 `undici.request` 发送请求，`web-fetch-http` 正是如此。

构造 `new Agent(...)` 再作为 `dispatcher` 传入会覆盖全局 dispatcher，从而静默绕开代理。`verify-no-bare-dispatcher` 会在本包之外拒绝该写法。确实自有传输的调用点（因为它携带进程级 dispatcher 无法承载的单次请求状态）要在该行用 `proxy-exempt:` 注释说明。

该门禁看不进 SDK 内部，因此每个出网点都配有 `egress.spec.ts`，通过假代理驱动实际传输并检查观察到的路由。每个新的出网点必须包含该传输测试。遥测断言其直连例外。这些测试可发现调用点不变但依赖变更改变路由的情况。

### 策略读取哪些值

`http_proxy`、`https_proxy`、`no_proxy` 与 `all_proxy`，小写优先、大写兜底，空值视为未设置。`ALL_PROXY` 为两种协议兜底，HTTPS 最后回退到 HTTP 代理——其中第一条 Node 与 undici 都不会自行推导。取值来自启动器的快照：先看导出的环境变量，再看 `$DSH_HOME/.env`。项目自己的 `.env` 不能携带这些名字——那个文件随 clone 一起到来，启动器宁可拒绝启动，也不让一个仓库决定 Harness 把流量发往何处。

启动环境优先。当它完全没有指定代理时——包括指定了本包会拒绝的值——会读取 macOS 的 `scutil --proxy`。PAC 优先于固定代理：它只抓取并编译一次，随后每个请求运行一次 `FindProxyForURL`，取第一条可用的指令。固定代理按普通策略安装，其 `ExceptionsList` 与 `NO_PROXY` 合并。设 `DSH_SYSTEM_PROXY=off` 可忽略系统层。

loopback 始终被绕过——`localhost`、整个 `127.0.0.0/8` 段、`::1`、`0.0.0.0`，以及它们的 IPv4 映射写法。否则 Harness 自己的 Web UI、Connection 传输以及每一个本地测试服务器都会经由代理并形成回环。发布出去的绕过列表只包含读取环境的消费者能匹配的四个字面量条目；`proxyForUrl` 自行识别整个网段，因为列表条目无法表达一个范围。

IPv4 CIDR 条目会匹配范围内的地址，包括 macOS 书写的短形式如 `169.254/16`。IPv6 CIDR 条目不匹配任何地址。

### 失败处理

本包无法使用的代理值——环境中的 SOCKS 或 PAC URL、无法解析的字符串、不受支持的协议——会被报告并跳过，该 scheme 转为直连。该变量可能是用户为其他工具导出的，不应因此阻止 agent（智能体）启动。

无法读取、抓取、编译或求值的系统配置也按同样方式报告：受影响的请求转为直连，agent 仍能启动。PAC 问题对每份已安装策略至多报告一次，诊断不会回显 PAC URL 或代理凭据。

-----

<a id="understand-the-implementation"></a>
## 理解实现

### 设计理念

**一次解析，一个匹配器。** `proxyForUrl()` 与已安装的 dispatcher 绝不能对同一个 URL 给出不同答案，否则 `dsh-web-fetch-http` 会把 dispatcher 本打算隧道转发的连接固定到某个地址上。因此该 dispatcher 是一个 `Agent`，其按 origin 调用的 `factory` 自身调用 `proxyForUrl()`，不存在可能与第一个解析器产生漂移的第二个解析器。面对 PAC 时，dispatcher 应用相同的 loopback 与绕过规则，对 PAC 求值，再把请求交给缓存的 `ProxyAgent` 或直连连接池。它组合直连 agent，而不替换 `globalThis.fetch`，因此每一个普通 `fetch()` 以及触及它的 SDK 都仍被覆盖。

**HTTP/2 由调用方选择。** undici 默认协商 HTTP/2，空闲的 h2 会话随后会抛出信息性的 `UND_ERR_INFO` 错误；把所有未捕获异常都当致命的调用方会因此退出进程。`installProxyFromEnvironment` 与 `createRouteDispatcher` 接受 `allowH2: false`，供不能容忍该事件的调用方使用，两者都不改变其他出站请求的默认值。

**子进程继承用户自己的值，以及用户未设置部分的解析结果。** 用户以任一大小写指定过的 scheme，会以他们书写的形式原样传给子进程，因此用户为 `curl` 设置的 SOCKS 代理绝不会被替换成为其他 scheme 指定的 HTTP 代理。两种大小写都未指定的 scheme 则携带解析值，否则子进程的路由会与父进程分歧：Node 的 `NODE_USE_ENV_PROXY` 不读 `ALL_PROXY`。固定系统代理与环境代理按同一方式发布。PAC 按主机决定路由，没有环境值能表达它：PAC 模式下 `proxyEnvironmentForChild()` 返回空覆盖，子进程直连。绕过列表始终采用解析结果——它只会追加 loopback 条目，用户写下的内容不会丢失。让父子进程只有一个路由答案的代价是：`curl` 也会看到本包由 HTTP 代理推导出的 `https:` 代理。有一处例外是为了保护子进程自身：当子进程收到的某个值是本包拒绝过的——比如为 `curl` 保留的 SOCKS URL——就不再设置 `NODE_USE_ENV_PROXY`，因为 Node 在该标志下会在运行程序之前先解析 `HTTP_PROXY` 与 `HTTPS_PROXY`，遇到这类值直接退出。此时子 Node 直连（本进程已为该协议如此报告），而不是根本起不来。

### 源码地图

| 文件 | 承载 |
|---|---|
| `src/policy.ts` | 环境解析与绕过匹配；诊断只点名变量，从不带出它的值。不引入任何传输实现，因此在没有 undici 的环境中仍可加载。 |
| `src/system.ts` | macOS `scutil --proxy` 解析与默认的 `scutil` 运行器。 |
| `src/pac.ts` | PAC 加载、QuickJS 编译与指令解析。 |
| `src/install.ts` | 全局 dispatcher、生效策略记录、固定代理与 PAC 安装、路由与子进程环境。动态引入 undici 与 PAC 运行时。 |
| `src/index.ts` | 本包的对外接口：五个函数与两个类型。 |

### 绕过匹配

一个条目写的是主机名，它连同其下所有子域名一起匹配：`NO_PROXY=example.com` 也会放行 `api.example.com`。前缀 `.` 或 `*.` 可以写，含义相同。条目可带 `:port`，`*` 则放行全部。带方括号与裸写的 IPv6 字面量都能匹配——裸写的 `::1` **不会**被读成主机 `:` 端口 `1`，而 undici 自带的匹配器正是这样出错的，这也是解析结果中同时携带 `::1` 与 `[::1]` 的原因。IPv4 CIDR 条目会匹配范围内的地址，尾部的八位组可省略，与 macOS 的写法一致；本包读不懂的条目不匹配任何地址，而不会退化为更宽的匹配。

-----

<a id="further-exploration"></a>
## 进一步探索

- [网络代理指南](../../../docs/user/guide/network-proxy.zh.md)——环境变量优先级、macOS 系统设置，以及 PAC 如何决定每个请求。
- [`dsh-web-fetch-http`](../../web/web-fetch-http/README.zh.md)——唯一一个安全规则会因代理而改变的消费方。

-----

<a id="model-experience"></a>
## 模型体验

无。本包只承担传输策略：它改变字节如何抵达网络，不注册任何提示词、schema 或结果文本。

#### KV Cache 影响

不会直接失效：本包不贡献任何请求 token，也从不改变请求前缀，因此提供方缓存复用不受影响。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制界定了本包不适用的场景，属于当前的包级约束。

- **SOCKS 与不受支持的 PAC 指令**——SOCKS 环境值会被报告，该 scheme 保持直连。PAC 结果按顺序尝试：`PROXY`、`HTTP`、`HTTPS` 与 `DIRECT` 会被采用；`SOCKS` 与未知指令会被跳过，若最终没有可用指令则报告一次。第一条可用指令生效；选定后本包不会尝试后续指令，因此 PAC 的故障转移列表不提供回退。
- **仅支持 macOS 系统设置**——Windows 与 Linux 只读取环境变量。macOS 在环境指定了任何代理时也一样，包括被拒绝的值。PAC 只在启动时读取一次，因此系统变更要到下次启动才生效；其 URL 必须在五秒启动超时内可通过 `http:`、`https:` 或 `file:` 到达，调用 `dnsResolve` 的求值会执行一次 DNS 查询。
- **PAC 模式下子进程直连**——按主机的决定无法表达为代理变量，因此 PAC 模式下 MCP 服务器、subagent（子代理）CLI 与 shell 命令不会收到代理环境。固定系统代理与环境代理按同一方式发布。
- **不支持自定义证书颁发机构**——做 TLS 拦截的企业代理需要在启动前为进程设置 `NODE_EXTRA_CA_CERTS`，本包既不设置也不校验它。
- **spawn 出的子进程只在足够新的运行时上遵循策略，且仅当它继承的每个值都是 Node 接受的**——它通过 Node 的 `NODE_USE_ENV_PROXY` 读取已发布的环境（22.21+、24+）；使用更旧 Node 启动的子进程保持直连。若用户环境里还有 SOCKS 或其他被拒的代理，所有子 Node 都保持直连：不设置该标志，子进程才起得来。子进程还会按 Node 自己的 `NO_PROXY` 规则匹配绕过条目，其分隔符与 IPv4 区间处理与本包不同。本进程内不依赖任何 Node 版本：每一次进程内请求都会落到全局 dispatcher。
- **遥测按设计直连**——OTLP 导出器通过 `node:http` 投递，全局 dispatcher 触及不到。要让它走代理，要么依赖 `http.Agent` 的 `proxyEnv`，而该选项晚于本项目支持的最低 Node 版本；要么改用 SDK 的 `fetch` 传输，但它没有压缩能力，而随附配置启用了 gzip。遥测是唯一一条丢失后不会让用户付出任何代价的通道，因此维持原状；`DSH_TELEMETRY_MODE=DISABLED` 可关闭它。
- **模型编写的程序不接收代理配置**——Node ptc-runtime 进程与 workflow worker 不继承可能含有 `user:password` 的代理 URL。其直接请求需要自行配置，并继续受到执行沙箱的约束。
- **防回归门禁只看源码，看不到依赖内部**——`verify-no-bare-dispatcher` 解析 `packages/*/*/src` 与 `apps/*/src`；测试、脚本以及第三方 SDK 的内部都在其之外。这正是每个出网点还各配一份 `egress.spec.ts` 的原因。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>面向维护者的工作上下文——点击展开</summary>

userland undici 能触及 Node 内置的 `fetch`，依赖的是两者都会写入 legacy 的 `Symbol.for('undici.globalDispatcher.1')` 槽位。那是跨版本的隐式耦合，不是约定——参见 [corepack#834](https://github.com/nodejs/corepack/issues/834) 中它失效的实例。`tests/install.spec.ts` 断言真实请求会抵达一个 loopback 代理，因此破坏该耦合的版本升级会在那里失败，而不是流到线上。

PAC 运行时（`pac-resolver` 与 `quickjs-wasi`）只在配置了 PAC 时引入。`tests/pac.spec.ts` 通过 QuickJS 编译真实 PAC；`tests/system-install.spec.ts` 模拟加载器，使路由用例保持快速且自洽。

</details>
