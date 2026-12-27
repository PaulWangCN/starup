# 桌面更新下载：从单连接慢速到多连接分片与续传

本文记录 2026-12 对 StarUp 桌面端「检查更新 → 下载安装包」链路的优化：解决从 GitHub Releases 下载安装包只有几十 KB/s、断线后重来的问题。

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
