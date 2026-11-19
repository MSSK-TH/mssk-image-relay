# 17 · SPEC：概览功能对齐 rc.51 官方（本地构建 → 灰度 → 切换）

> 状态：**待用户确认**，未执行。
> 前置阅读：`16-交接-中转站控制台与用量统计`。

---

## 1. 背景与目标

现状：控制台前端是 **9 月构建的静态产物**，被我打了补丁让「使用分布」改调官方聚合接口（数据已准）。
用户希望：**概览这块 UI 对齐 rc.51 官方**，同时保留"按 API（密钥）× 模型"的数字统计（rc.51 官方已删除该面板）。

目标：
1. 概览的视觉效果/结构与 rc.51 官方一致；
2. 保留并优化"按密钥 × 模型"的数字表（数据源 = 官方 `/api/data/flow/self`）；
3. 保留现有定制：logo / 壁纸 / 订阅额度卡（`codex-quota.json`）；
4. **全程不在生产机编译**。

---

## 2. 硬约束（来自事故教训）

| 约束 | 说明 |
|---|---|
| 生产机内存 | **1608 MB**，严禁 `bun install` / `rsbuild build` |
| 构建位置 | 本地 Windows（或 GitHub Actions），产物 `dist` 上传 |
| 任务可控 | 服务器上任何操作 ≤ 5 分钟、可 `Ctrl-C`、不使用 `nohup` 脱离 |
| 灰度 | 先挂 `/next/` 旁路，用户确认后才切主路径 |
| 回滚 | 旧 `/opt/mssk/console` 目录整体保留，一条命令切回 |

---

## 3. 实施步骤

### 阶段 0：本地准备（用户机器，零风险）

1. 安装 bun（Windows）：`npm i -g bun`
2. 拉源码并切到 rc.51：
   ```bash
   git clone --depth 1 --branch v1.0.0-rc.51 https://github.com/QuantumNous/new-api.git newapi-rc51
   cd newapi-rc51/web
   ```
3. 记录本地资源（`systeminfo` / 任务管理器），确认可用内存 ≥ 6G。

**产出**：可构建的源码树。

### 阶段 1：本地构建官方原版（不改任何代码）

```bash
bun install
bun run build
```

**产出**：`web/dist`（官方 rc.51 前端原版）。

### 阶段 2：本地跑起来 + 截图对比（用户确认点 ①）

1. 本地起静态服务：`npx serve -s dist -l 5199`
2. 用 Playwright 或无头 Chrome 登录（连生产 new-api）截图：
   - 概览页（Overview）
   - 「Mock」不了数据，直接连生产 `/api`（同源限制 → 用 Caddy 本地反代或 playwright route 转发）
3. 截图里标出：官方概览有哪些卡片、缺什么（没有按密钥表）。

**验收**：用户确认"官方概览的样子就是我要的"或提出差异清单。

### 阶段 3：加回定制（本地改源码）

| 定制项 | 做法 |
|---|---|
| logo / 壁纸 / 图标 | 复制现有静态资源到 `dist` |
| 订阅额度卡（`codex-quota.json`） | 在 `overview-dashboard.tsx` 增加一个面板组件读取同源 JSON |
| **按密钥 × 模型 数字表** | 新组件：调 `getFlowQuotaDates()`（源码里已有）→ 表格：密钥 / 模型 / 请求数 / 配额 / token，带时间范围切换（Today/3d/7d/30d） |
| 版本标记 | 面板脚注显示 `mssk-v6`，便于肉眼确认版本 |

**产出**：`dist`（官方 UI + 定制件）。

### 阶段 4：本地验证（用户确认点 ②）

本地起服务 + Playwright 脚本（复用 `_pw_ranges.py` 思路）：
- 依次点 Today / 3d / 7d / 30d，断言四档数值不同且与 SQL 真值偏差 < 5%。

**验收**：截图 + 四档数值表。

### 阶段 5：上传并旁路灰度

```bash
# 1) 打包上传（只传静态文件）
tar czf console-next.tgz -C dist .
scp console-next.tgz root@<DOMESTIC_VPS_IP>:/tmp/

# 2) 解包到旁路目录（不动线上目录）
ssh root@<DOMESTIC_VPS_IP> 'mkdir -p /opt/mssk/console-next && tar xzf /tmp/console-next.tgz -C /opt/mssk/console-next'

# 3) Caddy 加一条旁路（备份后修改）
#    handle /next/* { uri strip_prefix /next; root * /srv/console-next; file_server }
```

访问 `https://relay.example.com:9443/next/` 对比新旧。

**注意**：SPA 需要 `try_files {path} /index.html`，且 `/next/` 下的 `/api/*` 仍走主站反代（不能 strip）。

### 阶段 6：切换主路径（用户确认点 ③）

```bash
# 备份并原子切换
mv /opt/mssk/console /opt/mssk/console-old-$(date +%Y%m%d)
mv /opt/mssk/console-next /opt/mssk/console
# 回滚：反过来执行
```

切换后跑一遍验收脚本（四档数值 + 截图）。

### 阶段 7：收尾

- 删除旁路 Caddy 规则；
- 在 `16-交接` 文档更新"当前生效版本"；
- 保留 `console-old-*` 一周后清理。

---

## 4. 验收标准

| # | 项 | 判据 |
|---|---|---|
| 1 | 概览 UI | 与 rc.51 官方一致（卡片布局、间距、文案） |
| 2 | 按密钥 × 模型 | 表格存在，含 请求数/配额/token，可按时间切换 |
| 3 | 数据准确性 | 四档数值互不相同；与 SQL 真值偏差 <5% |
| 4 | 其他页面 | 日志、密钥、渠道、用户、设置等页面功能不回归 |
| 5 | 登录态 | 正常登录/退出；401 不出现 |
| 6 | 性能 | 概览首屏接口 ≤3 次请求，总耗时 <1.5s |
| 7 | 回滚 | `mv` 两条命令可在 10 秒内恢复旧版 |

---

## 5. 风险与对策

| 风险 | 对策 |
|---|---|
| rc.51 前端与我们的定制组件不兼容（React 版本、UI 库） | 阶段 2 先跑官方原版，确认可构建可运行；阶段 3 再逐步加定制 |
| 新前端与旧 `codex-quota.json` 结构不匹配 | 该文件是纯 JSON，读取端由我们控制，可直接适配 |
| 旁路 `/next/` 下 SPA 路由 404 | Caddy 用 `try_files {path} /index.html` |
| 用户浏览器缓存旧版 | 新构建文件名带 hash，天然穿透缓存 |
| 构建产物过大 | `dist` 预计 40~60 MB，scp 传输 < 1 分钟 |

---

## 6. 预期工时

| 阶段 | 时间 |
|---|---|
| 0-1 本地构建 | 15~25 分钟（依赖下载占大头） |
| 2 截图对比 | 10 分钟 |
| 3 加回定制（含按密钥表组件） | 40~90 分钟 |
| 4 本地验证 | 15 分钟 |
| 5-6 上传/灰度/切换 | 15 分钟 |
| **合计** | **约 1.5~2.5 小时** |

---

## 7. 明确不做的事

- ❌ 不在生产机执行 `bun install` / `bun run build` / 任何前端编译；
- ❌ 不直接覆盖 `/opt/mssk/console`（必须先旁路灰度）；
- ❌ 不删除旧目录（保留可回滚）；
- ❌ 不在未截图确认前切换主路径。
