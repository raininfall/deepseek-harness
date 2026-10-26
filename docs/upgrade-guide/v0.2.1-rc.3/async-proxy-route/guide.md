---
kind: upgrade-guide
description: "`proxyRouteFor(url)` now returns a promise because a macOS PAC may resolve a hostname before it can choose a proxy."
---

# `proxyRouteFor` returns a promise

English | [中文](guide.zh.md)

## Change

In 0.2.1-rc.3, `proxyRouteFor(url)` from `@deepseek-ai/dsh-http-proxy` returned a `ProxyRoute` synchronously. It now returns `Promise<ProxyRoute>`. The macOS system proxy layer evaluates a PAC file, and that evaluation may perform a DNS lookup before it can answer; a PAC decision cannot be produced synchronously.

The route's fields are unchanged. A proxied route still carries the proxy URL and the transport already routing by the active policy; a direct route is still `{ proxied: false }`. Code outside this repository that reads `route.proxied`, `route.proxy`, or `route.dispatcher` directly must await the result first. Every consumer in this repository is updated.

## Migration

1. Mark the calling function `async` and await the call: `const route = await proxyRouteFor(url)`.
2. Keep using that one route value for both the branch and the request. Do not call `proxyRouteFor` twice and compare the results; an install or disposal can land between calls.
3. If you pass `route.dispatcher` to a fetch implementation, use `undici.fetch` or `undici.request`; the dispatcher belongs to this package's undici, and another fetch implementation may not accept it.
4. Confirm the migration by running your type checker. A synchronous use fails with `Property 'proxied' does not exist on type 'Promise<ProxyRoute>'`; after awaiting, a proxied hop through `route.dispatcher` still reaches the proxy and a direct hop resolves its own address.
