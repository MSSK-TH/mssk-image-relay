/**
 * MSSK 生图站 —— 后端
 * ============================================================================
 *  零依赖（只用 node 内置模块）。做的事：
 *    1. 静态前端
 *    2. 口令登录（HMAC 签名 cookie）
 *    3. 对话/图片的本地存储（JSON + PNG，挂卷）
 *    4. 把 /v1/responses 的 SSE 转成"人能看懂的阶段进度"再推给浏览器
 *
 *  和 生图.ps1 的关系：**同一套调用方式**（Responses API + image_generation 工具），
 *  只是执行者从 Codex 的 shell 换成了这台常驻服务。
 *
 *  为什么在容器里直连 new-api：不绕公网、不经过 Windows Schannel，
 *  也不再受"沙箱只允许写工作目录"那一类限制。
 * ============================================================================
 */
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

// ---------------------------------------------------------------- sharp（可选）
// 用来把成图转成 WebP（显示用，体积约为 PNG 的 1/6~1/8）。
// 没装 sharp 也不会崩：自动退回"直接发 PNG"。
const requireCjs = createRequire(import.meta.url);
let sharp = null;
try {
  sharp = requireCjs('sharp');
  // 【2026-11-04】libvips 默认按 CPU 数开线程池，转一张 1600px 的 WebP 会同时铺满几个
  // worker，内存冲到 300M+，把容器自己的 mem_limit 顶爆（实测 OOM 8 次，
  // 内核日志里就是 "libvips worker invoked oom-killer"）。
  // 限到 1：转换慢一点无所谓（单张几十毫秒），但峰值内存减半。
  sharp.concurrency(1);
} catch {
  sharp = null;
}
import { classifyError, humanizeModeration, translateUpstream } from './lib/errors.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------- .env
// 可选：把 <程序目录>/.env 里的键值读进来（已存在的环境变量优先，不覆盖）。
// Docker 部署时走 env_file，本地直接 node server.mjs 时走这里 —— 两种都一样能用。
try {
  const txt = await fsp.readFile(path.join(__dirname, '.env'), 'utf8');
  let n = 0;
  for (const line of txt.split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue;
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    const v = m[2].replace(/^["']|["']$/g, '');
    if (process.env[m[1]] === undefined) { process.env[m[1]] = v; n++; }
  }
  console.log(`[env] 已从 .env 读取 ${n} 项`);
} catch {}

// ---------------------------------------------------------------- 配置
const CFG = {
  port: Number(process.env.PORT || 8787),
  dataDir: path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data')),
  relayBase: (process.env.RELAY_BASE || 'https://relay.example.com:9443').replace(/\/+$/, ''),
  // 【2026-10-30】网关地址。原来写死 http://imagegen-shim:8899 —— 那是 DMIT 上的容器名，
  // 阿里云这台解析不了 → /api/models 每次 fetch 失败 → 静默回退成 relay 的对话模型表
  // → 前端「网页模式 + 推理档」下拉永远拿不到 slug。改成实地址，可用 SHIM_BASE 覆盖。
  shimBase: (process.env.SHIM_BASE || 'http://127.0.0.1:8899').replace(/\/+$/, ''),
  relayToken: process.env.RELAY_TOKEN || '',
  relayModel: process.env.RELAY_MODEL || 'gpt-5.6-sol',
  // 推理程度（reasoning.effort）
  // 实测 2026-09-21（5 个模型 × 9 个取值，逐个打上游验证，错误信息里带官方清单）：
  //   · 不传 = medium（上游回显证实）
  //   · ultra **不存在**（上游原文：Supported values are: 'none','minimal','low','medium','high','xhigh','max'）
  //   · minimal 对**这 5 个模型全都不支持**
  //   · gpt-5.5 额外不支持 max（它的清单只到 xhigh）
  //   · 生效证据：上游会把 effort 原样回显在 response 里
  defaultEffort: process.env.REASONING_EFFORT || 'medium',
  requestTimeoutMs: Number(process.env.REQUEST_TIMEOUT_MS || 300000),
  password: process.env.ACCESS_PASSWORD || '',
  /**
   * 登录方式：
   *   password（默认）= 本地口令，完全离线比对
   *   token          = **用中转站令牌当口令**：本地名单比对之后，再去 new-api 实时校验该令牌是否有效。
   *                    好处：在后台吊销/删除令牌 → 站点立刻登不上（不用改这里的环境变量）。
   *                    名单形如 ACCESS_USERS=小明:sk-xxx,小红:sk-yyy；不配名单则任何有效令牌都能登
   *                    （身份退化成令牌前缀）。
   */
  authMode: (process.env.AUTH_MODE || 'password').toLowerCase() === 'token' ? 'token' : 'password',
  users: (process.env.ACCESS_USERS || '')      // 形如 "alice:pw1,bob:pw2"（token 模式下 password 处填 sk- 令牌）
    .split(',').map((s) => s.trim()).filter(Boolean)
    .map((s) => { const i = s.indexOf(':'); return { name: s.slice(0, i), password: s.slice(i + 1) }; })
    .filter((u) => u.name && u.password),
  maxPromptChars: Number(process.env.MAX_PROMPT_CHARS || 4000),
  // 参考图：实测一次带 2 张（4.8MB 请求体）没问题，这里留点余量
  maxRefs: Number(process.env.MAX_REFS || 4),
  maxRefBytes: Number(process.env.MAX_REF_MB || 8) * 1024 * 1024,
  // 防滥用：这条链路烧的是你的订阅额度，1C1G 的机器也扛不住并发
  maxConcurrent: Number(process.env.MAX_CONCURRENT || 2),
  minGapMs: Number(process.env.MIN_GAP_MS || 5000),
  /**
   * 拿不到图时的自动重试（和网关 imagegen-shim 的 RETRY_ATTEMPTS 对齐）。
   * 实测：上游是**成簇瞬时失败**的 —— 同一个请求上一次 56.7s 成功，下一次 13s 就空手而归。
   * 所以"HTTP 200 但流里没有图片数据"值得换一个全新请求再打一次。
   * 内容安全拒绝**不重试**（同一个提示词重试没有意义，见 lib/errors.mjs 的 content_refusal）。
   * 设 GENERATE_RETRY_ATTEMPTS=1 即可关闭。
   */
  retryAttempts: Number(process.env.GENERATE_RETRY_ATTEMPTS || 2),
  retryDelayMs: Number(process.env.GENERATE_RETRY_DELAY_MS || 3000),

  /**
   * 【2026-10-16 新增】生图走哪条路：
   *   native（默认）= 直接打 /v1/images/generations｜edits（原生图像端点）
   *                   —— 快 2~3 倍（文生图 14.6s / 参考图 24.5s / 被拒 26.9s）
   *                   —— **没有对话模型**：所以不会再出现"抱歉，我无法基于这张角色图…"这类
   *                      【对话式拒绝】（线上日志里出现过 6 次，重试永远不会好）
   *                   —— 内容安全拒绝会带回**结构化信息**（判定阶段/类别/请求 ID）
   *   responses     = 老路（/v1/responses + image_generation 工具）：有细粒度阶段进度，
   *                   但慢、且会被对话模型拒绝。留着做对照和一键回滚。
   */
  generatePath: (process.env.GENERATE_PATH || 'native').toLowerCase() === 'responses' ? 'responses' : 'native',
  // 原生路用的**图像模型名**（网页优先固定 gpt-image-2，Codex 原生支持指定 2.6-flare / 2.6-sunburst / 2）
  imageModel: process.env.IMAGE_MODEL || 'gpt-image-2',
  // 可选的生图模型：gpt-image-2* = 网页管线优先；codex-gpt-image-* = 只走订阅原生
  imageModelChoices: ['gpt-image-2.6-flare', 'gpt-image-2.6-sunburst', 'codex-gpt-image-2.6-flare', 'codex-gpt-image-2.6-sunburst', 'gpt-image-2', 'codex-gpt-image-2'],
  // 原生路的硬上限：慢图（4K/复杂构图）不该被 300s 掐掉；
  // 上游空闲检测由网关（imagegen-shim）负责，这里只兜底
  nativeWallMs: Number(process.env.NATIVE_WALL_MS || 900000),
  // 原生路没有细粒度阶段事件 → 用它给用户"还活着"的进度心跳
  progressTickMs: Number(process.env.PROGRESS_TICK_MS || 10000),

  /**
   * 【2026-10-16 新增】定期清理：
   *   · 图片与对话记录**超过 TTL 就删**（默认 90 天 = 3 个月）
   *   · 目的是防磁盘占满（这台机器只有 20G，单张图 1~7MB）
   *   · 设 IMAGE_TTL_DAYS=0 可关闭清理
   */
  imageTtlDays: Number(process.env.IMAGE_TTL_DAYS || 90),
  cleanupIntervalHours: Number(process.env.CLEANUP_INTERVAL_HOURS || 24),

  /**
   * WebP（显示用）。原 PNG 永远保留 → 只有带 ?raw=1 下载时才拿原图。
   *   · WEBP=0        关闭（完全退回 PNG）
   *   · WEBP_MAX_W    显示用的最长边，默认 1600
   *   · WEBP_QUALITY  质量，默认 82（肉眼几乎无差别）
   */
  webpEnabled: String(process.env.WEBP ?? '1') !== '0',
  webpMaxW: Number(process.env.WEBP_MAX_W || 1600),
  webpQuality: Number(process.env.WEBP_QUALITY || 82),
};

if (!CFG.relayToken) {
  console.error('[FATAL] 缺 RELAY_TOKEN（中转站的 sk- 令牌）');
  process.exit(1);
}
// ⚠️ token 模式下不需要本地口令/名单（凭据就是各自的中转站令牌），别在这里把它拦下来
if (CFG.authMode !== 'token' && !CFG.password && CFG.users.length === 0) {
  console.error('[FATAL] 缺 ACCESS_PASSWORD 或 ACCESS_USERS —— 这个站会消耗你的账号额度，必须设口令');
  console.error('        或者用 AUTH_MODE=token（口令=各自的中转站令牌）');
  process.exit(1);
}

const PUBLIC_DIR = path.join(__dirname, 'public');

// 【2026-10-16】构建指纹：静态文件或 server.mjs 一变就变 → 前端据此判断「该刷新了」。
// 用 size+mtime（每次启动算一次，成本≈0），部署/重启都会换新值。
const BUILD = (() => {
  const h = crypto.createHash('sha1');
  for (const f of ['server.mjs', 'lib/errors.mjs', 'public/app.js', 'public/index.html', 'public/style.css']) {
    try {
      const st = fs.statSync(path.join(__dirname, f));
      h.update(`${f}:${st.size}:${Math.round(st.mtimeMs)}`);
    } catch { /* 文件不存在就跳过 */ }
  }
  return h.digest('hex').slice(0, 12);
})();
const STARTED_AT = new Date().toISOString();
const API_BASE = CFG.relayBase.endsWith('/v1') ? CFG.relayBase : CFG.relayBase + '/v1';
const RESPONSES_URL = API_BASE + '/responses';

// ---------------------------------------------------------------- 小工具
await fsp.mkdir(CFG.dataDir, { recursive: true });

// 会话密钥：没配就生成一次并落盘，重启后 cookie 仍然有效
let SESSION_SECRET = process.env.SESSION_SECRET || '';
if (!SESSION_SECRET) {
  const f = path.join(CFG.dataDir, '.session-secret');
  try { SESSION_SECRET = (await fsp.readFile(f, 'utf8')).trim(); } catch {}
  if (!SESSION_SECRET) {
    SESSION_SECRET = crypto.randomBytes(32).toString('hex');
    await fsp.writeFile(f, SESSION_SECRET, { mode: 0o600 });
  }
}

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const json = (res, code, obj, extra = {}) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), ...extra });
  res.end(body);
};
const safeName = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64) || 'x';

/** 校验并解析参考图 data URL → { mime, ext, bytes, dataUrl } */
function parseRefDataUrl(s) {
  const m = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$/.exec(String(s || ''));
  if (!m) return null;
  const mime = m[1] === 'image/jpg' ? 'image/jpeg' : m[1];
  const bytes = Buffer.from(m[2].replace(/\s/g, ''), 'base64');
  if (bytes.length < 32) return null;
  const ext = mime === 'image/jpeg' ? 'jpg' : mime.split('/')[1];
  return { mime, ext, bytes, dataUrl: `data:${mime};base64,${bytes.toString('base64')}` };
}

function sign(v) { return crypto.createHmac('sha256', SESSION_SECRET).update(v).digest('base64url'); }
function makeSession(user, days = 30) {
  const exp = Date.now() + days * 864e5;
  const payload = `${user}|${exp}`;
  return `${Buffer.from(payload).toString('base64url')}.${sign(payload)}`;
}
function readSession(cookieHeader) {
  const raw = /(?:^|;\s*)mssk_img=([^;]+)/.exec(cookieHeader || '')?.[1];
  if (!raw) return null;
  const [b64, mac] = raw.split('.');
  if (!b64 || !mac) return null;
  let payload;
  try { payload = Buffer.from(b64, 'base64url').toString('utf8'); } catch { return null; }
  const expect = sign(payload);
  if (mac.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expect))) return null;
  const [user, exp] = payload.split('|');
  if (!user || Number(exp) < Date.now()) return null;
  return { user, exp: Number(exp) };
}
function checkPassword(user, password) {
  if (CFG.password) {
    // 单人共享口令：用户名固定为 owner
    if (user && user !== 'owner') return false;
    return password.length === CFG.password.length &&
      crypto.timingSafeEqual(Buffer.from(password), Buffer.from(CFG.password));
  }
  const hit = CFG.users.find((u) => u.name === user);
  if (!hit) return false;
  return password.length === hit.password.length &&
    crypto.timingSafeEqual(Buffer.from(password), Buffer.from(hit.password));
}

/**
 * token 模式：拿这个令牌去 new-api 问一次「你认不认它」。
 * 实测（2026-09-21，容器内网）：
 *   不带令牌 → 401；带的令牌有效 → 200；伪造的令牌 → 401
 * 所以 /v1/models 就是个可靠的"令牌是否有效"检查器，不需要改 new-api 后端。
 * 注意：new-api 连不上时**不放行**（本站生图本来就要靠它，放行只会让人以为能用）。
 */
async function verifyRelayToken(token) {
  try {
    const r = await fetch(API_BASE + '/models', {
      headers: { Authorization: 'Bearer ' + token },
      signal: AbortSignal.timeout(Number(process.env.TOKEN_CHECK_TIMEOUT_MS || 8000)),
    });
    return { ok: r.ok, status: r.status };
  } catch (e) {
    return { ok: false, status: 0, error: e.message };
  }
}

/** 统一登录判定。返回 { ok, user, reason } */
async function checkCredential(user, password) {
  if (CFG.authMode !== 'token') {
    return checkPassword(user, password)
      ? { ok: true, user: CFG.password ? 'owner' : user }
      : { ok: false, reason: '口令不正确' };
  }

  // ---- token 模式：**只用令牌登录**，不需要用户名 ----
  // 身份取令牌前 12 个字符：每人一个令牌 → 天然隔离，不用再维护名单
  const raw = String(password || '').trim();
  if (!raw) return { ok: false, reason: '请粘贴你的中转站令牌' };
  const token = /^sk-/.test(raw) ? raw : 'sk-' + raw;   // 容错：漏了 sk- 也认

  const v = await verifyRelayToken(token);
  if (!v.ok) {
    log('登录失败：令牌校验未通过 status=', v.status);
    return {
      ok: false,
      reason: v.status === 401 ? '令牌无效或已被吊销（去后台确认一下）' : '无法连接中转站校验令牌，稍后再试',
    };
  }
  const identity = token.slice(0, 12);
  log(`登录成功 ${identity}…（令牌实时校验通过）`);
  return { ok: true, user: identity };
}

// ---------------------------------------------------------------- 存储
const userDir = (user) => path.join(CFG.dataDir, 'users', safeName(user));
const convFile = (user, id) => path.join(userDir(user), 'conversations', `${safeName(id)}.json`);
const imgDir = (user, id) => path.join(userDir(user), 'images', safeName(id));

async function listConversations(user) {
  const dir = path.join(userDir(user), 'conversations');
  let names = [];
  try { names = await fsp.readdir(dir); } catch { return []; }
  const out = [];
  for (const n of names.filter((n) => n.endsWith('.json'))) {
    try {
      const c = JSON.parse(await fsp.readFile(path.join(dir, n), 'utf8'));
      out.push({
        id: c.id, title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt,
        count: (c.messages || []).reduce((sum, m) => sum + (Array.isArray(m.images) ? m.images.length : 0), 0),
        cover: (c.messages || []).flatMap((m) => m.images || []).slice(-1)[0]?.url || null,
      });
    } catch {}
  }
  return out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}
async function readConversation(user, id) {
  try { return JSON.parse(await fsp.readFile(convFile(user, id), 'utf8')); }
  catch { return null; }
}
async function writeConversation(user, conv) {
  conv.updatedAt = Date.now();
  await fsp.mkdir(path.dirname(convFile(user, conv.id)), { recursive: true });
  const tmp = convFile(user, conv.id) + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(conv, null, 2));
  await fsp.rename(tmp, convFile(user, conv.id));
}
function newConversation(user) {
  const id = 'c' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
  return { id, user, title: '新对话', createdAt: Date.now(), updatedAt: Date.now(), messages: [] };
}

// ---------------------------------------------------------------- 请求内容组装
/**
 * 两条线分清楚，不再有"勾选才生效"的开关：
 *
 *   ① **上下文** = 这个对话里的文字历史，**永远自动带上**（和 Codex 一样无状态重发）。
 *      模型因此记得你前面描述过的风格、主角、设定。
 *   ② **参考图** = 图片，**只认托盘里那些**（用户上传的 / 点了"用作参考图"的）。
 *      想拿上一张生成结果去改，就点那张图下面的"用作参考图"，它会变成可见的参考图1。
 *
 * 为什么不做"自动带上一张图"：同一个效果有两个入口（勾选框 + 托盘）会让人分不清
 * "到底是用它当参考，还是只是保留上下文"，所以只留显式的那个。
 *
 * 多张参考图时，模型靠**顺序 + 提示词里的编号**区分，所以下面自动加一行编号说明。
 */
function buildInput(conv, { prompt, refDataUrls = [] }) {
  const input = [];
  // 【2026-11-24】修旧 bug：streamGenerate 在调 buildInput 前已经把本轮 userMsg push 进了 conv.messages，
  // 以前直接遍历 conv.messages 会把当前提示词重复发两遍；这里改为只取历史轮次（slice(0, -1)）。
  const prior = Array.isArray(conv.messages) ? conv.messages.slice(0, -1) : [];
  for (const m of prior) {
    if (!m || !m.text) continue;
    if (m.role === 'user') {
      input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: m.text }] });
    } else {
      input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: m.text }] });
    }
  }

  const images = [...refDataUrls];
  let text = prompt;
  if (images.length > 1) {
    const labels = images.map((_, i) => `参考图${i + 1}`).join('、');
    text = `（本次附带 ${images.length} 张图，按出现顺序依次是：${labels}）\n${prompt}`;
  }
  const content = [{ type: 'input_text', text }];
  for (const url of images) content.push({ type: 'input_image', image_url: url });
  input.push({ type: 'message', role: 'user', content });
  return input;
}

const CODEX_IMAGE_INSTRUCTIONS = [
  '你是专业图像生成执行助手，服务于网页生图客户端，请严格协同以下原则：',
  '1. 若用户提示词已经详细完整（包含具体主体、构图、光线、画幅比例、风格或细节要求），请忠实保留用户的全部描述与原始意图，直接调用 image_generation 生成，不要擅自删改或替用户更改画幅/主体/风格。',
  '2. 若用户只给出简短想法、或基于本对话历史提出的修改要求，请结合对话上下文补全合理的视觉细节后调用 image_generation。',
  '3. 除非用户明确要求讨论方案或存在无法判断的明显冲突，否则直接调用 image_generation 出图。',
].join('\n');

const EFFORT_BY_MODEL = {
  // 【2026-11-24】Codex Responses 实测档位（minimal 全不支持；gpt-5.5 不支持 max；ultra 实际按 max 执行故简化为 5 档）
  'gpt-5.5': ['low', 'medium', 'high', 'xhigh'],
  'gpt-5.6-luna': ['low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-5.6-sol': ['low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-5.6-terra': ['low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-6-luna': ['low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-6-sol': ['low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-6-astra': ['low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-6.1-sol': ['low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-6.1-terra': ['low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-6.2-sol': ['low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-6.2-astra': ['low', 'medium', 'high', 'xhigh', 'max'],
};
const DEFAULT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const effortsFor = (model) => EFFORT_BY_MODEL[model] || DEFAULT_EFFORTS;

const CODEX_MODEL_ORDER = [
  'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6.1-terra',
  'gpt-6-sol', 'gpt-6-astra', 'gpt-6-luna',
  'gpt-5.6-sol', 'gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.5',
];
const FALLBACK_MODELS = ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6-astra', 'gpt-5.6-sol'];
let modelsCache = { at: 0, list: FALLBACK_MODELS };
async function listModels() {
  if (Date.now() - modelsCache.at < 10 * 60 * 1000) return modelsCache.list;
  try {
    const r = await fetch(API_BASE + '/models', { headers: { Authorization: `Bearer ${CFG.relayToken}` }, signal: AbortSignal.timeout(8000) });
    if (r.ok) {
      const j = await r.json();
      const list = (j.data || [])
        .filter((m) => Array.isArray(m.supported_endpoint_types) && m.supported_endpoint_types.includes('openai-response'))
        .filter((m) => !(Array.isArray(m.supported_endpoint_types) && m.supported_endpoint_types.includes('image-generation')))
        .filter((m) => !/(?:^gpt-image|auto-review|gpt-reserve|memory4)/i.test(m.id))
        .map((m) => m.id);
      if (list.length) {
        list.sort((a, b) => {
          const ia = CODEX_MODEL_ORDER.indexOf(a);
          const ib = CODEX_MODEL_ORDER.indexOf(b);
          if (ia !== -1 || ib !== -1) return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
          return b.localeCompare(a);
        });
        modelsCache = { at: Date.now(), list };
        return list;
      }
      log('上游模型列表里没有支持 Responses 的模型，用兜底清单');
    }
  } catch (e) { log('拉模型列表失败，用兜底清单：', e.message); }
  modelsCache = { at: Date.now(), list: FALLBACK_MODELS };
  return modelsCache.list;
}

// [2026-11-05] 从 GIF 头读宽高（Logical Screen Descriptor，偏移 6，小端 2 字节）
function gifSize(buf) {
  if (!buf || buf.length < 10) return null;
  if (buf[0] !== 0x47 || buf[1] !== 0x49 || buf[2] !== 0x46) return null;  // GIF
  return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
}

function pngSize(buf) {  if (buf.length > 24 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  }
  return null;
}

// ---------------------------------------------------------------- 阶段映射
/**
 * 把上游/中转站的报错分类，好让界面给出"能照做"的提示。
 * 两种过载要分清（交接文档里的实测结论）：
 *   · server_is_overloaded  → **上游**（OpenAI）过载：HTTP 200，但流里带 error 事件，
 *     且 headers.x-retry-metadata = NO_MORE_RETRY（上游在说"别再重试了"）
 *   · system cpu overloaded → **我们中转站**的 CPU 打满（1 核），HTTP 503
 */
/** 把上游 SSE 事件翻成前端能显示的阶段 */
function stageOf(event) {
  switch (event) {
    case 'response.created':
    case 'response.in_progress': return { stage: 'connected', label: '已连接上游' };
    case 'response.image_generation_call.in_progress': return { stage: 'drawing', label: '开始绘制' };
    case 'response.image_generation_call.generating': return { stage: 'generating', label: '绘制中' };
    case 'response.image_generation_call.completed': return { stage: 'finalizing', label: '收尾' };
    case 'response.completed': return { stage: 'completed', label: '完成' };
    // 注意：不要映射 response.output_item.added ——
    // 它在开头(reasoning)和结尾(message)各触发一次，会在"收尾"之后把进度打回"理解提示词"
    default: return null;
  }
}

// ---------------------------------------------------------------- 长超时 HTTP & Multipart（零依赖）
/**
 * 【2026-11-24】Node 内置 fetch (undici) 默认 headersTimeout 固定 300s：
 * 即使外层把 nativeWallMs 设为 900s，慢图/长思考超过 300s 仍会被 undici 直接掐成 TypeError: fetch failed。
 * 这里改用内置 node:http/https，彻底解除 300s 隐形上限，并支持 AbortSignal 立即断开上游。
 */
function buildMultipart(fields = [], files = []) {
  const boundary = '----MsskWeb' + crypto.randomBytes(12).toString('hex');
  const chunks = [];
  for (const [name, value] of fields) {
    if (value === undefined || value === null || value === '') continue;
    chunks.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${String(value)}\r\n`,
      'utf8',
    ));
  }
  for (const f of files) {
    chunks.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.mime}\r\n\r\n`,
      'utf8',
    ));
    chunks.push(f.bytes);
    chunks.push(Buffer.from('\r\n', 'utf8'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return { contentType: `multipart/form-data; boundary=${boundary}`, body: Buffer.concat(chunks) };
}

function httpRequestLong(urlStr, { method = 'POST', headers = {}, body = null, signal = null, timeoutMs = 900000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const mod = u.protocol === 'https:' ? https : http;
    const bodyBuf = body == null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'));
    const reqHeaders = { ...headers };
    if (bodyBuf) reqHeaders['Content-Length'] = String(bodyBuf.length);

    let settled = false;
    const done = (fn, arg) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(arg);
    };

    const req = mod.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method,
      headers: reqHeaders,
    }, (res) => {
      const bufs = [];
      res.on('data', (c) => bufs.push(c));
      res.on('end', () => {
        const txt = Buffer.concat(bufs).toString('utf8');
        const status = res.statusCode || 0;
        done(resolve, { ok: status >= 200 && status < 300, status, text: async () => txt });
      });
      res.on('error', (err) => done(reject, err));
    });

    const onAbort = () => {
      const err = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
      req.destroy(err);
      done(reject, err);
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (timeoutMs > 0) {
      req.setTimeout(timeoutMs, () => {
        const err = Object.assign(new Error(`upstream timeout after ${Math.round(timeoutMs / 1000)}s`), { name: 'AbortError' });
        req.destroy(err);
        done(reject, err);
      });
    }
    req.on('error', (err) => done(reject, err));
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

// ---------------------------------------------------------------- Codex 原生生图模型清单 & 网页通道健康缓存
const CODEX_IMAGE_LABELS = {
  'codex-gpt-image-2.6-flare': 'GPT-Image 2.6 Flare（推荐）',
  'codex-gpt-image-2.6-sunburst': 'GPT-Image 2.6 Sunburst',
  'codex-gpt-image-2': 'GPT-Image 2（自动升级）',
};
const CODEX_IMAGE_FALLBACK = ['codex-gpt-image-2.6-flare', 'codex-gpt-image-2.6-sunburst', 'codex-gpt-image-2'];
let codexImageModelsCache = { at: 0, list: CODEX_IMAGE_FALLBACK };

async function listCodexImageModels() {
  if (Date.now() - codexImageModelsCache.at < 10 * 60 * 1000) return codexImageModelsCache.list;
  try {
    const r = await fetch(CFG.shimBase + '/v1/models', { signal: AbortSignal.timeout(5000) });
    if (r.ok) {
      const j = await r.json();
      const ids = (j.data || []).map((x) => x.id).filter((id) => /^codex-gpt-image/i.test(id));
      if (ids.length) {
        // 优先把 2.6-flare 排第一
        const order = (id) => (id === 'codex-gpt-image-2.6-flare' ? 0 : id === 'codex-gpt-image-2.6-sunburst' ? 1 : 2);
        ids.sort((a, b) => order(a) - order(b));
        codexImageModelsCache = { at: Date.now(), list: ids };
        return ids;
      }
    }
  } catch { /* 兜底 */ }
  return codexImageModelsCache.list;
}

let webStatusCache = { at: 0, value: null };
async function getWebStatusCached() {
  if (webStatusCache.value && Date.now() - webStatusCache.at < 60_000) return webStatusCache.value;
  try {
    const r = await fetch(CFG.shimBase + '/health', { signal: AbortSignal.timeout(5000) });
    const j = await r.json();
    const w = (j && j.web) || {};
    const accounts = Array.isArray(w.accounts) ? w.accounts : [];
    const now = Date.now();
    let minHours = null;
    let earliestIso = null;
    let expiredCount = 0;
    for (const a of accounts) {
      if (a.expired) expiredCount++;
      if (a.expiresAt) {
        const ms = Date.parse(a.expiresAt) - now;
        const hrs = ms / 3600000;
        if (minHours === null || hrs < minHours) {
          minHours = hrs;
          earliestIso = a.expiresAt;
        }
      }
    }
    const val = {
      ok: true,
      reachable: true,
      enabled: w.enabled !== false,
      expiredCount: expiredCount || (w.expired ? 1 : 0),
      minExpiresInHours: minHours === null ? null : Math.round(minHours),
      earliestExpiresAt: earliestIso,
      poolTotal: Number(w.poolTotal || accounts.length || 0),
      blockedCount: Number(w.blockedCount || 0),
      breakerLeftS: Number(w.breakerLeftS || 0),
    };
    webStatusCache = { at: Date.now(), value: val };
    return val;
  } catch (e) {
    const val = { ok: false, reachable: false, enabled: true, error: String(e.message || e).slice(0, 120) };
    webStatusCache = { at: Date.now(), value: val };
    return val;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 上游的"内容安全拒绝"不是 error 事件，而是一段普通文字。
 * 认出来就别重试了（同一提示词重试必然再被拒，白烧额度）。
 */
const REFUSAL_RE = /内容安全|安全系统|内容政策|安全政策|safety system|image safety|flagged by the image|rejected by the image|couldn[’']t generate this image|unable to generate this image/i;
const isRefusalText = (s) => !!s && REFUSAL_RE.test(String(s));

// ---------------------------------------------------------------- SSE 上游解析
async function streamGenerate({ conv, prompt, refs = [], model, effort, imageModel = '',
  pipeline = 'web', modelLabel = '', effortLabel = '',
  webMode = '', webModel = '', webEffort = '',
  res, user, outerAc = null }) {
  // 【2026-11-24】对齐官方 ChatGPT 网页端：完全原样透传用户输入，不再暗中在开头拼接
  // "Requirements: Aspect ratio / transparent background"，避免和用户提示词里的画幅描述打架。
  const effPrompt = prompt;
  const isCodex = pipeline === 'codex';
  const isCodexDirect = isCodex && effort === 'direct';
  // 【2026-11-24】Codex 原生协同路由：
  //   · effort === 'direct'（直出）→ 直打 /v1/images/* (codex-gpt-image-2.6-flare)，最快、零改写
  //   · effort 为 low/medium/high/xhigh/max → 走 /v1/responses + 所选 Codex 对话模型 + 推理档 + imagegen 风格协同指令
  const useResponses = CFG.generatePath === 'responses' || (isCodex && !isCodexDirect);
  const useImageModel = isCodex
    ? (CFG.imageModelChoices.includes(imageModel) && /^codex-/i.test(imageModel) ? imageModel : 'codex-gpt-image-2.6-flare')
    : (CFG.imageModelChoices.includes(imageModel) && !/^codex-/i.test(imageModel) ? imageModel : 'gpt-image-2');

  // 参考图先落盘（每轮都存，对话历史里能看见"当时喂了什么图"）
  const refRecords = [];
  if (refs.length) {
    const dir = imgDir(user, conv.id);
    await fsp.mkdir(dir, { recursive: true });
    for (const rf of refs) {
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const file = `ref-${stamp}-${crypto.randomBytes(2).toString('hex')}.${rf.ext}`;
      await fsp.writeFile(path.join(dir, file), rf.bytes);
      refRecords.push({ file, url: `/api/images/${conv.id}/${file}`, bytes: rf.bytes.length });
    }
    log(`收到 ${refs.length} 张参考图，共 ${(refs.reduce((s, r) => s + r.bytes.length, 0) / 1024 / 1024).toFixed(2)}MB`);
  }

  const userMsg = { role: 'user', text: prompt, at: Date.now(), images: [], refs: refRecords };
  conv.messages.push(userMsg);
  if (conv.title === '新对话') conv.title = prompt.slice(0, 24) || (refRecords.length ? '参考图生成' : '新对话');
  await writeConversation(user, conv);

  const body = {
    model: model || CFG.relayModel,
    store: false,
    stream: true,
    instructions: CODEX_IMAGE_INSTRUCTIONS,
    tools: [{ type: 'image_generation' }],
    tool_choice: { type: 'image_generation' },
    input: buildInput(conv, { prompt: effPrompt, refDataUrls: refs.map((r) => r.dataUrl) }),
  };
  if (effort && effort !== 'direct') body.reasoning = { effort };

  const send = (obj) => {
    if (obj && obj.stage) {                     // 把阶段记到 job 上，刷新后能恢复进度
      const j = jobs.get(`${user}/${conv.id}`);
      if (j) j.stage = obj.stage;
    }
    try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch { /* 没人看了 */ }
  };
  send({ type: 'stage', stage: 'submitting', label: refs.length ? '正在上传参考图并提交…' : '正在提交请求…' });

  const ac = outerAc || new AbortController();
  let clientGone = false;      // 断线只表示不再往这个 res 写，任务继续跑完并落库
  const onClose = () => { clientGone = true; };
  res.on('close', onClose);
  const wallMs = CFG.nativeWallMs;
  const timer = setTimeout(() => ac.abort('timeout'), wallMs);
  // 定时发心跳：给用户实时反馈，同时防止 Cloudflare / 反代 100s 空闲掐断
  const ticker = setInterval(() => {
    if (res.writableEnded) return;
    try {
      res.write(`data: ${JSON.stringify({ type: 'stage', stage: 'generating', label: `正在等待模型响应（已用 ${((Date.now() - t0) / 1000).toFixed(0)}s）…`, elapsed: (Date.now() - t0) / 1000 })}\n\n`);
    } catch { /* 客户端走了就算了 */ }
  }, CFG.progressTickMs);

  const t0 = Date.now();
  let all = '';
  let lastStage = '';
  let resultB64 = null;
  let resultMime = 'image/png';
  let degradedNote = '';
  let usedUpstreamModel = '';
  let resultSprite = '';
  let resultAnim = null;
  let resultItems = [];
  let textOnlyReply = '';
  let finalText = '';
  let failed = false;
  const attempts = Math.max(1, CFG.retryAttempts);
  try {
   for (let attempt = 1; attempt <= attempts; attempt += 1) {
    all = ''; lastStage = ''; resultB64 = null; resultItems = []; textOnlyReply = ''; finalText = '';
    if (attempt > 1) {
      log(`↻ 重试 ${attempt}/${attempts}（上一次 HTTP 200 但没有图片）`);
      send({ type: 'stage', stage: 'retrying', label: `上游这次未返回内容，正在重试 ${attempt}/${attempts}…` });
      await sleep(CFG.retryDelayMs);
    }
    if (!useResponses) {
      const nativeUrl = refs.length
        ? `${CFG.relayBase}/v1/images/edits`
        : `${CFG.relayBase}/v1/images/generations`;
      send({ type: 'stage', stage: 'submitting', label: refs.length ? '正在上传参考图…' : '正在提交请求…' });
      const waitStageTimer = setTimeout(() => {
        send({ type: 'stage', stage: 'generating', label: isCodex ? '已提交至 Codex 原生通道，等待出图…' : '已提交，等待模型响应…' });
      }, 800);
      let resp;
      // 【2026-10-27】对话续接钥匙：同一个本地对话 → 同一个上游对话（仅网页管线使用，Codex 原生无多轮记忆）。
      const webConvKey = crypto.createHash('sha256').update(String(user || '')).digest('hex').slice(0, 12)
        + ':' + conv.id;
      if (refs.length) {
        const fields = [
          ['model', useImageModel],
          ['prompt', effPrompt],
        ];
        if (!isCodex) {
          fields.push(['web_conv_key', webConvKey]);
          if (webMode) fields.push(['web_mode', webMode]);
          if (webModel) fields.push(['web_model', webModel]);
          if (webEffort) fields.push(['web_effort', webEffort]);
        }
        const files = refs.map((rf, idx) => ({
          name: 'image',
          filename: `ref${idx + 1}.${rf.ext}`,
          mime: rf.ext === 'jpg' || rf.ext === 'jpeg' ? 'image/jpeg'
            : rf.ext === 'webp' ? 'image/webp' : 'image/png',
          bytes: rf.bytes,
        }));
        const mp = buildMultipart(fields, files);
        resp = await httpRequestLong(nativeUrl, {
          method: 'POST',
          headers: { Authorization: `Bearer ${CFG.relayToken}`, 'Content-Type': mp.contentType },
          body: mp.body,
          signal: ac.signal,
          timeoutMs: wallMs,
        });
      } else {
        const payload = {
          model: useImageModel,
          prompt: effPrompt,
          n: 1,
        };
        if (!isCodex) {
          // ⚠️ new-api 的 ImageRequest 是强类型结构体，JSON 未知顶层字段会被丢弃，
          //    style 是 json.RawMessage，能原样透传到 shim。
          payload.style = {
            mssk_conv: webConvKey,
            ...(webMode ? { mssk_mode: webMode } : {}),
            ...(webModel ? { mssk_model: webModel } : {}),
            ...(webEffort ? { mssk_effort: webEffort } : {}),
          };
        }
        resp = await httpRequestLong(nativeUrl, {
          method: 'POST',
          headers: { Authorization: `Bearer ${CFG.relayToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: ac.signal,
          timeoutMs: wallMs,
        });
      }
      const txt = await resp.text();
      clearTimeout(waitStageTimer);
      all = txt;
      if (!resp.ok) {
        let code = '', msg = '';
        try { const j = JSON.parse(txt); msg = j?.error?.message || ''; code = j?.error?.code || ''; } catch { /* 非 JSON */ }
        const stage = /判定阶段=([^，,]+)/.exec(msg)?.[1] || '';
        const cats = /类别=([^，,]+)/.exec(msg)?.[1] || '';
        const rid = /请求ID=([0-9a-fA-F-]{8,})/.exec(msg)?.[1] || '';
        const isRefusal = /moderation_blocked/.test(code) || /内容安全|内容政策|安全政策|safety system/i.test(msg);
        const cls = classifyError(txt + ' ' + msg, { pipeline: isCodex ? 'codex' : 'web' });
        const packet = {
          type: 'error',
          message: isRefusal
            ? humanizeModeration({ stage, categories: cats, requestId: rid, rawMessage: msg })
            : `中转站返回 HTTP ${resp.status}${translateUpstream(msg) ? `（${translateUpstream(msg)}）` : ''}`,
          detail: [
            msg ? `上游原话：${msg}` : '',
            `code=${code || '-'} pipeline=${isCodex ? 'codex' : 'web'}${stage ? ` stage=${stage}` : ''}${cats ? ` categories=${cats}` : ''}${rid ? ` request_id=${rid}` : ''}`,
          ].filter(Boolean).join('\n'),
          ...cls,
        };
        if (isRefusal) {
          packet.code = 'content_safety';
          packet.stage = stage;
          packet.categories = cats;
          packet.request_id = rid;
        }
        log(`⚠️ images接口失败 [${packet.code}] 用时 ${((Date.now() - t0) / 1000).toFixed(1)}s：${(msg || txt).slice(0, 200)}`);
        send(packet);
        failed = true;
        break;
      }
      let parsed = null;
      try { parsed = JSON.parse(txt); } catch { /* 非 JSON：下面按"没有图"处理 */ }
      if (parsed && parsed.web_model) usedUpstreamModel = String(parsed.web_model);
      if (parsed && parsed.degraded) {
        degradedNote = String(parsed.degraded_reason || '网页管线不可用，已自动切备用通道');
        log(`⚠️ 本次图片来自备用通道（${degradedNote}）`);
      }
      // 【2026-11-24】网页管线纯文本回复（如模型反问确认比例/需求或直接文字回答）：
      // 不重试、不撤回用户消息，直接作为助手文字气泡留在对话流里（和官方 ChatGPT 网页端一致）。
      if (parsed && typeof parsed.text_reply === 'string' && parsed.text_reply.trim()
          && (!Array.isArray(parsed.data) || !parsed.data.some((x) => x && x.b64_json))) {
        textOnlyReply = parsed.text_reply.trim();
        log(`💬 网页管线纯文本回复 用时 ${((Date.now() - t0) / 1000).toFixed(1)}s：${textOnlyReply.slice(0, 120)}`);
        break;
      }
      if (Array.isArray(parsed?.data)) {
        const items = parsed.data.filter((x) => x && x.b64_json);
        if (items.length > 1) log(`上游本次返回 ${items.length} 张（多图）`);
        if (items.length) {
          resultItems = items.map((x) => ({
            b64_json: String(x.b64_json),
            mime_type: x.mime_type ? String(x.mime_type) : '',
            sprite_sheet: x.sprite_sheet ? String(x.sprite_sheet) : '',
            animation: x.animation || null,
          }));
          resultB64 = resultItems[0].b64_json;
          resultMime = resultItems[0].mime_type || resultMime;
          resultSprite = resultItems[0].sprite_sheet || '';
          resultAnim = resultItems[0].animation || null;
        }
      }
      if (resultB64) {
        log(`✅ images接口(/v1/images/*) 出图 ${resultItems.length || 1} 张 ${(resultB64.length / 1024 / 1.37).toFixed(0)}KB 用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
        break;
      }
      finalText = txt.slice(0, 400);
      if (attempt < attempts) { log(`⚠️ images接口第 ${attempt} 次没有图片，准备重试`); continue; }
      break;
    }
    log(`→ Codex Responses 路由 model=${body.model} effort=${effort || 'default'} refs=${refs.length}`);
    const r = await fetch(RESPONSES_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${CFG.relayToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
    if (!r.ok) {
      const txt = await r.text().catch(() => '');
      log('上游 HTTP', r.status, txt.slice(0, 200));
      send({ type: 'error', message: `中转站返回 HTTP ${r.status}`, detail: txt.slice(0, 600), ...classifyError(txt, { pipeline: 'codex' }) });
      failed = true;
      break;
    }

    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let respMeta = {};
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        all += chunk + '\n\n';
        const ev = /^event:\s*(\S+)/m.exec(chunk)?.[1];
        const data = /^data:\s*([\s\S]*)$/m.exec(chunk)?.[1] || '';
        if (!ev || ev === 'keepalive') continue;
        const st = stageOf(ev);
        if (st && st.stage !== lastStage) { lastStage = st.stage; send({ type: 'stage', elapsed: (Date.now() - t0) / 1000, ...st }); }
        if (ev === 'response.failed' || /"type"\s*:\s*"error"/.test(data)) {
          const msg = /"message"\s*:\s*"([^"]+)"/.exec(data)?.[1] || '上游返回错误';
          const cls = classifyError(msg, { pipeline: 'codex' });
          log(`⚠️ 上游流内报错 [${cls.code}] 用时 ${((Date.now() - t0) / 1000).toFixed(1)}s：${msg.slice(0, 200)}`);
          send({ type: 'error', message: msg, ...cls });
          failed = true;
          try { await reader.cancel(); } catch { /* 流已经断了 */ }
          break;
        }
        if (ev === 'response.image_generation_call.completed' && !resultB64) {
          resultB64 = /"result"\s*:\s*"([A-Za-z0-9+/=]{2000,})"/.exec(data)?.[1] || null;
        }
        if (ev === 'response.completed') {
          try {
            const j = JSON.parse(data);
            const rr = j?.response || j;
            if (rr?.model) usedUpstreamModel = String(rr.model);
            const imgCall = (rr?.output || []).find((o) => o && o.type === 'image_generation_call');
            respMeta = {
              model: rr?.model || '',
              reasoning: rr?.reasoning?.effort || '',
              imgSize: imgCall?.size || '',
              imgQuality: imgCall?.quality || '',
              imgModel: imgCall?.model || '',
              imgOutputFormat: imgCall?.output_format || '',
              tools: (rr?.tools || []).map((t) => ({ type: t?.type, model: t?.model, size: t?.size, quality: t?.quality })),
            };
          } catch { /* ignore */ }
        }
        const partText = /"text"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(data)?.[1];
        if (ev === 'response.output_text.done' && partText) {
          try { finalText = JSON.parse(`"${partText}"`); } catch { finalText = partText; }
        }
      }
    }
    if (Object.keys(respMeta).length) {
      log(`   [responses-meta] reqModel=${body.model} effort=${effort || '-'} meta=${JSON.stringify(respMeta)}`);
    }
    if (failed) break;
    if (resultB64) {
      log(`✅ Codex Responses 出图 1 张 ${(resultB64.length / 1024 / 1.37).toFixed(0)}KB 用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      break;
    }
    // 非拒画纯文本回复（例如模型反问确认细节）直接留在对话流里
    if (finalText && finalText.trim() && !isRefusalText(finalText) && !isRefusalText(all)) {
      textOnlyReply = finalText.trim();
      break;
    }
    if (isRefusalText(finalText) || isRefusalText(all)) break;
    if (attempt < attempts) { log(`⚠️ 第 ${attempt} 次没有图片数据，准备重试`); continue; }
   }
  } catch (e) {
    const aborted = e.name === 'AbortError';
    const userStopped = !!(outerAc && outerAc.signal && outerAc.signal.reason === 'user_stop');
    const isTimeout = aborted && !userStopped;
    log(userStopped ? '用户点击停止，已中止上游请求' : isTimeout ? '请求超时中止' : '请求失败', e.name, e.message);
    if (!clientGone) {
      const cls = isTimeout
        ? { code: 'network_error', hint: '生成耗时超过上限，已自动中止。可以直接点「重试」。' }
        : classifyError(e.message || '', { pipeline: isCodex ? 'codex' : 'web' });
      send({
        type: 'error',
        message: userStopped ? '已停止' : isTimeout ? '请求超时中止' : `请求失败：${e.message}`,
        detail: e.message || '',
        ...cls,
      });
    }
    conv.messages.pop();
    await writeConversation(user, conv);
    return;
  } finally {
    clearTimeout(timer);
    if (ticker) clearInterval(ticker);
    res.off('close', onClose);
  }

  // 【2026-11-24】纯文本回复（Point 8 进阶方案，网页管线与 Codex Responses 共用）：直接落为助手文字消息，方便同对话继续追答
  if (!failed && !resultB64 && textOnlyReply) {
    const assistantMsg = {
      role: 'assistant',
      text: textOnlyReply,
      at: Date.now(),
      images: [],
      meta: {
        elapsed: (Date.now() - t0) / 1000,
        pipeline: isCodex ? 'codex' : 'web',
        ...(isCodex ? { codexMode: 'responses' } : { mode: webMode || 'chat' }),
        model: isCodex ? (usedUpstreamModel || model) : (usedUpstreamModel || webModel || modelLabel || 'gpt-image-2'),
        modelLabel: isCodex ? (model || usedUpstreamModel) : (modelLabel || ''),
        effort: isCodex ? (effortLabel || effort || '') : (effortLabel || webEffort || ''),
        textOnly: true,
      },
    };
    conv.messages.push(assistantMsg);
    await writeConversation(user, conv);
    log(`请求结束（纯文本回复）`, ((Date.now() - t0) / 1000).toFixed(1) + 's');
    send({ type: 'done', message: assistantMsg, elapsed: (Date.now() - t0) / 1000, title: conv.title, textOnly: true });
    return;
  }

  if (!failed && !resultB64) {
    const m = [...all.matchAll(/"result"\s*:\s*"([A-Za-z0-9+/=]{2000,})"/g)].map((x) => x[1]).sort((a, b) => b.length - a.length)[0];
    resultB64 = m || null;
  }
  if (failed || !resultB64) {
    if (!failed) {
      const errMsg = /"message"\s*:\s*"([^"]+)"/.exec(all)?.[1];
      const errDetail = /"detail"\s*:\s*"([^"]+)"/.exec(all)?.[1];
      const reason = (finalText && finalText.trim()) || errMsg || errDetail || '';
      log(`❌ 没有图片数据 bytes=${all.length} 上游原话：${reason.slice(0, 200) || '(空)'}`);
      const zh = translateUpstream(reason);
      send({
        type: 'error',
        message: zh ? `${zh}${reason ? `｜上游原话：${reason.slice(0, 160)}` : ''}` : (reason || '上游没有返回图片数据'),
        detail: all.slice(0, 400),
        ...classifyError(reason || '', { pipeline: isCodex ? 'codex' : 'web' }),
      });
    }
    conv.messages.pop();
    await writeConversation(user, conv);
    return;
  }

  const dir = imgDir(user, conv.id);
  await fsp.mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);

  // 【2026-11-06】② 多图：data[] 里有几张就存几张、一起返回给前端。
  // 每张各自带 mime / sprite / animation（GIF 那张才有 sprite）。
  const items = (Array.isArray(resultItems) && resultItems.length)
    ? resultItems
    : [{ b64_json: resultB64, mime_type: resultMime, sprite_sheet: resultSprite, animation: resultAnim }];
  const savedImages = [];
  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx];
    const b64 = String(it.b64_json || '');
    if (!b64) continue;
    const bytes = Buffer.from(b64, 'base64');
    const mime = (it.mime_type || resultMime || 'image/png');
    const ext = mime === 'image/gif' ? 'gif' : 'png';
    const suffix = items.length > 1 ? `-${idx + 1}` : '';
    const file = `${stamp}${suffix}-${crypto.randomBytes(2).toString('hex')}.${ext}`;
    const pngPath = path.join(dir, file);
    await fsp.writeFile(pngPath, bytes);
    const size = ext === 'gif' ? gifSize(bytes) : pngSize(bytes);

    // [2026-11-05] 动图：额外保存 sprite sheet，供前端 canvas 播放与调速
    let spriteUrl = '';
    let spriteSize = null;
    if (it.sprite_sheet) {
      try {
        const sbuf = Buffer.from(String(it.sprite_sheet), 'base64');
        const sfile = `${stamp}${suffix}-${crypto.randomBytes(2).toString('hex')}-sprite.png`;
        await fsp.writeFile(path.join(dir, sfile), sbuf);
        spriteUrl = `/api/images/${conv.id}/${sfile}`;
        spriteSize = pngSize(sbuf);
        log(`sprite sheet 已保存 ${(sbuf.length / 1024).toFixed(0)}KB ${spriteSize ? spriteSize.w + 'x' + spriteSize.h : ''}`);
      } catch (e) {
        log('sprite sheet 保存失败（忽略）：' + e.message);
      }
    }

    // 同时生成显示用的 WebP（原图 PNG 保留，下载时才用）
    let webpBytes = 0;
    if (CFG.webpEnabled && sharp && ext !== 'gif') {
      try {
        const w = await makeWebp(pngPath);
        if (w) webpBytes = w.length;
      } catch (e) {
        log('WebP 生成失败（继续用 PNG）', file, e.message);
      }
    }

    savedImages.push({
      file, url: `/api/images/${conv.id}/${file}`, w: size?.w, h: size?.h, bytes: bytes.length, webpBytes,
      mime,
      ...(it.animation ? { animation: it.animation } : {}),
      ...(spriteUrl ? { spriteUrl, spriteW: spriteSize?.w, spriteH: spriteSize?.h } : {}),
    });
    log(`出图完成 [${savedImages.length}/${items.length}]`, file, (bytes.length / 1024).toFixed(0) + 'KB'
      + (webpBytes ? ` → WebP ${(webpBytes / 1024).toFixed(0)}KB` : ''));
  }
  if (!savedImages.length) {
    conv.messages.pop();
    await writeConversation(user, conv);
    send({ type: 'error', message: '上游返回了空图片' });
    return;
  }

  const assistantMsg = {
    role: 'assistant',
    text: finalText || '',          // 上游常常不返回文字，那就不要硬塞一句"已生成图片"
    at: Date.now(),
    images: savedImages,
    meta: {
      elapsed: (Date.now() - t0) / 1000,
      pipeline: isCodex ? 'codex' : 'web',
      ...(isCodex ? { codexMode: isCodexDirect ? 'direct' : 'responses' } : { mode: webMode || 'chat' }),
      model: isCodex
        ? (isCodexDirect ? useImageModel : (usedUpstreamModel || model))
        : (usedUpstreamModel || webModel || modelLabel || 'gpt-image-2'),
      modelLabel: isCodex
        ? (isCodexDirect ? 'Codex 直出 (2.6-flare)' : (model || usedUpstreamModel))
        : (modelLabel || ''),
      effort: isCodex
        ? (isCodexDirect ? '直出' : (effortLabel || effort || ''))
        : (effortLabel || webEffort || ''),
      ...(degradedNote ? { degraded: true, degradedReason: degradedNote } : {}),
    },
  };
  conv.messages.push(assistantMsg);
  await writeConversation(user, conv);

  log(`请求结束 共 ${savedImages.length} 张`, ((Date.now() - t0) / 1000).toFixed(1) + 's');
  send({ type: 'done', message: assistantMsg, elapsed: (Date.now() - t0) / 1000, title: conv.title });
}

/**
 * 把 <name>.png 转成同目录的 <name>.png.webp（显示用）。
 * 已存在就直接返回，不重复转。失败返回 null，调用方回落 PNG。
 */
async function makeWebp(pngPath) {
  if (!sharp) return null;
  const out = pngPath + '.webp';
  try {
    const st = await fsp.stat(out);
    if (st.size > 0) return { length: st.size, cached: true };
  } catch { /* 不存在，继续生成 */ }
  const buf = await sharp(pngPath)
    .rotate()                                        // 尊重 EXIF 方向
    .resize({ width: CFG.webpMaxW, withoutEnlargement: true })
    .webp({ quality: CFG.webpQuality, effort: 4 })
    .toBuffer();
  await fsp.writeFile(out, buf);
  return buf;
}

// ---------------------------------------------------------------- 静态文件
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};
async function serveStatic(res, rel) {
  const p = path.join(PUBLIC_DIR, rel);
  if (!p.startsWith(PUBLIC_DIR)) return json(res, 403, { error: 'forbidden' });
  try {
    const buf = await fsp.readFile(p);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(p).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  } catch {
    const buf = await fsp.readFile(path.join(PUBLIC_DIR, 'index.html'));
    res.writeHead(200, { 'Content-Type': MIME['.html'] });
    res.end(buf);
  }
}

// ---------------------------------------------------------------- 路由
const inFlight = new Set();
// 【2026-11-06】convKey(user/id) -> { ac, startedAt, prompt, stage }
// 作用：① 用户点「停止」时能精确掐掉这一条；② 刷新后前端能知道"这个对话还在后台跑"。
const jobs = new Map();
const lastStart = new Map();   // user -> 上次发起生成的时间戳

const server = http.createServer((req, res) => {
  // 处理器是 async 的：如果它 reject 而没人接，Node 会直接杀掉进程。
  // 客户端中断（上传参考图时点重试）最容易触发这种情况，所以这里必须兜住。
  handleRequest(req, res).catch((e) => {
    log('⚠️ 请求处理异常:', (e && e.message) || e);
    try {
      if (!res.headersSent) json(res, 500, { error: '内部错误' });
      else res.end();
    } catch { /* 连接已经没了，忽略 */ }
  });
});

async function handleRequest(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const cookie = req.headers.cookie || '';
  const session = readSession(cookie);

  const needAuth = (fn) => (...a) => {
    if (!session) return json(res, 401, { error: 'unauthorized' });
    return fn(...a);
  };

  try {
    // ---- 登录 ----
    if (p === '/api/login' && req.method === 'POST') {
      const body = await readBody(req);
      const { user = CFG.password ? 'owner' : '', password = '' } = body;
      const verdict = await checkCredential(user, password);
      if (!verdict.ok) {
        log('登录失败', user || '(空)', verdict.reason || '');
        return json(res, 401, { error: verdict.reason || '口令不正确' });
      }
      return json(res, 200, { ok: true, user: verdict.user }, { 'Set-Cookie': `mssk_img=${makeSession(verdict.user)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}` });
    }
    if (p === '/api/logout' && req.method === 'POST') {
      return json(res, 200, { ok: true }, { 'Set-Cookie': 'mssk_img=; Path=/; HttpOnly; Max-Age=0' });
    }
    if (p === '/api/me') return session ? json(res, 200, { user: session.user }) : json(res, 401, { error: 'unauthorized' });
    // 前端轮询它判断是否该强制刷新（不需要登录；返回里没有敏感信息）
    if (p === '/api/version') return json(res, 200, { build: BUILD, startedAt: STARTED_AT });
    if (p === '/api/health') {
      // token 模式：只要一个令牌框，不显示用户名
      const multiUser = CFG.authMode === 'token' ? false : (!CFG.password && CFG.users.length > 0);
      return json(res, 200, {
        ok: true, model: CFG.relayModel, upstream: RESPONSES_URL, multiUser, authMode: CFG.authMode,
        // 运行时可观测：此刻在画几张 / 上限几张（排查"没排上"时一眼看清）
        inFlight: inFlight.size, maxConcurrent: CFG.maxConcurrent,
      });
    }
    // 网页管线账号池 & 凭据健康摘要（缓存 60s，不含任何密钥/Cookie，用于顶部温和提醒）
    if (p === '/api/web-status') {
      return needAuth(async () => json(res, 200, await getWebStatusCached()))();
    }
    // 模型 + 思考档位（给前端下拉框用）
    if (p === '/api/models') {
      return needAuth(async () => {
        const pipeline = String(url.searchParams.get('pipeline') || 'web');
        // 【2026-11-24】Codex 原生协同模式：返回真实 Codex 对话模型 + [直出 | 低 | 中 | 高 | 极高 | 最高]
        //   · 选「直出」→ 直打 /v1/images/* (codex-gpt-image-2.6-flare)，最快、零改写
        //   · 选「低~最高」→ 走 /v1/responses + 所选 Codex 对话模型 + 推理档 + 协同指令（详细提示忠实透传，简短提示智能补全）
        if (pipeline === 'codex') {
          const list = await listModels();
          const effortsByModel = {};
          for (const m of list) effortsByModel[m] = ['direct', ...effortsFor(m)];
          const defModel = list[0] || CFG.relayModel;
          return json(res, 200, {
            pipeline,
            models: list,
            labels: {},
            effortsByModel,
            presetMap: {},
            efforts: effortsByModel[defModel] || ['direct', 'low', 'medium', 'high', 'xhigh', 'max'],
            default: { model: defModel, effort: 'medium' },
            directImageModel: 'codex-gpt-image-2.6-flare',
            mode: '',
          });
        }
        try {
          const mode = String(url.searchParams.get('mode') || 'chat');
          const r = await fetch(CFG.shimBase + '/web/models?mode=' + encodeURIComponent(mode), { signal: AbortSignal.timeout(8000) });
          const j = await r.json();
          const vs = j.versions || [];
          if (vs.length) {
            const models = vs.map((v) => v.name);
            const effortsByModel = {};
            const presetMap = {};
            for (const v of vs) {
              effortsByModel[v.name] = v.presets.map((p2) => p2.title);
              presetMap[v.name] = {};
              for (const p2 of v.presets) presetMap[v.name][p2.title] = { slug: p2.slug, effort: p2.effort };
            }
            const defV = vs.find((v) => v.id === j.defaultVersion) || vs[0];
            const defEfforts = effortsByModel[defV.name] || [];
            const defEffort = defEfforts.includes('中') ? '中' : (defEfforts[0] || '');
            return json(res, 200, {
              pipeline,
              models,
              effortsByModel,
              presetMap,
              efforts: defEfforts,
              default: { model: defV.name, effort: defEffort },
              mode: j.mode || 'chat',
            });
          }
        } catch (e) {
          log('  拉网页模型列表失败，回退兜底列表：', e.message);
        }
        json(res, 200, {
          pipeline: 'web',
          models: ['GPT-6.2', 'GPT-6'],
          effortsByModel: { 'GPT-6.2': ['即时', '中', '高'], 'GPT-6': ['即时', '中', '高'] },
          presetMap: {
            'GPT-6.2': { 即时: { slug: 'gpt-6-2-instant', effort: '' }, 中: { slug: 'gpt-6-2-thinking', effort: 'standard' }, 高: { slug: 'gpt-6-2-thinking', effort: 'extended' } },
            'GPT-6': { 即时: { slug: 'gpt-6-instant', effort: '' }, 中: { slug: 'gpt-6-thinking', effort: 'standard' }, 高: { slug: 'gpt-6-thinking', effort: 'extended' } },
          },
          efforts: ['即时', '中', '高'],
          default: { model: 'GPT-6.2', effort: '中' },
          mode: 'chat',
        });
      })();
    }

    // ---- 对话 ----
    if (p === '/api/conversations' && req.method === 'GET') {
      return needAuth(async () => json(res, 200, await listConversations(session.user)))();
    }
    if (p === '/api/conversations' && req.method === 'POST') {
      return needAuth(async () => {
        const conv = newConversation(session.user);
        await writeConversation(session.user, conv);
        json(res, 200, conv);
      })();
    }
    const mConv = /^\/api\/conversations\/([A-Za-z0-9_-]+)$/.exec(p);
    if (mConv) {
      const id = mConv[1];
      return needAuth(async () => {
        const conv = await readConversation(session.user, id);
        if (!conv) return json(res, 404, { error: 'not found' });
        if (req.method === 'GET') {
          const job = jobs.get(`${session.user}/${conv.id}`);
          return json(res, 200, {
            ...conv,
            running: !!job,
            ...(job ? { runningSince: job.startedAt, runningPrompt: job.prompt, runningStage: job.stage } : {}),
          });
        }
        if (req.method === 'PATCH') {
          const b = await readBody(req);
          if (b.title) conv.title = String(b.title).slice(0, 60);
          await writeConversation(session.user, conv);
          return json(res, 200, conv);
        }
        if (req.method === 'DELETE') {
          await fsp.rm(convFile(session.user, id), { force: true });
          await fsp.rm(imgDir(session.user, id), { recursive: true, force: true });
          return json(res, 200, { ok: true });
        }
        json(res, 405, { error: 'method not allowed' });
      })();
    }

    // ---- 停止当前对话的生成（显式中止；断开连接不再等于停止）----
    const mStop = /^\/api\/conversations\/([A-Za-z0-9_-]+)\/stop$/.exec(p);
    if (mStop && req.method === 'POST') {
      return needAuth(async () => {
        const key = session.user + '/' + mStop[1];
        const job = jobs.get(key);
        if (!job) return json(res, 200, { ok: true, running: false });
        try { job.ac.abort('user_stop'); } catch { /* 已经结束 */ }
        log('用户点了停止，已中止这次生成', mStop[1]);
        return json(res, 200, { ok: true, running: false });
      })();
    }

    // ---- 生成（SSE）----
    const mGen = /^\/api\/conversations\/([A-Za-z0-9_-]+)\/generate$/.exec(p);
    if (mGen && req.method === 'POST') {
      return needAuth(async () => {
        const id = mGen[1];
        const conv = await readConversation(session.user, id);
        if (!conv) return json(res, 404, { error: 'not found' });
        const b = await readBody(req, 48 * 1024 * 1024);   // 参考图走 base64，需要更大的上限
        const prompt = String(b.prompt || '').trim();

        // ---- 参考图（data URL 数组）----
        const refsIn = Array.isArray(b.refs) ? b.refs.slice(0, CFG.maxRefs) : [];
        const refs = [];
        for (const r of refsIn) {
          const p = parseRefDataUrl(r);
          if (!p) return json(res, 400, { error: '参考图格式不支持（只收 PNG / JPEG / WebP 的 data URL）' });
          if (p.bytes.length > CFG.maxRefBytes) {
            return json(res, 400, { error: `单张参考图上限 ${(CFG.maxRefBytes / 1024 / 1024).toFixed(0)}MB，这张 ${(p.bytes.length / 1024 / 1024).toFixed(1)}MB` });
          }
          refs.push(p);
        }
        const effPrompt = prompt || (refs.length ? '参考这些参考图生成一张图' : '');
        if (!effPrompt) return json(res, 400, { error: '提示词不能为空（也可以只传参考图）' });
        if (effPrompt.length > CFG.maxPromptChars) return json(res, 400, { error: `提示词太长（上限 ${CFG.maxPromptChars} 字）` });

        // ⚠️ 准入检查必须放在任何 await 之前
        const key = session.user + '/' + id;
        if (inFlight.has(key)) return json(res, 429, { error: '这个对话正在生成中，等它画完' });
        if (inFlight.size >= CFG.maxConcurrent) {
          return json(res, 429, { error: `现在有 ${inFlight.size} 张在画（上限 ${CFG.maxConcurrent}），稍等一会儿` });
        }
        const last = lastStart.get(session.user) || 0;
        if (Date.now() - last < CFG.minGapMs) {
          return json(res, 429, { error: `发得太快了，${Math.ceil((CFG.minGapMs - (Date.now() - last)) / 1000)} 秒后再试` });
        }

        const pipeline = b.pipeline === 'codex' || /^codex-/i.test(String(b.imageModel || '')) ? 'codex' : 'web';
        const rawImageModel = String(b.imageModel || '');
        const imageModel = CFG.imageModelChoices.includes(rawImageModel) ? rawImageModel : '';

        // Codex 原生（走 Responses 或直出）需要校验真实 Codex 对话模型与推理档；网页优先直接跳过多余的 /v1/models 往返
        let model = CFG.relayModel;
        let effort = '';
        if (pipeline === 'codex' || CFG.generatePath === 'responses') {
          const models = await listModels();
          model = models.includes(String(b.model || '')) ? String(b.model) : (models[0] || CFG.relayModel);
          const reqEff = String(b.effort || '').trim();
          if (reqEff === 'direct') {
            effort = 'direct';
          } else {
            const allowed = effortsFor(model);
            effort = allowed.includes(reqEff) ? reqEff : (allowed.includes('medium') ? 'medium' : (allowed[0] || ''));
          }
        }

        lastStart.set(session.user, Date.now());
        inFlight.add(key);
        const jobAc = new AbortController();
        jobs.set(key, { ac: jobAc, startedAt: Date.now(), prompt, stage: 'submitting', convId: id, user: session.user });
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write(': ok\n\n');
        try {
          await streamGenerate({
            conv, prompt: effPrompt, refs, model, effort, res, user: session.user,
            outerAc: jobAc,
            pipeline,
            imageModel,
            modelLabel: String(b.modelLabel || b.model || '').slice(0, 64),
            effortLabel: String(b.effortLabel || b.effort || '').slice(0, 24),
            // 网页管线的三个上游参数（白名单校验 + 防 "undefined"/"auto"/"none" 触发 422）
            webMode: ['chat', 'work'].includes(String(b.web_mode || '')) ? String(b.web_mode) : '',
            webModel: /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(String(b.web_model || '')) ? String(b.web_model) : '',
            webEffort: (() => {
              const v = String(b.web_effort ?? '').trim();
              if (!/^[a-z]{0,24}$/i.test(v)) return '';
              if (/^(undefined|null|auto|none)$/i.test(v)) return '';
              return v;
            })(),
          });
        } finally {
          inFlight.delete(key);
          jobs.delete(key);          // 【2026-11-06】任务收尾：清掉"正在跑"标记
          try { res.end(); } catch { /* 客户端早走了 */ }
        }
      })();
    }

    // ---- 图片 ----
    const mImg = /^\/api\/images\/([A-Za-z0-9_-]+)\/([A-Za-z0-9._-]+)$/.exec(p);
    if (mImg) {
      return needAuth(async () => {
        const file = path.join(imgDir(session.user, mImg[1]), safeName(mImg[2]));
        if (!file.startsWith(imgDir(session.user, mImg[1]))) return json(res, 403, { error: 'forbidden' });

        // 原图（?raw=1）永远发原始 PNG —— 下载按钮用这个
        const urlObj = new URL(req.url, 'http://x');
        const wantRaw = urlObj.searchParams.get('raw') === '1';
        const acceptsWebp = /\bimage\/webp\b/i.test(req.headers.accept || '');

        try {
          if (!wantRaw && CFG.webpEnabled && sharp && acceptsWebp && file.toLowerCase().endsWith('.png')) {
            // 优先用已生成的 WebP；老图第一次访问时现场生成并缓存
            const webpFile = file + '.webp';
            let buf = null;
            try {
              buf = await fsp.readFile(webpFile);
            } catch {
              try {
                await makeWebp(file);
                buf = await fsp.readFile(webpFile);
              } catch { buf = null; }
            }
            if (buf && buf.length) {
              res.writeHead(200, {
                'Content-Type': 'image/webp',
                'Content-Length': buf.length,
                'Cache-Control': 'private, max-age=86400, immutable',
                'Vary': 'Accept',
              });
              return res.end(buf);
            }
          }

          const buf = await fsp.readFile(file);
          const mime = MIME[path.extname(file).toLowerCase()] || 'image/png';
          res.writeHead(200, {
            'Content-Type': mime,
            'Content-Length': buf.length,
            'Cache-Control': 'private, max-age=86400, immutable',
            'Accept-Ranges': 'bytes',
            'Vary': 'Accept',
          });
          res.end(buf);
        } catch { json(res, 404, { error: 'not found' }); }
      })();
    }

    // ---- 静态 ----
    if (req.method === 'GET') return serveStatic(res, p === '/' ? 'index.html' : p.replace(/^\//, ''));
    json(res, 404, { error: 'not found' });
  } catch (e) {
    log('未捕获异常', e);
    if (!res.headersSent) json(res, 500, { error: e.message });
    else try { res.end(); } catch {}
  }
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let data = '';
    // 只结算一次：客户端中断时可能同时触发 error / aborted / close
    const settle = (fn, arg) => {
      if (settled) return;
      settled = true;
      fn(arg);
    };
    req.on('data', (c) => {
      data += c;
      if (data.length > limit) { settle(reject, new Error('body too large')); req.destroy(); }
    });
    req.on('end', () => {
      try { settle(resolve, data ? JSON.parse(data) : {}); }
      catch { settle(reject, new Error('bad json')); }
    });
    req.on('error', (e) => settle(reject, e));
    // ⚠️ 点"重试"/关页面会让上传中的请求被中断。没有这两个兜底，
    //    Promise 永远不结算（或错误逃逸成 unhandled rejection）→ 整个站点进程被杀。
    req.on('aborted', () => settle(reject, new Error('client aborted')));
    req.on('close', () => settle(reject, new Error('client closed')));
  });
}

// 兜底网：任何未处理的 Promise 拒绝 / 异常都只记日志，绝不让一个客户端中断带走整个站点
process.on('unhandledRejection', (reason) => {
  log('⚠️ 未处理的 Promise 拒绝（已忽略，站点继续运行）:', (reason && reason.message) || reason);
});
process.on('uncaughtException', (err) => {
  log('⚠️ 未捕获异常（已忽略，站点继续运行）:', (err && err.message) || err);
});

// ---------------------------------------------------------------- 定期清理
/**
 * 【2026-10-16 新增】把超过保留期的图片与对话记录删掉，防止磁盘被占满。
 *   · 保留期 IMAGE_TTL_DAYS（默认 90 天 = 3 个月），设 0 关闭
 *   · 启动 60 秒后跑一次，之后每 CLEANUP_INTERVAL_HOURS 小时一次
 *   · 只按**文件修改时间**判断，绝不删新的东西；每次清理都打日志
 */
async function cleanupOldFiles() {
  const ttlMs = CFG.imageTtlDays * 86400000;
  if (!(ttlMs > 0)) return null;
  const now = Date.now();
  let files = 0, bytes = 0, convs = 0;
  const usersRoot = path.join(CFG.dataDir, 'users');
  let users = [];
  try { users = await fsp.readdir(usersRoot); } catch { return null; }

  for (const u of users) {
    // 1) 图片
    const imgRoot = path.join(usersRoot, u, 'images');
    let convDirs = [];
    try { convDirs = await fsp.readdir(imgRoot); } catch { /* 该用户没有图 */ }
    for (const c of convDirs) {
      const dir = path.join(imgRoot, c);
      let entries = [];
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (!e.isFile()) continue;
        const p = path.join(dir, e.name);
        try {
          const st = await fsp.stat(p);
          if (now - st.mtimeMs > ttlMs) { await fsp.rm(p, { force: true }); files += 1; bytes += st.size; }
        } catch { /* 并发删除/权限问题：跳过 */ }
      }
      // 目录空了顺手删掉，别留一堆空壳
      try { const left = await fsp.readdir(dir); if (!left.length) await fsp.rm(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
    }
    // 2) 对话记录（和图片同一条保留期，否则历史里全是失效缩略图）
    const convRoot = path.join(usersRoot, u, 'conversations');
    let convFiles = [];
    try { convFiles = await fsp.readdir(convRoot); } catch { continue; }
    for (const f of convFiles) {
      if (!f.endsWith('.json')) continue;
      const p = path.join(convRoot, f);
      try {
        const st = await fsp.stat(p);
        if (now - st.mtimeMs > ttlMs) { await fsp.rm(p, { force: true }); convs += 1; }
      } catch { /* 忽略 */ }
    }
  }
  if (files || convs) {
    log(`🧹 定期清理：删除 ${files} 张图片（${(bytes / 1024 / 1024).toFixed(1)}MB）、${convs} 条过期对话（保留 ${CFG.imageTtlDays} 天）`);
  } else {
    log(`🧹 定期清理：没有超过 ${CFG.imageTtlDays} 天的内容，无需删除`);
  }
  return { files, bytes, convs };
}

async function listModelsForBanner() {
  try { return await listModels(); } catch { return []; }
}
void listModelsForBanner;

server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

server.listen(CFG.port, '0.0.0.0', () => {
  log(`MSSK 生图站已启动  http://127.0.0.1:${CFG.port}`);
  log(CFG.generatePath === 'native'
    ? `生图路径 原生 /v1/images/*（图像模型 ${CFG.imageModel}）—— 无对话模型，不会被"对话式拒绝"`
    : `生图路径 老路 ${RESPONSES_URL}（对话模型 ${CFG.relayModel} + image_generation 工具）`);
  log(`数据目录 ${CFG.dataDir}`);
  log(`限额：并发 ${CFG.maxConcurrent} 张 / 间隔 ${CFG.minGapMs}ms / ${CFG.generatePath === 'native' ? `单次上限 ${CFG.nativeWallMs}ms` : `单次超时 ${CFG.requestTimeoutMs}ms`} / 参考图最多 ${CFG.maxRefs} 张`);
  log(`空手而归时自动重试 ${CFG.retryAttempts} 次（间隔 ${CFG.retryDelayMs}ms；内容安全拒绝不重试）`);
  log(CFG.imageTtlDays > 0
    ? `定期清理 ${CFG.imageTtlDays} 天前的图片与对话（每 ${CFG.cleanupIntervalHours} 小时一次）`
    : '定期清理 已关闭（IMAGE_TTL_DAYS=0）');
  // 启动 60 秒后跑第一次清理，之后定时重复
  if (CFG.imageTtlDays > 0) {
    setTimeout(() => { cleanupOldFiles().catch(() => {}); }, 60000);
    setInterval(() => { cleanupOldFiles().catch(() => {}); }, Math.max(1, CFG.cleanupIntervalHours) * 3600000);
  }
  log(`登录方式 ${
    CFG.authMode === 'token'
      ? '只用中转站令牌（每次登录实时去 new-api 校验）'
      : CFG.password
        ? '共享口令（owner）'
        : '多用户：' + CFG.users.map((u) => u.name).join(', ')
  }`);
});
