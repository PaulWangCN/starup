# 桌面更新下载：从单连接慢速到多连接分片与续传

本文记录 2026-12 对 StarUp 桌面端「检查更新 → 下载安装包」链路的优化：解决从 GitHub Releases 下载安装包只有几十 KB/s、断线后重来的问题。读者：维护 `desktop/` 更新链路的开发者。

## 问题与根因

- 旧实现（`desktop/updater.ts` 的 `downloadUpdateAsset`）用单条 HTTPS 长连接顺序读取整个响应体并写盘。GitHub Release 资产经重定向落到 `objects.githubusercontent.com` 的 CDN，跨地区、经代理或高丢包链路上单连接吞吐经常被压到几十 KB/s，而且一个连接只能用到一份带宽。
- 下载中断后没有可用的进度清单：只能保留不完整的 `.part` 文件，或者整包重下；`.part` 已经写下的字节数无法证明对应哪些连续区间。
- 下载完成前没有完整性前置校验以外的恢复手段；`SHA-512` 校验失败时只删文件、要求用户重新下载整个包。

## 方案

### 大文件分片并行

- 文件 `>= 4MB` 时进入分片模式：分片大小取 `ceil(size / 24)` 并夹在 1–2MB，最多 8 个连接并发。小文件与不支持 Range 的场景仍走单流，避免为小文件增加额外请求。
- 每个分片用 `Range: bytes=start-end` 与 `Accept-Encoding: identity` 请求，要求 HTTP 206 并校验 `Content-Range` 的起点、终点与总大小；不匹配时按网络错误处理。
- 响应体按 64KB 块读入后按分片偏移 `handle.write(chunk, offset, len, position)` 写入预分配大小的 `.part`，多连接互不覆盖同一区间。每片最多重试 2 次（线性退避 500ms），遇到 `UpdateError`（4xx、完整性等）立即失败。
- 服务器忽略 Range 返回 200（或 206 的范围不匹配）时，已开始的连接被中止，整包响应被排空，下载自动回退到单流，不会重复写入。

### 清单化断点续传

- 预分配 `.part` 旁边维护 `<part>.json` 清单：`{version:1,size,sha512,segmentSize,completed:[分片序号…]}`。清单通过「临时文件 + rename」原子落盘；每完成一片后串行持久化，并发失败不会写坏清单。
- 再次下载时严格校验清单（尺寸、SHA-512、分片边界、`.part` 文件大小），有效则只请求未完成的分片；清单损坏或与当前安装包不匹配时丢弃并从头开始。
- 用户中止或网络错误时保留 `.part` 与清单；完整性校验失败、大小溢出或 416 等不可续传错误则清理 `.part`、清单与临时文件。
- `desktop/update-manager.ts` 的进度与「继续下载」按钮大小统一通过 `downloadedBytesForAsset(destPath, expectedSize)` 计算：存在有效清单时按已完成分片求和，否则回退 `.part` 文件大小；清理陈旧文件时保留 `.part.json` / `.part.json.tmp`。

## 实测

测试机（Windows，经本机 HTTP 代理）：对 v26.12.4 安装包（`StarUp-26.12.4-win-x64-setup.exe`，约 114MB）的真实 GitHub Release 地址，各下载同一 16MB 区间：

| 方式 | 耗时 | 平均速度 |
| --- | --- | --- |
| 单连接 Range（16MB） | 29.60s | 0.54 MB/s |
| 8 连接 × 2MB 分片（16MB） | 10.83s | 1.48 MB/s |

同一网络下 8 连接并行约为单连接的 **2.73×**；具体倍数取决于本机到 CDN/代理的单连接限速与总带宽，不是固定承诺。基准脚本一次运行，仅用于验证方向，不写死进测试。

## 测试与边界

- `desktop/__tests__/update-download.test.ts`（5 项，离线内存 mock）：多连接并行与进度/校验、200 整包回退单流、清单续传只请求未完成分片并用 `downloadedBytesForAsset` 读出已下载量、分片损坏后清理文件、小文件保持单流。
- 原有 `updater.test.ts` / `update-manager.test.ts` 的单流、整包回退、暂停与清理行为保持不变。
- 分片并行只能利用多份连接带宽，不绕过 CDN 对账号/地区的整体限速；如果所有连接都被同一上限压制，总速度仍会受限。下载仍只信任官方 Release 资产地址与存储的 SHA-512，不引入第三方镜像或关闭校验。
- 该机制是 Node 主进程层的 HTTP 下载能力，不依赖 Electron API，因此也适用于 macOS 的 zip/dmg 更新包。

## 2026-12 补充：网络容错与系统代理

针对「下载容易因网络连接失败而失败」与「起速 1MB/s 后数秒回落到 100–200KB/s」的反馈，在分片下载基础上追加以下改动：

- **遵循系统代理**：主进程更新请求改用 `desktop/update-fetch.ts` 的 `createUpdateFetch`。它按 origin 缓存 `session.defaultSession.resolveProxy(url)` 的判定：代理规则（PROXY / HTTPS / SOCKS）在 `DIRECT` 之前出现时走 Electron `net.fetch`（Chromium 网络栈，遵循系统代理与系统证书），否则保留 Node 全局 `fetch` 的 HTTP/1.1 多连接并行。`net.fetch` 的响应体用惰性 getter 适配为可 `for await` 且带 `cancel()` 的流，避免提前 `getReader()` 锁定流而破坏 `text()/json()`。此前 Node `fetch` 不读系统代理，使用系统代理访问 GitHub 的用户实际是直连，是下载失败与速度回落的主要来源之一。
- **分片内断点续传**：分片中途断流后，下一次请求 `Range: bytes=${分片起点 + 已写入字节}-${分片终点}`，并按新的起点校验 `Content-Range`；重试不再丢弃已收字节，进度只增不减（此前重试会把进度归零并重下整片，净速率被浪费的字节拉低，进度回退也会污染速度采样）。
- **重试与退避**：单分片默认最多 5 次尝试，指数退避（500ms 起、8s 上限）+ 0–300ms 抖动，等待可被暂停立即打断；单流路径默认最多 4 次尝试，每次重试前重新读取 `.part` 大小并以 `Range` 续传。可重试网络错误包括连接失败/重置、流中断或未收全、5xx/408/429、空响应与分片 `Content-Range` 异常；`asset`/`io`/`integrity`/`aborted`、4xx（除 408/429）、416 与单流 `Content-Range` 起点不匹配立即失败、不重试。参数通过 `DownloadRetryOptions`（`segmentAttempts` / `streamAttempts` / `baseDelayMs` / `maxDelayMs` / `jitterMs`）覆盖，默认值面向生产。
- **请求超时**：新增响应头超时（默认 30s）与空闲超时（默认 20s，每收到一块数据重置），通过 `DownloadUpdateOptions.idleTimeoutMs` / `headersTimeoutMs` 覆盖。超时只中止本次请求并按网络错误重试，不会误判为用户暂停；此前连接静默挂住只能等底层默认超时。
- **状态机自动重连**：`UpdateManager.runDownload` 对 `errorCode === 'network'` 的失败自动重连（默认退避 [1500, 3000, 6000]ms，可用 `networkRetryDelaysMs` 配置，传 `[]` 关闭；`downloadRetry` 透传给下载内核）。重连等待期间保持 `downloading`、`canPause: true`，用 `notice` 提示「网络连接中断，正在自动重连（n/N）…」；收到新进度后清除提示，重试耗尽才进入 `error` 并保留 `.part`/清单可续传。`integrity` 等非网络错误不重试。
- **测试**：`update-download.test.ts` 新增 5 项（分片断流后按偏移续传且进度单调、连接失败多次后恢复、空闲超时中止并重试、重试耗尽保留清单且只续传未完成分片、`Content-Range` 异常可重试）；`updater.test.ts` 新增 4 项（单流中断续传、连接失败恢复、超出重试预算保留 `.part`、响应头超时不挂死）；`update-manager.test.ts` 新增 4 项（网络失败自动重连并清提示、持续失败耗尽后退回 `error` 可重新下载、退避等待中暂停立即生效、完整性失败不重连）；`update-fetch.test.ts` 19 项覆盖代理判定与响应体适配。
- **边界**：分片内未完成字节只在本次运行内跨 attempt 保留，进程重启后仍以清单中的已完成分片为准（最多重下当前未完成的一个分片）。吞吐仍受本机到 CDN/代理线路的整体带宽与限速约束，代理传输路径（Chromium 网络栈，可能使用 HTTP/2 多路复用）需在真实网络下实测确认（**已被下节修正**：HTTP(S) 代理不再强制走 Chromium，改为 Node 自实现 CONNECT 隧道）；不存在可绕过链路上限的代码手段。

## 2027-01 修复：系统代理不再强制走 Chromium（回归修复）

2026-12-30（`d29e00b`）起，`desktop/update-fetch.ts` 的 `createUpdateFetch` 在系统代理命中（`resolveProxy` 返回 PROXY / HTTPS / SOCKS）时把更新请求（含分片下载）整体切到 Electron `net.fetch`（Chromium 网络栈）。这带来三个问题：Chromium 每个 `host:port` 的连接池只有 6，而分片并发是 8（`SEGMENTED_MAX_CONNECTIONS`）；`net.fetch` 不响应 `RequestInit.signal`；updater 只有部分分支调用 `drainResponseBody`，读流中断 / abort / fetch 抛错分支没有 `cancel` 响应体 → 连接池被占满，下载掉到 ~200KB/s 且频繁「下载超时 / 下载中断」。

修复（`desktop/update-fetch.ts`、`desktop/updater.ts`）：

- **传输选择**：`DIRECT` / 无代理 / 解析失败 → Node 直连（`deps.nodeFetch`）；HTTP(S) 代理（PROXY / HTTPS）→ 自实现 CONNECT 隧道 + TLS + Node `http` 流式（只用 Node 内置 `http`/`https`/`tls`/`net`，不引入 undici 等新依赖）：手动跟随 3xx（默认最多 5 跳，跨 origin 剥离 Authorization / Cookie / Proxy-Authorization）、透传 Range 与 206、`signal` abort 全程生效、`body.cancel()` 或提前 `break` 立即销毁 socket；SOCKS* / 复杂规则 → 仍走 `net.fetch`（Chromium）兜底。
- **能力查询**：新增 `transportCaps(url)` 返回 `{ kind: 'node' | 'node-proxy' | 'chromium', maxConnectionsPerHost, honorsAbortSignal }`（node / node-proxy：`Infinity` / `true`；chromium：6 / `false`）与 `alternates`（另一传输栈的 fetch）。`UpdateFetchDeps` 新增可选 `tlsOptions`、`proxyConnectTimeoutMs`（默认 15s，CONNECT / TLS / 等响应头共用）与 `maxRedirects`。
- **updater 侧**：`probeTransportCaps` 以鸭子类型读取能力（缺失 / 抛错回退 8 连接 + 响应 signal）；分片并发闸门 = min(8, `maxConnectionsPerHost`, 剩余分片)，切换传输后按新能力更新上限并唤醒等待中的 worker；`honorsAbortSignal === false` 的传输把响应头 / 空闲超时改为「超时竞速」，超时后晚到的响应立即 `cancel` 响应体；分段与单流所有「未读完即退出」分支（读流抛错、abort、未收全、超限、写失败、非 206 / 416、range 异常、200 回退等）统一在 `finally` 里 `drainResponseBody(res)`；首片「本次尝试 0 字节且网络 / 超时失败」时切到 `alternates[0]` 立即重试一次（只切一次、不退避、已有字节进度与 `.part` 续传不清零）。
- **测试**：`update-fetch.test.ts` 29 项（本地回环假 HTTP 代理 + 自签 TLS 验证 206 + Range 流式字节一致、cancel 立即释放、跳转、abort、CONNECT 403 等）；`update-download.test.ts` 16 项（新增并发上限降为 6、无 signal 时的响应头 / 空闲超时竞速与晚到 body cancel、首片断流切备选传输只切一次等）；`updater.test.ts` 22 项等 5 个桌面更新测试套件共 95 项通过；`tsc --noEmit -p tsconfig.desktop.json` 与 `tsconfig.desktop-tests.json` 通过。
- **边界**：真实下载速度仍取决于本机到 CDN / 代理线路与节点，单测不承诺倍数（本次未跑真实网络基准）；SOCKS 代理仍走 Chromium（并发已按 6 对齐）；节点单次首字节超 15s 会触发重试。
