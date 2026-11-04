/**
 * webpipe.mjs —— 网页管线（picture_v2）的最小实现
 *
 * 协议来源：https://github.com/basketikun/chatgpt2api
 *   services/openai_backend_api.py  →  _image_model_settings / _prepare_image_conversation /
 *                                      _start_image_generation / 文件上传 / SSE 解析
 *   utils/pow.py                    →  proof token 算法（与 gpt4free 的 proofofwork.py 同构）
 *
 * 只实现"生图"这一条链路：不碰号池/任务队列/Web UI/PPT 逆向（那些 new-api 或不需要）。
 *
 * 关键事实（2026-10-16 实测）：
 *   1. cookie 只是入场券，`/backend-api/*` 认的是 `Authorization: Bearer <accessToken>`，
 *      accessToken 用 cookie 打 `GET /api/auth/session` 换（会过期，过期就再换一次）。
 *   2. 端点必须是 `/backend-api/f/conversation`（带 /f/），且前面要先
 *      `POST /backend-api/f/conversation/prepare` 拿 `conduit_token`。
 *   3. `model` 用**账号实际支持的 slug**（我们账号是 gpt-5-6）。写死 gpt-5-5 会让
 *      无害提示词也被"内容政策"误拒。
 *   4. Turnstile 没有被强制，PoW 足够；所以**不需要常驻浏览器**。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const BASE = 'https://chatgpt.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) '
  + 'Chrome/143.0.0.0 Safari/537.36';
// 原版 DEFAULT_CLIENT_VERSION / DEFAULT_CLIENT_BUILD_NUMBER
const CLIENT_VERSION = process.env.WEB_CLIENT_VERSION || 'prod-a194cd50d4416d3c0b47c740f206b12ce60f5887';
const CLIENT_BUILD = process.env.WEB_CLIENT_BUILD || '6708908';
/** 'auto'（默认）= 动态从 /backend-api/models 取 default_model_slug；也可写死某个 slug */
const MODEL_OVERRIDE = process.env.WEB_MODEL || 'auto';
const COOKIE_FILE = process.env.WEB_COOKIE_FILE || '/app/web-cookie.txt';
const IDLE_MS = Number(process.env.WEB_IDLE_TIMEOUT_MS || 180000);
const WALL_MS = Number(process.env.WEB_WALL_MS || 900000);
// 【2026-11-03】SSE 里没找到图时，去对话里补捞的最长等待时间。
// 起因：用 thinking 档（如 gpt-6-thinking）时，SSE 4 秒就结束且不带图，
// 但对话其实还在后台继续画（实测 41 秒后才出图）→ 我们误判失败 → 回退原生又画了一张。
const CONV_RECOVER_MS = Number(process.env.WEB_CONV_RECOVER_MS || 150000);
// 【2026-11-04】上游风控冷却。
// 实测文档：连续建对话后 chatgpt.com 会回
//   403 {"detail":"Unusual activity has been detected from your device..."}
// 或者 422 {"detail":"Invalid conversation body"}（同一个风控，换个马甲）。
// 撞上之后如果还每单都去试，一是每单白等十几秒，二是把账号越踩越深。
// 这里记一个冷却窗口，窗口内直接跳过网页管线、立刻走原生。
const COOLDOWN_MS = Number(process.env.WEB_COOLDOWN_MS || 20 * 60000);
let upstreamBlockUntil = 0;
let upstreamBlockReason = '';

const log = (...a) => console.log('[webpipe]', ...a);

// ---------------------------------------------------------------- 凭据
let cookieCache = { at: 0, value: '' };

/**
 * 【2026-10-16】cookie 里带着 `oai-chat-surface-mode=work` / `codex_composer_mode=work`，
 * 会把请求钉在 ChatGPT 的**工作(Work)模式**。实测工作模式生图被拒率明显更高，
 * **聊天(Chat)模式成功率高得多** —— 所以默认统一成 chat，并允许调用方显式指定。
 */
let surfaceMode = 'chat';   // 'chat' | 'work'

export function setSurfaceMode(mode) {
  surfaceMode = mode === 'work' ? 'work' : 'chat';
  cookieCache = { at: 0, value: '' };   // 让 cookie 重新归一化
  return surfaceMode;
}

function normalizeCookie(raw) {
  const drop = new Set(['oai-chat-surface-mode', 'codex_composer_mode']);
  const kept = raw
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((p) => !drop.has(p.split('=')[0]));
  kept.push(`oai-chat-surface-mode=${surfaceMode}`);
  return kept.join('; ');
}

function readCookie() {
  if (Date.now() - cookieCache.at < 30000 && cookieCache.value) return cookieCache.value;
  const p = path.resolve(COOKIE_FILE);
  const raw = fs.readFileSync(p, 'utf8').trim();
  cookieCache = { at: Date.now(), value: normalizeCookie(raw) };
  return cookieCache.value;
}

let tokenCache = { at: 0, value: '', expires: 0 };
function deviceId(cookie) {
  return /oai-did=([0-9a-f-]+)/.exec(cookie)?.[1] || crypto.randomUUID();
}

function headers(cookie, token, extra = {}, targetPath = '') {
  const h = {
    cookie,
    'user-agent': UA,
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
    origin: BASE,
    referer: `${BASE}/`,
    'oai-device-id': deviceId(cookie),
    'oai-session-id': crypto.randomUUID(),
    'oai-language': 'zh-CN',
    'oai-client-version': CLIENT_VERSION,
    'oai-client-build-number': CLIENT_BUILD,
    'sec-ch-ua': '"Microsoft Edge";v="143", "Chromium";v="143", "Not A(Brand";v="24"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-site': 'same-origin',
    'sec-fetch-mode': 'cors',
    'sec-fetch-dest': 'empty',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
  if (targetPath) {
    h['x-openai-target-path'] = targetPath;
    h['x-openai-target-route'] = targetPath;
  }
  return { ...h, ...extra };
}

// 【2026-11-04】读 JWT 自己的 exp。不能拿 /api/auth/session 的 j.expires 当缓存寿命 ——
// 那是**会话**有效期（本例给到 2027-02），而 accessToken 这个 JWT 早在 11-01 就过期了，
// 结果缓存一直认为自己有效，每次请求都拿一个死 token 去撞 401。
function jwtExpMs(tok) {
  try {
    const p = JSON.parse(Buffer.from(String(tok).split('.')[1], 'base64url').toString('utf8'));
    return p?.exp ? p.exp * 1000 : 0;
  } catch { return 0; }
}

async function getAccessToken(force = false) {
  if (!force && tokenCache.value && Date.now() < tokenCache.expires - 60000) return tokenCache.value;
  const cookie = readCookie();
  const r = await fetch(`${BASE}/api/auth/session`, { headers: headers(cookie, '') });
  const text = await r.text();
  if (!r.ok) throw new Error(`auth/session HTTP ${r.status}: ${text.slice(0, 160)}`);
  let tok = '';
  let exp = Date.now() + 30 * 60000;
  try {
    const j = JSON.parse(text);
    tok = j.accessToken || '';
    if (j.expires) exp = new Date(j.expires).getTime();
  } catch {
    tok = /"accessToken":"(.+?)"/.exec(text)?.[1] || '';
  }
  if (!tok) throw new Error('cookie 无效或未登录（/api/auth/session 没返回 accessToken）');

  const jwtExp = jwtExpMs(tok);
  if (jwtExp) exp = Math.min(exp, jwtExp);
  if (jwtExp && jwtExp < Date.now()) {
    log(`⚠️⚠️ accessToken 已于 ${new Date(jwtExp).toISOString()} 过期（cookie 要重新导出）`
      + `，网页管线现在必然 401，全部会回退原生端点`);
  }
  tokenCache = { at: Date.now(), value: tok, expires: exp };
  return tok;
}

// ---------------------------------------------------------------- PoW
const POW_SCRIPT = 'https://tcr9i.chat.openai.com/v2/35536E1E-65B4-4D96-9D97-6ADB7EFF8147/api.js';

function solvePow(seed, difficulty) {
  const pick = (a) => a[Math.floor(Math.random() * a.length)];
  const tok = [
    pick([3008, 4010, 6000]) * pick([1, 2, 4]),
    new Date().toUTCString(),
    null,
    0,
    UA,
    POW_SCRIPT,
    'dpl=1440a687921de39ff5ee56b92807faaadce73f13',
    'en',
    'en-US',
    null,
    'plugins−[object PluginArray]',
    pick(['_reactListeningcfilawjnerp', '_reactListening9ne2dfo1i47', '_reactListening410nzwhan2a']),
    pick(['alert', 'ontransitionend', 'onprogress']),
  ];
  const n = String(difficulty || '').length;
  for (let i = 0; i < 200000; i++) {
    tok[3] = i;
    const b64 = Buffer.from(JSON.stringify(tok)).toString('base64');
    const hex = crypto.createHash('sha3-512').update(seed + b64).digest('hex');
    if (hex.slice(0, n) <= difficulty) return 'gAAAAAB' + b64;
  }
  throw new Error('PoW 未在 200000 次内解出');
}

async function chatRequirements(token) {
  const cookie = readCookie();
  const p = '/backend-api/sentinel/chat-requirements';
  const r = await fetch(BASE + p, {
    method: 'POST',
    headers: headers(cookie, token, { 'content-type': 'application/json', accept: '*/*' }, p),
    body: '{}',
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`chat-requirements HTTP ${r.status}: ${text.slice(0, 160)}`);
  const j = JSON.parse(text);
  const hdrs = { 'OpenAI-Sentinel-Chat-Requirements-Token': j.token || '' };
  if (j.proofofwork?.required) {
    hdrs['OpenAI-Sentinel-Proof-Token'] = solvePow(j.proofofwork.seed, j.proofofwork.difficulty);
  }
  return { hdrs, persona: j.persona, turnstile: !!j.turnstile?.required };
}

// ---------------------------------------------------------------- 模型（动态）
// 【为什么不能写死】不同账号/不同时间可选的 slug 不一样（我们这台现在有 gpt-6 / gpt-6.1-sol-wm /
// gpt-5-6 / gpt-6-thinking …）。用错的 slug 会让无害提示词被"内容政策"误拒（实测 gpt-5-5 就这样）。
// 正确做法：跟着 `/backend-api/models` 的 `default_model_slug` 走，1 小时缓存。
let modelCache = { at: 0, value: '', count: 0 };

async function resolveModel(token, force = false) {
  if (MODEL_OVERRIDE && MODEL_OVERRIDE !== 'auto') return MODEL_OVERRIDE;
  if (!force && modelCache.value && Date.now() - modelCache.at < 3600_000) return modelCache.value;
  const cookie = readCookie();
  const p = '/backend-api/models';
  const r = await fetch(BASE + p, { headers: headers(cookie, token, { accept: '*/*' }, p) });
  const text = await r.text();
  if (!r.ok) throw new Error(`models HTTP ${r.status}: ${text.slice(0, 160)}`);
  const j = JSON.parse(text);
  const slugs = (j.models || []).map((m) => m.slug).filter(Boolean);
  const def = j.default_model_slug || '';
  const pick = def && slugs.includes(def) ? def : slugs[0];
  if (!pick) throw new Error('模型表为空，无法选择');
  modelCache = { at: Date.now(), value: pick, count: slugs.length };
  log(`动态选模型 ${pick}（账号默认=${def || '-'}，可选 ${slugs.length} 个）`);
  return pick;
}

export function getSurfaceMode() {
  return surfaceMode;
}

/**
 * 网页模式可选的模型 —— 按 ChatGPT UI 的真实结构返回（随 surface 变）：
 *   versions[].display_text            = 模型名（"GPT-6" / "GPT-5.6 Sol"）
 *   versions[].intelligence_presets[]  = 推理档（Instant/Medium/High → slug + thinking_effort）
 * mode = 'chat' | 'work'：两种 surface 的模型表不一样，所以按 mode 各拉一次。
 */
export async function listWebModels(mode = '') {
  const want = mode === 'work' ? 'work' : (mode === 'chat' ? 'chat' : surfaceMode);
  const prev = surfaceMode;
  surfaceMode = want;
  cookieCache = { at: 0, value: '' };
  try {
    const token = await getAccessToken();
    const cookie = readCookie();
    const p = '/backend-api/models';
    const r = await fetch(BASE + p, { headers: headers(cookie, token, { accept: '*/*' }, p) });
    const text = await r.text();
    if (!r.ok) throw new Error(`models HTTP ${r.status}: ${text.slice(0, 120)}`);
    const j = JSON.parse(text);

    // ── 工作(Work)模式 ────────────────────────────────────────────────
    // 模型 = slug 带 `-wm` 的那批（GPT-6 Astra / GPT-6.1 Sol / GPT-6 Luna / GPT-6 Sol /
    // GPT-5.6 Sol|Terra|Luna）。推理档**按每个模型自带的 `thinking_efforts` 生成**，不写死：
    //   API 里 reasoning 型模型只声明 standard / extended 两档；
    //   另外实测 `max` 服务端接受（请求能走到出图阶段），所以额外提供「极高」；
    //   「即时」= 不传 thinking_effort。
    if (want === 'work') {
      // 工作模式的推理档 = 网页 UI 的 5 档滑杆：轻度 / 中 / 高 / 极高 / max（**没有「即时」**）。
      // 顺序映射到实测服务端接受的 5 个取值（minimal/low/standard/extended/max 都跑出过图）。
      const WORK_PRESETS = [
        { title: '轻度', effort: 'minimal' },
        { title: '中', effort: 'low' },
        { title: '高', effort: 'standard' },
        { title: '极高', effort: 'extended' },
        { title: 'max', effort: 'max' },
      ];
      const wm = (j.models || []).filter((m) => m && String(m.slug || '').endsWith('-wm'));
      const versions = wm.map((m) => ({
        id: m.slug,
        name: String(m.title || m.slug),
        short: String(m.title || m.slug),
        presets: WORK_PRESETS.map((p2) => ({ ...p2, slug: m.slug, lane: p2.effort === 'minimal' ? 'instant' : 'thinking' })),
      }));
      const list = versions.length ? versions : [{ id: 'work', name: 'GPT-6 Astra', short: 'GPT-6 Astra',
        presets: [{ title: '即时', slug: 'gpt-6-astra-wm', effort: '', lane: 'instant' }] }];
      return { default: list[0].id, defaultVersion: list[0].id, versions: list, mode: 'work' };
    }

    const versions = (j.versions || []).filter((v) => v && v.enabled !== false).map((v) => ({
      id: String(v.id || v.display_text || ''),
      name: String(v.display_text_for_intelligence || v.display_text || v.id || ''),
      short: String(v.short_display_text_for_intelligence || v.display_text || ''),
      presets: (v.intelligence_presets || [])
        .filter((p2) => p2 && p2.preset_type !== 'unavailable' && p2.model_slug)
        .map((p2) => ({
          title: String(p2.title || p2.selected_display_title || ''),
          slug: String(p2.model_slug || ''),
          effort: String(p2.thinking_effort || ''),
          lane: String(p2.lane || ''),
        })),
    })).filter((v) => v.presets.length);

    const fallback = [{ id: 'latest', name: 'GPT-6', short: 'GPT-6',
      presets: [{ title: 'Instant', slug: 'gpt-6-instant', effort: '', lane: 'instant' }] }];
    const list = versions.length ? versions : fallback;
    return {
      default: j.default_model_slug || list[0].presets[0].slug,
      defaultVersion: list[0].id,
      versions: list,
      mode: want,
    };
  } finally {
    surfaceMode = prev;
    cookieCache = { at: 0, value: '' };
  }
}

// ---------------------------------------------------------------- 图片尺寸
function imageSize(buf) {
  // PNG
  if (buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50) {
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), mime: 'image/png' };
  }
  // JPEG：扫 SOF0/2
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i < buf.length - 9) {
      if (buf[i] !== 0xff) { i++; continue; }
      const m = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5), mime: 'image/jpeg' };
      }
      i += 2 + len;
    }
    return { w: 1024, h: 1024, mime: 'image/jpeg' };
  }
  // WebP (VP8X)
  if (buf.length > 30 && buf.subarray(0, 4).toString('latin1') === 'RIFF') {
    const w = 1 + (buf.readUIntLE(24, 3));
    const h = 1 + (buf.readUIntLE(27, 3));
    return { w, h, mime: 'image/webp' };
  }
  return { w: 1024, h: 1024, mime: 'image/png' };
}

// ---------------------------------------------------------------- 上传
async function uploadImage(token, dataUrl, index = 1) {
  const m = /^data:([^;]+);base64,(.+)$/s.exec(dataUrl || '');
  if (!m) throw new Error('参考图不是 data URL');
  const buf = Buffer.from(m[2], 'base64');
  const { w, h, mime } = imageSize(buf);
  const name = `ref${index}.${mime.split('/')[1].replace('jpeg', 'jpg')}`;
  const cookie = readCookie();

  const p1 = '/backend-api/files';
  const r1 = await fetch(BASE + p1, {
    method: 'POST',
    headers: headers(cookie, token, { 'content-type': 'application/json', accept: '*/*' }, p1),
    body: JSON.stringify({ file_name: name, file_size: buf.length, use_case: 'multimodal' }),
  });
  const t1 = await r1.text();
  if (!r1.ok) throw new Error(`files init HTTP ${r1.status}: ${t1.slice(0, 160)}`);
  const { file_id: fileId, upload_url: uploadUrl } = JSON.parse(t1);
  if (!fileId || !uploadUrl) throw new Error('files init 没返回 file_id/upload_url');

  const r2 = await fetch(uploadUrl, {
    method: 'PUT',
    headers: { 'x-ms-blob-type': 'BlockBlob', 'content-type': mime, 'content-length': String(buf.length) },
    body: buf,
  });
  if (!r2.ok) throw new Error(`blob PUT HTTP ${r2.status}`);

  const p3 = `/backend-api/files/${fileId}/uploaded`;
  const r3 = await fetch(BASE + p3, {
    method: 'POST',
    headers: headers(cookie, token, { 'content-type': 'application/json', accept: '*/*' }, p3),
    body: '{}',
  });
  if (!r3.ok) throw new Error(`files confirm HTTP ${r3.status}`);

  return { file_id: fileId, width: w, height: h, size: buf.length, mime, name };
}

// ---------------------------------------------------------------- 生成
async function prepare(token, sentinel, prompt, parts, model) {
  const cookie = readCookie();
  const p = '/backend-api/f/conversation/prepare';
  const body = {
    action: 'next',
    fork_from_shared_post: false,
    parent_message_id: crypto.randomUUID(),
    model,
    client_prepare_state: 'success',
    timezone_offset_min: -480,
    timezone: 'Asia/Shanghai',
    conversation_mode: { kind: 'primary_assistant' },
    system_hints: ['picture_v2'],
    partial_query: {
      id: crypto.randomUUID(),
      author: { role: 'user' },
      content: { content_type: parts.length > 1 ? 'multimodal_text' : 'text', parts },
    },
    supports_buffering: true,
    supported_encodings: ['v1'],
    client_contextual_info: { app_name: 'chatgpt.com' },
  };
  const r = await fetch(BASE + p, {
    method: 'POST',
    headers: headers(cookie, token, { ...sentinel, 'content-type': 'application/json', accept: '*/*' }, p),
    body: JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`prepare HTTP ${r.status}: ${text.slice(0, 200)}`);
  const conduit = JSON.parse(text).conduit_token || '';
  if (!conduit) throw new Error('prepare 没返回 conduit_token');
  return conduit;
}

async function downloadAsset(token, assetId) {
  const cookie = readCookie();
  const p = `/backend-api/files/${assetId}/download`;
  const r = await fetch(BASE + p, { headers: headers(cookie, token, { accept: '*/*' }, p) });
  const text = await r.text();
  if (!r.ok) throw new Error(`asset download HTTP ${r.status}: ${text.slice(0, 160)}`);
  let url = '';
  try { url = JSON.parse(text).download_url || ''; } catch { url = ''; }
  if (!url) throw new Error('没有 download_url');
  // ⚠️ estuary 不是外部 CDN，它就是 chatgpt.com 的后端接口（/backend-api/estuary/content?id=...），
  //    所以**必须带 Bearer token**。只带 cookie 会 403 {"detail":"File stream access denied."}
  //    （2026-11-03 实测：cookie+UA → 403；加 Bearer → 200，3187KB）
  const r2 = await fetch(url, {
    headers: {
      ...headers(cookie, token, { accept: 'image/avif,image/webp,image/png,image/*,*/*;q=0.8' }, new URL(url).pathname),
      referer: `${BASE}/`,
    },
  });
  if (!r2.ok) {
    let body = '';
    try { body = (await r2.text()).slice(0, 160).replace(/\s+/g, ' '); } catch {}
    throw new Error(`estuary HTTP ${r2.status} host=${new URL(url).host} ${body}`);
  }
  const buf = Buffer.from(await r2.arrayBuffer());
  return { b64: buf.toString('base64'), bytes: buf.length };
}

/**
 * 走网页管线生成一张图。
 * @returns {{b64:string, elapsed:number, model:string, reqId:string}}
 */
export async function generateViaWeb({
  prompt,
  refDataUrls = [],
  model: modelOverride = '',
  effort = '',
  // 【2026-10-27】对话续接：带上这两个值就落进同一个 ChatGPT 对话，
  // 不传就是新建（和以前完全一样，向后兼容）。
  conversationId = '',
  parentMessageId = '',
}) {
  const t0 = Date.now();
  // 冷却窗口内直接跳过：省掉每单十几秒的无谓等待，也不继续踩上游风控
  if (Date.now() < upstreamBlockUntil) {
    const left = Math.ceil((upstreamBlockUntil - Date.now()) / 60000);
    throw Object.assign(
      new Error(`网页管线冷却中（${upstreamBlockReason}，还剩约 ${left} 分钟）`),
      { web: true, cooldown: true, definitive: true, upstream: true },
    );
  }
  let token = await getAccessToken();
  const model = modelOverride || await resolveModel(token);

  // 参考图先上传
  const refs = [];
  for (let i = 0; i < refDataUrls.length; i++) {
    refs.push(await uploadImage(token, refDataUrls[i], i + 1));
  }
  log(`上传 ${refs.length} 张参考图完毕`);

  // 【2026-11-04】参考图的 file_id 会作为 asset_pointer 出现在 SSE / 对话里，
  // 而且**排在我们生成的那张图前面**。以前直接用 ids[0] → 把用户上传的参考图当成果返回
  // （实测：610x1138、68KB，正是用户那张 0.07MB 的参考图）。
  // 这里记下来，后面从候选里排除。
  const refFileIds = new Set(refs.map((r) => r.file_id).filter(Boolean));

  // 续接对话时，对话里本来就有的图（上一轮的成果）也不能当成这一轮的
  let preexisting = new Set();
  if (conversationId) {
    try { preexisting = new Set(await assetsInConversation(conversationId, token)); } catch { /* 拉不到就算了 */ }
  }
  /** 从候选里挑出"这次真正生成的"那张：排除参考图、排除上一轮已有的，取最新 */
  const pickResult = (list) => {
    const noRefs = list.filter((id) => !refFileIds.has(id));
    const fresh = noRefs.filter((id) => !preexisting.has(id));
    const pool = fresh.length ? fresh : noRefs;
    return pool.length ? pool[pool.length - 1] : '';
  };

  const sentinel = await chatRequirements(token);
  log(`sentinel persona=${sentinel.persona} turnstile=${sentinel.turnstile}（未强制就无需浏览器）`);

  const parts = refs.map((r) => ({
    content_type: 'image_asset_pointer',
    asset_pointer: `file-service://${r.file_id}`,
    width: r.width,
    height: r.height,
    size_bytes: r.size,
  }));
  parts.push(prompt);

  const conduit = await prepare(token, sentinel.hdrs, prompt, parts, model);

  const cookie = readCookie();
  const p = '/backend-api/f/conversation';
  const metadata = {
    developer_mode_connector_ids: [],
    selected_github_repos: [],
    selected_all_github_repos: false,
    system_hints: ['picture_v2'],
    serialization_metadata: { custom_symbol_offsets: [] },
  };
  if (refs.length) {
    metadata.attachments = refs.map((r) => ({
      id: r.file_id, mimeType: r.mime, name: r.name, size: r.size, width: r.width, height: r.height,
    }));
  }
  const body = {
    action: 'next',
    messages: [{
      id: crypto.randomUUID(),
      author: { role: 'user' },
      create_time: Date.now() / 1000,
      content: { content_type: refs.length ? 'multimodal_text' : 'text', parts },
      metadata,
    }],
    parent_message_id: parentMessageId || crypto.randomUUID(),
    model,
    client_prepare_state: 'sent',
    timezone_offset_min: -480,
    timezone: 'Asia/Shanghai',
    conversation_mode: { kind: 'primary_assistant' },
    enable_message_followups: true,
    system_hints: ['picture_v2'],
    supports_buffering: true,
    supported_encodings: ['v1'],
    client_contextual_info: {
      is_dark_mode: false, time_since_loaded: 1200, page_height: 1072, page_width: 1724,
      pixel_ratio: 1.2, screen_height: 1440, screen_width: 2560, app_name: 'chatgpt.com',
    },
    paragen_cot_summary_display_override: 'allow',
    force_parallel_switch: 'auto',
  };
  // ★ 续接同一个对话（2026-10-27 实测通过）：带上 conversation_id，
  //   后端就会把这条消息挂到 parent_message_id 指的那个节点下，不再新建对话。
  if (conversationId) body.conversation_id = conversationId;
  // 推理强度（thinking_effort）：实测服务端接受 minimal / low / standard / extended / max。
  // 不设白名单 —— 设了会把「轻度(minimal)」这类值静默丢掉，换档看起来没效果。
  if (effort) {
    body.thinking_effort = String(effort);
  }

  const ac = new AbortController();
  let idle = setTimeout(() => ac.abort(new Error('idle')), IDLE_MS);
  const wall = setTimeout(() => ac.abort(new Error('wall')), WALL_MS);
  const keepAlive = () => { clearTimeout(idle); idle = setTimeout(() => ac.abort(new Error('idle')), IDLE_MS); };

  let text = '';
  let bodyModel = model;
  try {
    let r;
    // 【2026-11-04】422 = 上游判定请求体非法。实测原因之一是 model slug 这个账号不认
    // （比如显式传 gpt-6-instant）。这种情况不该直接判死退回原生 ——
    // 先用账号默认模型重试一次，能出图就走网页管线。
    for (let attempt = 0; ; attempt++) {
      body.model = bodyModel;
      r = await fetch(BASE + p, {
        method: 'POST',
        headers: headers(cookie, token, {
          ...sentinel.hdrs,
          'content-type': 'application/json',
          accept: 'text/event-stream',
          'x-conduit-token': conduit,
          'x-oai-turn-trace-id': crypto.randomUUID(),
        }, p),
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      if (r.ok) break;
      const t422 = await r.text();
      // 上游风控：这两种状态码都是同一件事（403 Unusual activity / 422 Invalid conversation body）。
      // 记冷却窗口，别继续踩。
      if ((r.status === 403 || r.status === 422) && /Unusual activity|Invalid conversation body/i.test(t422)) {
        const why = /Unusual activity/i.test(t422) ? '上游风控 Unusual activity' : '上游 422 Invalid conversation body';
        upstreamBlockUntil = Date.now() + COOLDOWN_MS;
        upstreamBlockReason = why;
        log(`  ⛔ ${why} → 网页管线冷却 ${Math.round(COOLDOWN_MS / 60000)} 分钟，期间直接走原生端点`);
      }
      if (r.status === 422 && attempt === 0 && bodyModel !== 'auto') {
        const auto = await resolveModel(token).catch(() => '');
        if (auto && auto !== bodyModel) {
          log(`  conversation 422（${t422.slice(0, 60).replace(/\s+/g, ' ')}…）`
            + ` → model=${bodyModel} 不被接受，改用账号默认 ${auto} 重试`);
          bodyModel = auto;
          continue;
        }
      }
      throw new Error(`conversation HTTP ${r.status}: ${t422.slice(0, 240)}`);
    }
    const dec = new TextDecoder();
    for await (const chunk of r.body) {
      keepAlive();
      text += dec.decode(chunk, { stream: true });
    }
  } finally {
    clearTimeout(idle); clearTimeout(wall);
  }

  // SSE 里找资源指针（新账号给 sediment://，老的是 file-service://）
  const ids = [...new Set([
    ...[...text.matchAll(/"asset_pointer"\s*:\s*"sediment:\/\/([A-Za-z0-9_-]+)"/g)].map((m) => m[1]),
    ...[...text.matchAll(/"asset_pointer"\s*:\s*"file-service:\/\/([A-Za-z0-9_-]+)"/g)].map((m) => m[1]),
  ])];
  const returnedConvId = (/"conversation_id"\s*:\s*"([A-Za-z0-9_-]+)"/.exec(text) || [])[1] || conversationId || '';

  if (ids.length) {
    const chosen = pickResult(ids);
    if (chosen && chosen !== ids[0]) {
      log(`  候选 ${ids.length} 个，排除参考图/上一轮后选中 ${chosen.slice(0, 12)}`);
    }
  }

  // 【2026-11-03】SSE 结束时"只有参考图/没有新图" —— 先别急着判失败。
  // thinking 档的对话会在后台继续画，图最后落在对话里（实测 SSE 4s 结束、41s 才出图）。
  // 这里按 convId 轮询对话把图补捞回来，避免"误判失败 → 回退原生 → 又画一张"。
  if (!pickResult(ids) && returnedConvId) {
    log(`SSE 结束时没有新图，开始从对话补捞（最多 ${Math.round(CONV_RECOVER_MS / 1000)}s）conv=${returnedConvId.slice(0, 8)}`);
    const deadline = Date.now() + CONV_RECOVER_MS;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 4000));
      try {
        ids.push(...(await assetsInConversation(returnedConvId, token)));
      } catch (e) {
        log(`  补捞查询失败：${String(e.message).slice(0, 80)}`);
      }
      if (pickResult(ids)) { log(`  ✅ 补捞到图（等了 ${((Date.now() - t0) / 1000).toFixed(1)}s）`); break; }
    }
  }

  const picked = pickResult(ids);
  if (!picked) {
    // 没有图 → 把模型的话原样抛出（内容政策/其他）
    const said = [...text.matchAll(/"parts":\["((?:[^"\\]|\\.)*)"/g)]
      .map((m) => { try { return JSON.parse(`"${m[1]}"`); } catch { return ''; } })
      .filter((s) => s && s.trim()).join(' ').slice(0, 300);
    throw Object.assign(new Error(said || '网页管线没有返回图片'), {
      upstream: true, refusal: /内容政策|content policy/i.test(said), definitive: true, web: true,
      conversationId: returnedConvId,
    });
  }

  const { b64, bytes } = await downloadAsset(token, picked);
  log(`✅ 网页管线出图 ${bytes ? Math.round(bytes / 1024) + 'KB' : ''} 用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`
    + `${returnedConvId ? ` conv=${returnedConvId.slice(0, 8)}` : ''}`);
  return { b64, elapsed: (Date.now() - t0) / 1000, model, reqId: picked, conversationId: returnedConvId };
}

/**
 * 从一个对话里把所有图片资源指针捞出来（新的在前）。
 * 用途：SSE 没带图时，对话里可能已经有图了。
 */
async function assetsInConversation(conversationId, token) {
  if (!conversationId) return [];
  const tk = token || await getAccessToken();
  const cookie = readCookie();
  const p = `/backend-api/conversation/${conversationId}`;
  const r = await fetch(BASE + p, { headers: headers(cookie, tk, { accept: '*/*' }, p) });
  if (!r.ok) return [];
  const raw = await r.text();
  return [...new Set([
    ...[...raw.matchAll(/"asset_pointer"\s*:\s*"sediment:\/\/([A-Za-z0-9_-]+)"/g)].map((m) => m[1]),
    ...[...raw.matchAll(/"asset_pointer"\s*:\s*"file-service:\/\/([A-Za-z0-9_-]+)"/g)].map((m) => m[1]),
  ])];
}

/**
 * 取一个对话当前的叶子节点 id —— 下一轮的 parent_message_id 用它。
 * 不要从 SSE 里猜 assistant 消息 id，那个不可靠；这里查一次对话最准。
 */
export async function getConversationLeaf(conversationId, token) {
  if (!conversationId) return '';
  const tk = token || await getAccessToken();
  const cookie = readCookie();
  const p = `/backend-api/conversation/${conversationId}`;
  const r = await fetch(BASE + p, { headers: headers(cookie, tk, { accept: '*/*' }, p) });
  const text = await r.text();
  if (!r.ok) throw new Error(`GET conversation ${r.status}: ${text.slice(0, 160)}`);
  const j = JSON.parse(text);
  return j.current_node || '';
}

export const WEB = {
  enabled: String(process.env.WEB_PIPELINE || '0') === '1',
  model: MODEL_OVERRIDE === 'auto' ? 'auto（动态）' : MODEL_OVERRIDE,
  cookieFile: COOKIE_FILE,
};
