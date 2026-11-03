# 线上架构（Cloudflare 版）—— 2026-10-24 定稿

> ⚠️ **已废弃**：2026-10-27 起入口改为 DMIT 直连，本文仅作历史记录。
> 当前架构看 [`架构-当前版.md`](架构-当前版.md)。

## 一、最终拓扑

```
用户 / Codex / 技能
   │  HTTPS（443，证书由 Cloudflare 提供）
   ▼
Cloudflare（就近节点；实测本机落到 LAX）
   │  Cloudflare Tunnel（出站连接，源站不开放任何端口）
   ▼
阿里云 2C2G（<DOMESTIC_VPS_IP>，广州）
   ├─ 127.0.0.1:8080  Caddy  ← 自定义控制台 + /api 反代
   │      └─ 127.0.0.1:3001  new-api
   │             ├─ channel 1（codex订阅）→ socks5h://<OVERSEAS_VPS_IP>:1080
   │             └─ channel 3（生图）    → http://127.0.0.1:8899
   └─ 127.0.0.1:8788  image-web（生图站）

DMIT 1GB（<OVERSEAS_VPS_IP>，美国）
   ├─ microsocks:1080   ← 只放行阿里云 IP；给 new-api 当出口
   └─ imagegen-shim:8899 ← 只放行阿里云 IP；直连 chatgpt.com
        ↓
   chatgpt.com（看到的 IP 恒为 <OVERSEAS_VPS_IP>）
```

## 二、为什么是这个样子（关键决策）

| 决策 | 原因 |
|---|---|
| 把 new-api/生图站/数据放阿里云 | DMIT 只有 965MB，new-api 长上下文会吃 350MB+，整机 OOM |
| shim 留在 DMIT | 它要直连 chatgpt.com，留在 DMIT 就天然用原 IP，不用改代码 |
| new-api 的出口走 DMIT 的 SOCKS5 | 保证 OpenAI 侧 IP 不变（`socks5h` 连 DNS 一起走代理） |
| 入口用 Cloudflare 隧道 | 直连阿里云被本机 EDR 掐断；CF 是唯一全网络可达的方案 |

## 三、踩过的坑（按时间顺序，都验证过）

| # | 现象 | 根因 | 处理 |
|---|---|---|---|
| 1 | 迁移后 Codex 报 `waiting for network` | 页面/API 打不开；抓包显示**客户端主动发 RST** | 定位到本机企业 EDR（奇安信 `QAXDefender` + `nfwfp` 驱动）钩住 Windows TLS 层 |
| 2 | 浏览器能开、curl 不能 | 同一台机器：BoringSSL/OpenSSL 放行，Schannel 被掐 | 确认是"按 TLS 客户端指纹"拦截 |
| 3 | 用 PowerShell 的 `curl` 测试报"未能创建 SSL/TLS 安全通道" | PowerShell 里 `curl` 是 `Invoke-WebRequest` 别名，默认 TLS 1.0 | **必须用 `curl.exe`** |
| 4 | 生图 404 `/v1/v1/images/...` | `RELAY_BASE` 多写了 `/v1`（代码自己会拼 `/v1/images/...`） | `RELAY_BASE=https://relay.example.com`（不带 /v1） |
| 5 | 改了 .env 但没生效 | `docker compose restart` **不会**重读 env_file | 必须 `docker compose up -d --force-recreate` |
| 6 | 首页显示 `MSSK relay OK` 占位文字 | 迁移时漏搬自定义控制台（`/opt/mssk/console`） | 拷贝 + Caddy 挂载 `/srv/console` |
| 7 | 控制台空白（200 但 0 字节） | Caddy 站点写成 `http://127.0.0.1:8080` → 只接受 Host=127.0.0.1，隧道传的是域名 | 改成 `:8080` + `bind 127.0.0.1` |
| 8 | 清掉 hosts 后两个站都打不开 | CF 强制生成 AAAA，本机 IPv6 不可用 | 加 hosts 强制 IPv4（CF 的 IPv6 开关官方已禁止关闭） |
| 9 | 服务器证书签不下来（Let's Encrypt 超时） | 阿里云访问 acme-v02 超时 | 改用 Cloudflare 边缘证书，源站不需要证书 |
| 10 | 生图报 **HTTP 502**（new-api 日志里没有请求） | 生图站的 RELAY_BASE 还带着 :9443，CF 不代理该端口 | 改成 RELAY_BASE=http://127.0.0.1:3001 + 容器 
etwork_mode: host（直连，不走 DNS/CF） |
| 11 | 服务器上 relay.example.com 解析到旧 IP（DMIT） | 阿里云内网 DNS（100.100.2.136）缓存 | 服务端已改为直连回环，不再依赖域名解析 |

## 三点五、保活代理（解决 Cloudflare 100 秒断连）

```
客户端 → CF → Caddy:8080 → relay-keepalive:3002 → new-api:3001
```

**问题**：大上下文时，模型 prefill 期间一个字节都不发，Cloudflare 对「100 秒无数据」直接断连
→ Codex 收到断连后无限重试 → 界面永远"正在思考"。

**方案**：`/opt/mssk/relay-keepalive/server.mjs`（Node，host 网络，监听 127.0.0.1:3002）
- 流式请求：上游静默每 10 秒插入一个 SSE 注释 `: keepalive`（客户端会忽略，CF 认为有数据）
- 上游 20 秒不返回响应头：先自己发 200 + 保活注释
- 非流式请求：完全透传，不插入任何内容

**实测**（3.6MB 请求体、冷上下文、经 CF）：

| 指标 | 加保活前 | 加保活后 |
|---|---|---|
| 最大静默 | ~70 秒（危险） | **10 秒** |
| 能否完成 | 大上下文时被 CF 掐断 | ✅ 82.9 秒完整跑完 |

**改回去**：Caddyfile 里 `/v1/*` 的 `reverse_proxy 127.0.0.1:3002` 改回 `3001` 即可。
## 三点六、图片 WebP（显示用，2026-10-24 起）

**目的**：AI 生图单张 0.6~2.9MB，经 DMIT 中转下载要 2~30 秒；转 WebP 后降到 3~113KB。

**实现**：
- 镜像 `mssk/image-web:webp`（官方 node:22-alpine + `/deps` 里预装 sharp 0.35.5）
  - 注意：sharp 装在 `/deps`，因为 `/app` 是只读挂载，会覆盖镜像内文件
- `server.mjs`：保存 PNG 后立即生成同名 `<file>.png.webp`（最长边 1600，质量 82）
- 图片路由：
  - 默认 → 客户端 `Accept: image/webp` 时发 WebP（老图首次访问时现场转并缓存）
  - `?raw=1` → 始终发原始 PNG（前端"下载原图"自动带这个参数）
- 前端 `app.js`：`download()` 统一追加 `?raw=1`

**环境变量**：

| 变量 | 默认 | 说明 |
|---|---|---|
| `WEBP` | 1 | 设 0 完全关闭，退回 PNG |
| `WEBP_MAX_W` | 1600 | 显示用最长边 |
| `WEBP_QUALITY` | 82 | 质量 |

**实测（1971 张历史图批量转换）**：

| 指标 | 结果 |
|---|---|
| 转换耗时 | 730 秒（约 12 分钟） |
| 体积 | 3,405 MB PNG → **299 MB WebP（9%）** |
| 失败 | 0 |
| 单图示例 | 2093 KB → 113 KB；962 KB → 3 KB；608 KB → 42 KB |

**下载速度（经 DMIT）**：

| 类型 | 大小 | 耗时 |
|---|---|---|
| WebP（页面显示） | 13.6 KB | **0.79~0.96 秒** |
| 原图 PNG（下载） | 1.03 MB | 2.1~28.7 秒（取决于 DMIT 链路当时拥塞程度） |

**批量转换命令**（容器内）：

```bash
docker exec -d image-web-aliyun sh -c 'node /app/convert-all.mjs > /tmp/convert.log 2>&1'
docker exec image-web-aliyun cat /tmp/convert.log
```

**回滚**：compose 里 `image: mssk/image-web:webp` 改回 `node:22-alpine`，或在 `image-web.env` 设 `WEBP=0`。
## 四、当前端口暴露情况

```
阿里云 ufw：只放行 22/tcp
  · 80/443/8443/9443 全部关闭（源站零暴露）
  · 内部监听：127.0.0.1:3001（new-api）/ 127.0.0.1:8788（站点）/ 127.0.0.1:8080（Caddy）
DMIT：1080（microsocks）与 8899（shim）只放行阿里云 IP
```

## 五、性能数据（实测）

| 路径 | 冷启动 | 连接复用 |
|---|---|---|
| 用户 → CF → 隧道 → 阿里云 | ≈ 1.0~1.8 s | **0.35~0.5 s** |
| （对比）直连阿里云 | 0.085 s | 0.05 s —— **被 EDR 拦，不可用** |
| （对比）DMIT 门面 | 0.8~1.4 s | 0.35 s |

**结论：任何"绕出去"的方案下限都是 0.35 秒；想回到 0.1 秒需要一台香港/日本的中转机。**

## 六、给团队的使用说明

```
地址（不要带 :9443）：
  控制台  https://relay.example.com
  生图站  https://image.example.com
Codex 配置：
  base_url = "https://relay.example.com/v1"

打不开的话（本机无 IPv6）—— 管理员 PowerShell：
  $h="$env:WINDIR\System32\drivers\etc\hosts"
  Add-Content $h "`n104.21.12.233 relay.example.com`n104.21.12.233 image.example.com"
  ipconfig /flushdns
```

## 七、回滚路径

| 场景 | 操作 |
|---|---|
| CF 故障 | CF 里把 relay/image 改成 A 记录指向 DMIT（<OVERSEAS_VPS_IP>，DMIT 的 Caddy 仍配置了反代到阿里云） |
| 阿里云故障 | 数据在 `/opt/mssk/`，备份 `one-api.db` + `data/` 即可在新机恢复 |
| 想改回 DMIT 直连 | DMIT 上 `docker compose up -d new-api image-web caddy`，数据是切换前的旧副本 |

## 八、待办

- [ ] 证书：现在由 Cloudflare 提供（自动续），阿里云本机证书已可不用
- [ ] 若追求速度：买香港中转机（¥24/月，预期 0.1s）
- [ ] `d.example.com` 这条 CF 记录已无用，可删
- [ ] DMIT 上旧的 new-api/image-web 容器可 `docker compose rm -f`（数据先备份）

