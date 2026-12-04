# MSSK 生图中转站与视觉生图平台（`mssk-image-relay`）

> 📌 **公开归档版**：本仓库已完成全量脱敏（所有服务器 IP、私有域名、邮箱、密钥、Cookie 与本机路径均已替换为通用占位符），仅保留架构源码、部署模板与技术笔记。
> 团队同学要装技能请去公开仓：[`MSSK-TH/mssk-image-skill`](https://github.com/MSSK-TH/mssk-image-skill)

## 零、当前线上架构（2026-10-27 起，DMIT 直连版）

> 详见 [`docs/架构-当前版.md`](docs/架构-当前版.md)。Cloudflare 时代的记录保留在
> [`docs/架构-历史-Cloudflare版.md`](docs/架构-历史-Cloudflare版.md)，**已废弃**。

```
用户 / Codex / 技能
   │  HTTPS 9443（证书由 DMIT 本机 certbot 提供）
   ▼
DMIT <OVERSEAS_VPS_IP>（美国）
   ├─ caddy:9443      全量反代 → https://<DOMESTIC_VPS_IP>:9443（900s 超时 / flush -1）
   ├─ microsocks:1080 ← 只放行阿里云 IP；给 new-api 当出口
   └─ imagegen-shim:8899 ← 只放行阿里云 IP；直连 chatgpt.com
        │
        ▼
阿里云 2C2G（<DOMESTIC_VPS_IP>，广州）ufw 只放行 22 + 9443（仅 DMIT IP）
   caddy（容器，host 网络）
     ├─ relay.example.com:9443
     │    /v1/*  → 127.0.0.1:3002 relay-keepalive → 127.0.0.1:3001 new-api
     │    /api/* → 127.0.0.1:3001 new-api
     │    其余   → /srv/console 静态前端
     └─ image.example.com:9443 → 127.0.0.1:8788 image-web（**不经过 keepalive**）
```

- **入口是 DMIT 的 9443**，Cloudflare 已停用（`cloudflared` inactive + disabled）
- 阿里云只对 DMIT 的 IP 开放 9443；`127.0.0.1:8080` 是 CF 时代遗留，仅回环、无人调用
- OpenAI 侧出口 IP 恒为 DMIT 的 `<OVERSEAS_VPS_IP>`（`socks5h` 连 DNS 一起走代理）

## 一、这套东西是什么

```
Codex / 生图站 / 技能 CLI
        │  model = gpt-image-2 或 codex-gpt-image-2
        ▼
   new-api（渠道/令牌/计费）
        │  渠道 #3 → http://imagegen-shim:8899
        ▼
   imagegen-shim（把 /v1/images/* 翻译成上游调用）
        ├─ gpt-image-2        → ① 网页管线(picture_v2) 优先 → ② 原生 /codex/images/* → ③ 老路 /responses
        └─ codex-gpt-image-2  → ② 原生 → ③ 老路
        ▼
   ChatGPT（订阅 OAuth + 网页 cookie 两套凭据）
```

另外还有一个自建生图站 `image-web`（前端 + SSE 流式出图 + 图片管理），也在这个仓里。

## 二、目录

| 路径 | 内容 |
|---|---|
| `shim/server.mjs` | imagegen-shim 主体：`/v1/images/*` → 原生端点 / 老路 / 网页管线分流 |
| `shim/webpipe.mjs` | **网页管线**（`picture_v2`）：cookie → accessToken → sentinel+PoW → `/f/conversation/prepare` → `/f/conversation` → SSE 取图 |
| `web/server.mjs` | 生图站后端（登录、会话、SSE、限额、定期清理、图片存储） |
| `web/public/*` | 生图站前端（零依赖 vanilla JS） |
| `web/lib/errors.mjs` | 错误分类 + 中文文案（把上游英文代号翻成人话） |
| `deploy/docker-compose.yml` | 线上在用的 compose（new-api + caddy + image-web + imagegen-shim） |
| `docs/网页管线-可用实现.md` | **网页管线的完整协议笔记**（踩过的坑、字段、实测数据） |
| `docs/交接-生图链路与技能-v2.md` | 交接文档（链路、实测表、回滚方法） |

## 三、关键设计（改之前先读）

### 1. 两条生图管线，用模型名分流

| 模型 | 路径 | 特点 |
|---|---|---|
| `gpt-image-2` | 网页管线优先，失败回退原生 | 通过率高，慢一点（回退时 +20s） |
| `codex-gpt-image-2` | 只走原生 `/codex/images/*` | 快，判定更严，不回退 |

### 2. 网页管线的四个生死点（都在 `shim/webpipe.mjs`）

1. **必须带 `Authorization: Bearer <accessToken>`** —— cookie 只是入场券；
   accessToken 用 `GET /api/auth/session` 换（会自动过期，务必缓存+刷新）。
2. **端点必须是 `/backend-api/f/conversation`**，且先 `POST /f/conversation/prepare` 拿 `conduit_token`。
3. **`model` 用账号实际支持的 slug**（走 `/backend-api/models` 的 `default_model_slug`，当前 `gpt-6`）。
   写死错的值会让**无害提示词也被判违规**。
4. **surface 必须是 `chat`**：cookie 里的 `oai-chat-surface-mode=work` 会把请求钉在「工作模式」，
   实测通过率 1/3 vs 聊天模式 3/3。代码里 `normalizeCookie()` 会强制改成 chat（也可由请求参数覆盖）。

### 3. 网页模式的模型/推理档怎么来的

- **聊天模式**：`/backend-api/models` 的 `versions[]`（GPT-6 / GPT-5.6 Sol）+ `intelligence_presets`（即时/中/高）
- **工作模式**：slug 带 `-wm` 后缀的 7 个模型；推理档 5 档 = `minimal/low/standard/extended/max`
  （UI 显示 轻度/中/高/极高/max，**没有即时**）

### 4. 凭据

| 用途 | 存放 |
|---|---|
| 原生端点（订阅 OAuth） | 由 shim 从 new-api 的 `one-api.db` 读取渠道 #1 的 token（只读，不刷新） |
| 网页管线 | `/opt/imagegen-shim/web-cookie.txt`（浏览器 cookie 一行，600 权限） |

## 四、部署

```bash
# 1) 目录（compose 里写死了这几个路径）
mkdir -p /opt/codex-relay/deploy /opt/imagegen-shim /opt/image-web
cp deploy/docker-compose.yml /opt/codex-relay/deploy/
cp -r shim/* /opt/imagegen-shim/
cp -r web/* /opt/image-web/

# 2) 环境变量
cp deploy/.env.example /opt/codex-relay/deploy/.env        # 改 ADMIN_USER/ADMIN_PASS_HASH/RELAY_DOMAIN
cp shim/.env.example /opt/imagegen-shim/.env               # 改 API_KEY / RELAY_TOKEN
cp web/.env.example /opt/image-web/.env                    # 改 RELAY_TOKEN / ACCESS_PASSWORD

# 3) 网页管线凭据（从已登录的浏览器复制 cookie 到一行）
$EDITOR /opt/imagegen-shim/web-cookie.txt && chmod 600 /opt/imagegen-shim/web-cookie.txt

# 4) 起
cd /opt/codex-relay/deploy && docker compose up -d
```

**new-api 里还要建渠道 #3**（类型 OpenAI，Base URL `http://imagegen-shim:8899`，模型 `gpt-image-2,codex-gpt-image-2`，
优先级高于订阅渠道），并在 `abilities` / `ModelRatio` 里补一条，否则会报 `No available channel` / `model_price_error`。

## 五、开关与回滚

| 开关 | 作用 |
|---|---|
| `WEB_PIPELINE=1/0` | 网页管线总开关（默认 1） |
| `WEB_MODEL=auto` | 动态取 `default_model_slug`；也可写死 slug |
| `WEB_COOKIE_FILE` | cookie 文件路径 |
| `NATIVE_IMAGES=1/0` | 原生端点开关 |

站点侧：`GENERATE_PATH=native|responses`（原生路 / 老路），`IMAGE_MODEL`、`IMAGE_TTL_DAYS=90`。

## 六、⚠️ 本仓不含的东西（都在线上机器上，别提交）

- `web-cookie.txt`（浏览器会话，等效密码）
- `one-api.db`（new-api 数据库：账号、令牌、渠道密钥）
- 任何 `.env` 真实值
- 生图数据目录 `image-web-data/`
## 七、这个仓库**包含什么 / 不包含什么**（容易搞混，明确一下）

### ✅ 包含（我们自己的东西）

| 路径 | 说明 |
|---|---|
| `shim/` | imagegen-shim 全部源码（含网页管线 `webpipe.mjs`） |
| `web/` | 生图站全部源码（后端 + 前端 + 错误文案） |
| `deploy/docker-compose.yml` | **整台 VPS 的编排**：new-api + caddy + image-web + imagegen-shim + windsurfapi |
| `deploy/Caddyfile` | 反代配置（9443 入口、SSE 不缓冲、/srv/console 静态前端） |
| `deploy/deploy.sh` / `harden.sh` | 部署与加固脚本（**只读 env，无硬编码密钥**） |
| `docs/` | 网页管线协议笔记 + 交接文档 |

### ❌ 不包含（不要找，也不该放进来）

| 东西 | 为什么 |
|---|---|
| **new-api 本体** | 第三方镜像 `calciumion/new-api:latest`，直接用官方版，不 fork 不改 |
| **windsurfapi 源码** | 独立项目，代码在 VPS `/opt/windsurfapi`（本仓只通过 compose 引用它） |
| `one-api.db` | 数据库：渠道密钥、令牌、账号全在里面 |
| `web-cookie.txt` | 浏览器会话（等效密码） |
| 任何 `.env` 真值 | 只放 `.env.example` 占位 |
| `data/`、`image-web-data/` | 运行数据与用户图片 |

### 所以"中转站"具体指谁

```
中转站 = new-api（第三方）+ 我们的 shim（图片翻译层）+ Caddy（入口）
         └─ new-api 本身不在本仓；它怎么建渠道、怎么配价，写在第八节
```

## 八、new-api 侧要手工做的事（无法用代码替代）

1. 起容器后进管理台（`ADMIN_USER` / `ADMIN_PASS_HASH` 对应口令），建**渠道 #3**：
   - 类型：OpenAI（type=1）
   - Base URL：`http://imagegen-shim:8899`
   - 密钥：`API_KEY`（shim `.env` 里那个 `sk-shim-...`）
   - 模型：`gpt-image-2,codex-gpt-image-2`
   - 优先级：**高于订阅渠道**（例如 10 vs 0）
2. 让这个模型能路由：`abilities` 表要有对应行（或在管理台"渠道→编辑→保存"触发重建）：
   ```sql
   insert into abilities("group", model, channel_id, enabled, priority, weight, tag)
   values ('default','codex-gpt-image-2',3,1,10,1,null);
   ```
3. 定价（否则报 `model_price_error`）：在 `options.ModelRatio` 里加
   ```json
   "codex-gpt-image-2": 3
   ```
   （实测 `gpt-image-2` 每次扣 quota 3，倍率取 3 与之一致）