---
description: "通过私有 Tailscale 连接访问 DSH，持久保存设备授权并记住远程访问开关。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-client-tailscale

[English](README.md) | 中文

## 概述

在电脑上打开**设置 → 手机远程访问**，通过 Tailscale 配对手机，无需公网 IP 或自有域名。浏览器只需授权一次，DSH 重启和二维码刷新不会使其独立凭证失效；本机所有者可逐台移除设备。DSH 重启后自动恢复此前已开启的连接；手动关闭远程访问也会关闭自动恢复。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与待办工作](#known-limitations-and-deferred-work)
- [开发笔记](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在两台设备上安装 Tailscale 并登录同一私有网络。在 [Tailscale DNS 控制台](https://login.tailscale.com/admin/dns)启用 MagicDNS 和 HTTPS；设备名称可能出现在公开证书透明日志中。在电脑上开启远程访问，扫描二维码并在手机的普通浏览器中打开。保持电脑唤醒，并保持两台设备均已连接 Tailscale。

### 重启后保持链接一致

配对成功后跳转到不带凭据的 DSH 首页，并保存独立的 Secure、HttpOnly、SameSite=Strict 浏览器 cookie。服务端不对设备授权设置过期时间；经过认证的首页读取会续签 cookie，有效期遵循浏览器最长 400 天的限制。浏览器数据清理、关闭无痕会话或浏览器自身的保留策略仍可能要求重新配对。授权识别的是浏览器配置，而非物理设备指纹。DSH 数据目录、配置名称、设备名称及 HTTPS 端口不变时，DSH 重启无需重新扫码。

二维码和复制的 `/tailscale/connect?token=...` 链接是一次性配对邀请，不是设备凭证。配对或点击**刷新二维码**会轮换邀请，不影响已授权设备；添加下一台设备前请刷新二维码。请勿分享或截图外传邀请。已授权浏览器仍可通过旧邀请书签进入，但已移除的设备无法用曾消费的邀请自行恢复授权。

### 已授权设备

本机设置页显示设备名称、授权时间和短标识。确认**移除设备**后，该授权被删除，后续请求被拒绝，其存活的 Peer 连接和流会关闭；其他设备不受影响，重启后也仍然有效。已完成或已获准执行的工作不会被撤销。远程浏览器不能列出授权、移除设备、获取配对邀请或更改连接。

旧浏览器仍持有有效的原 DSH 登录 cookie 时，下次打开首页会在准入前自动迁移，无需再扫码。迁移先持久化，且允许丢失响应后重试；保留的指纹会阻止已撤销的旧凭据再次登记。已过期或被清除的旧 cookie 无法识别原浏览器，需要重新扫码。

### 自动恢复

首次启动默认关闭。用户显式开启或关闭时会保存选择；退出时释放前台代理，但不清除该选择。启动后恢复此前已开启的连接，Tailscale 尚未就绪时每五秒重试。手动关闭会停止重试并保存关闭状态。如果保存关闭状态失败，当前连接仍会关闭，本进程不再自动重试，但所有者应在重启前修复存储并重新保存关闭状态。

### 配置

| 字段 | 默认值 | 含义 |
|---|---|---|
| `executable` | `tailscale` | 本机 CLI 名称或绝对路径。 |
| `httpsPort` | `8443` | 私有 HTTPS 端口，不会覆盖已有监听。 |
| `commandTimeoutMs` | `15000` | CLI 命令和启动截止时长，单位为毫秒。 |
| `shutdownGraceMs` | `3000` | 前台进程关闭截止时长，单位为毫秒。 |
| `readinessPollMs` | `250` | 监听就绪探测间隔，单位为毫秒。 |

-----

<a id="understand-the-implementation"></a>
## 理解实现

[补丁](cordis.patch.yml)挂载 Host 和浏览器半部。Host 凭据提供方拥有版本 2 的 `tailscale-link/profile-<sha256(配置名)>` 授权记录：邀请秘密、保存的连接选择、设备元数据与凭证哈希，以及已消费的旧 cookie 指纹。版本 1 的邀请记录迁移时保留原秘密。原始设备凭证只在持久化成功后发给浏览器 cookie，不出现在管理 JSON、localStorage、sessionStorage 或日志中。最多保留 100 项设备授权和 1,000 个旧凭据指纹。

Connection 在每次 HTTP 和 WebSocket 准入时执行注册来源的认证器，不回退到普通进程令牌 cookie 或 API 操作者 cookie。每台设备拥有独立 Peer。前端保留凭据续签响应头，并在读取经过认证的首页前执行已验证的旧凭据迁移。关闭访问先撤销来源信任，再停止本插件的前台进程。自动恢复和重试均不会调用 Funnel、reset、up 或 login，也不会覆盖其他服务的监听。

设置页拥有本地化控件、显式移除确认，以及仅在挂载期间运行的状态轮询。关闭设置页不会停止 Host 拥有的连接。卸载 Host 插件会停止进程并清理 Peer，但不会撤销已保存的设备授权或改变开启选择。

-----

<a id="further-exploration"></a>
## 延伸阅读

- [Connection](../connection/README.zh.md)——认证通信与来源信任。
- [Settings](../ui-settings/README.zh.md)——设置页面组合。
- [Web Client 架构](../../../docs/subsystems/web-client.zh.md)——Host 与浏览器的职责。

-----

<a id="model-experience"></a>
## 模型体验

### 模型请求内容

#### 模型所见

本插件不向模型提供内容。设备授权和网络开放仍仅供用户操作；不添加模型工具、提示词或 Session 事件。

#### Token 影响

不增加请求词元。

#### KV Cache 影响

不改变模型请求内容或请求前缀。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>

- 必须预先安装支持前台 Serve 的 Tailscale，仅可共享本机回环 HTTP DSH 监听。所选端口存在 Funnel 时会拒绝连接；不会重置或覆盖已有监听。自动恢复不能唤醒电脑，也不能重新连接手机 VPN。
- 浏览器隐私或数据清理策略可能丢弃凭证。改变配置、DSH 数据目录、私有主机名或 HTTPS 端口后，需要为新来源重新授权。必须同时使用匹配的新版 Connection 和前端包；旧通信层无法执行逐台设备撤销。

<a id="dev-note"></a>
### 开发备注

真实浏览器回归通过测试专属代理与模拟 Tailscale CLI 验证 HTTPS、cookie 持久化、Host 重启、邀请轮换和选择性撤销；真实电脑到 iPhone 的 VPN 连接和 Safari 的保留行为仍需真机验证。
