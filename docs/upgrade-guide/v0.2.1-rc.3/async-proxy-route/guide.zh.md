---
kind: upgrade-guide
description: "`proxyRouteFor(url)` 现在返回 Promise，因为 macOS PAC 可能在选择代理前解析主机名。"
---

# `proxyRouteFor` 返回 Promise

[English](guide.md) | 中文

## 变更

在 0.2.1-rc.3 中，`@deepseek-ai/dsh-http-proxy` 的 `proxyRouteFor(url)` 同步返回 `ProxyRoute`。它现在返回 `Promise<ProxyRoute>`。macOS 系统代理层会求值 PAC 文件，而该求值可能在作答前执行 DNS 查询；PAC 决定无法同步产生。

路由的字段没有变化。走代理的路由仍携带代理 URL 与已按生效策略路由的传输；直连路由仍是 `{ proxied: false }`。本仓库之外直接读取 `route.proxied`、`route.proxy` 或 `route.dispatcher` 的代码必须先等待结果。本仓库内的所有消费方均已更新。

## 迁移

1. 把调用函数标记为 `async`，并等待调用：`const route = await proxyRouteFor(url)`。
2. 分支与请求都使用同一个 route 值。不要调用两次 `proxyRouteFor` 再比较结果；两次调用之间可能发生安装或卸载。
3. 若把 `route.dispatcher` 传给某个 fetch 实现，请使用 `undici.fetch` 或 `undici.request`；该 dispatcher 属于本包使用的 undici，另一个 fetch 实现可能不接受它。
4. 运行类型检查以确认迁移完成。同步使用会报 `Property 'proxied' does not exist on type 'Promise<ProxyRoute>'`；等待之后，经 `route.dispatcher` 的代理跳转仍会抵达代理，直连跳转仍会解析自身地址。
