# Agent Note: macOS 系统代理设置驱动出站路由

Status: implemented

[English](2026-10-26-macos-system-proxy.md) | 中文

## 问题

Harness 只从启动环境解析出站代理配置。Node 的 `fetch` 本身会忽略该环境，而运行时中没有任何部分读取操作系统的代理设置。在促使本次改动的机器上，macOS 报告的是 PAC（`ProxyAutoConfigEnable = 1`，`http://127.0.0.1:1088/proxy.pac`），没有固定代理。该 PAC 把 `api.deepseek.com` 送往 `PROXY 127.0.0.1:1087`，同时让 `baidu.com` 与 loopback 直连，因此需要的是能理解 PAC 的客户端，而不是一个固定端点。[环境代理策略](2026-08-27-outbound-proxy-policy.zh.md)曾基于三项实测拒绝读取操作系统设置：`scutil --proxy` 在其作者机器上什么也没找到、操作系统的绕过列表带有 CIDR 条目、并且还需要第二个匹配器。第一项是机器相关的；后两项在本次改动中得到处理。

## 决定

- **解析顺序是环境、macOS 系统设置、直连。** 启动快照中任何非空的 `http_proxy`、`https_proxy` 或 `all_proxy` 都会阻止系统探测，包括本包会拒绝的值：指定某个 scheme 是用户的选择，被拒绝的值会让该 scheme 保持直连。`DSH_SYSTEM_PROXY=off` 会跳过系统层。
- **系统读取器是 `scutil --proxy`。** 启用的 PAC 优先于固定代理。固定 HTTPS 代理会回退到 HTTP 代理；`ExceptionsList` 条目与 `NO_PROXY` 合并。某个机制已启用却没有可用的主机和端口时会被报告，agent 转为直连。
- **PAC 只加载并编译一次，随后按请求求值。** `pac-resolver` 在 QuickJS WASM 沙箱（`quickjs-wasi`）中编译 `FindProxyForURL`，且仅在配置了 PAC 时引入加载器。第一条可用指令生效：`DIRECT` 表示直连，`PROXY`、`HTTP` 与 `HTTPS` 会创建 undici `ProxyAgent`，`SOCKS` 与未知指令被跳过。每份已安装策略至多报告一次 PAC 问题。PAC URL 绝不会被回显。
- **路由仍留在全局 dispatcher 中。** PAC 安装会把直连 `Agent` 与一个拦截器组合起来：拦截器按请求 URL 对 PAC 求值，并把请求交给缓存的 `ProxyAgent` 或直连连接池。它不修改 `globalThis.fetch`，因此普通 `fetch()` 以及触及它的 SDK 都仍被覆盖。`proxyRouteFor` 变为异步，因为 PAC 可能解析主机名。它走代理的路由携带 PAC 所选端点对应的缓存 `ProxyAgent`，因此按路由分支的调用方不会被第二次求值选中直连路由所推翻。卸载会等待尚未完成的求值及其启动的 dispatch，然后再关闭代理 agent 与 QuickJS 运行时。
- **loopback 与 `NO_PROXY` 在 PAC 之前生效。** 同一个绕过谓词现在能识别 IPv4 CIDR 条目，包括 macOS 的短形式 `169.254/16`，因为操作系统的 `ExceptionsList` 会携带它们。IPv6 CIDR 仍不匹配。
- **子进程接收固定代理，而不是 PAC 决定。** 固定代理或环境代理仍通过 `proxyEnvironmentForChild()` 发布。PAC 无法用一个环境值表达，因此 PAC 模式返回空覆盖，作为子进程启动的 MCP 服务器、subagent（子代理）CLI 与 shell 命令直连。
- **失败会被报告并转为直连。** 无法读取 `scutil`、PAC 不可达或无效、编译失败、求值失败，各自产生一条诊断，并让受影响的请求直连；agent 仍能启动。PAC 抓取有五个启动超时。
- **测试隔离宿主机。** `scripts/test-proxy-environment.ts` 设置 `DSH_SYSTEM_PROXY=off`。`tests/system.spec.ts` 注入 `scutil` 运行器；`tests/system-install.spec.ts` 模拟系统与 PAC 加载器；`tests/pac.spec.ts` 通过 QuickJS 编译真实 PAC。

## 考虑过的替代方案

**保持仅环境变量，并说明需要导出变量。** 否决：只配置了 macOS 系统代理（此处是 PAC）的用户得不到任何路由，也得不到诊断，这正是促成本次改动的报告。环境变量仍是可移植且优先级更高的机制。

**只读取固定 HTTP 与 HTTPS 系统代理。** 否决：实测机器上这两者都禁用，而 PAC 已启用，因此这样改不会产生任何变化。

**把所有流量都送往 PAC 的单一代理端点。** 否决：该 PAC 有意让中国 IP 与本地目的地直连；固定端点会丢掉这个决定。

**修改 `globalThis.fetch` 并传入按请求的 dispatcher。** 否决：组合 dispatcher 让 fetch 调用方与全局 dispatcher 的非 fetch 调用方共用一套路由机制，也避免出现未来出站代码可能漏掉的第二条安装路径。

**使用 `pac-proxy-agent` 或其他 `node:http` agent。** 否决：它们对接的是 `http.Agent`，而不是 Node 的 `fetch` 所解析的 undici `Dispatcher`。

**定期或按请求刷新 PAC。** 否决：启动快照的语义本就适用于环境变量，PAC 变更在下次启动时生效。按请求抓取会让每个请求都多一个网络依赖。

**同时读取 Windows 与 Linux 的系统设置。** 延期：这些平台上环境变量已是既定机制，而促成改动的系统是 macOS。若情况改变，`system.ts` 是扩展点。

## 后果

- 配置了系统 PAC 或固定代理的 macOS 用户无需任何配置即可走代理，同时导出的变量仍然优先。`DSH_SYSTEM_PROXY=off` 恢复仅环境变量的行为。
- PAC 模式下子进程保持直连；需要让 MCP 服务器或 subagent CLI 走代理的用户必须导出变量，而这也会让父进程优先采用这些变量。
- PAC 支持新增 `pac-resolver` 与 `quickjs-wasi`（安装后约 3 MB，MIT）作为惰性依赖，并在启动时增加一次 `scutil` 调用与一次 PAC 抓取。PAC 抓取上限为五秒；PAC 很慢或不可达时，启动会延迟到该上限，然后直连。
- 文档中的 `NO_PROXY` 词表现在包含 IPv4 CIDR；IPv6 CIDR 条目仍然被忽略，而不是被近似处理。
- [环境代理笔记](2026-08-27-outbound-proxy-policy.zh.md)早先对操作系统代理支持的拒绝，在 macOS 上被推翻；该笔记现在把系统层指向本笔记。
- 没有任何模型可见输入或对话记录输出发生变化，因此没有录制会话快照变更。

## 测试

`packages/util/http-proxy` 有 147 个测试，语句、分支、函数与行覆盖率均为 100%。`tests/system.spec.ts` 覆盖 PAC、固定代理、例外列表、缺失字段、畸形 URL 与运行器失败的 `scutil` fixture；`tests/policy.spec.ts` 覆盖解析与绕过匹配，包括 IPv4 CIDR。`tests/pac.spec.ts` 通过 `file:` 与 HTTP 加载 PAC，在真实 QuickJS 上并发求值，并覆盖指令顺序、畸形指令、不受支持的 SOCKS 结果、文件缺失与编译失败。`tests/system-install.spec.ts` 通过 PAC 与固定系统设置驱动真实假代理，断言 loopback 与 `NO_PROXY` 绕过、一次性诊断、子进程环境、卸载以及相对环境层的优先级。`tests/install.spec.ts` 保留环境与嵌套安装用例；`tests/matcher-parity.spec.ts` 用真实 fetch 核对文档中的绕过词表。`scripts/test-proxy-environment.spec.ts` 固定新的 `DSH_SYSTEM_PROXY=off` 隔离。
