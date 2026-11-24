/* ============================================================================
   MSSK 生图 —— 前端逻辑（原生 ES 模块，无构建步骤）
   【2026-11-24】全面对齐官方 ChatGPT 网页端体验：
     · 原样透传提示词，移除非网页端的人造比例/透明底开关与前端伪 2K/4K 拉伸
     · 保留「网页优先 / Codex 原生」通道选择，Codex 原生直选真实 2.6 图像模型
     · 保留同对话续聊改图（发送后自动清空输入框与附件区，失败/停止自动还原）
     · 支持模型纯文本回复直接留在对话流里继续追答（官方网页端行为）
     · 低调「引用此图」仅用于多轮后回头指定某张旧图
     · 简洁单行加载进度（去掉假 4 阶段条），保留后台多对话并行、排队、刷新恢复、GIF 调速
   ========================================================================== */
const $ = (s) => document.querySelector(s);
const el = (tag, cls, txt) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (txt != null) n.textContent = txt;
  return n;
};

const SAMPLES = [
  '一只戴圆框眼镜的橘猫坐在书桌前看书，暖色台灯光，插画风，3:4 竖版',
  '赛博朋克城市夜景，雨后霓虹倒影，电影感，16:9 横版',
  '日系小清新静物：木质桌面、陶瓷杯、晨光斜射，正方形 1:1',
  '扁平风格的产品图标：云存储，圆角，柔和渐变，透明背景',
];

const state = {
  user: null,
  conversations: [],
  conv: null,
  streams: new Map(),   // convId -> { ac, prog, mine, prompt, refs, startedAt, stage, label, ticker, detached }
  drafts: new Map(),    // convId -> 输入框草稿
  refTrays: new Map(),  // convId -> 参考图数组
  queues: new Map(),    // convId -> [{ prompt, refs }]
  unread: new Set(),    // convId -> 后台完成、用户未读的对话
  canStop: false,
  stoppedByUser: false,
  pipeline: 'web',      // 'web' = 网页优先（gpt-image-2）；'codex' = Codex 原生（codex-gpt-image-*）
  webMode: 'chat',      // 'chat' | 'work'
  modelLabels: {},
  presetMap: {},        // 网页管线：{ 模型名: { 档位标题: { slug, effort } } }
  efforts: [],
  model: '',
  effort: '',
  models: [],
  effortsByModel: {},
  refs: [],             // 参考图托盘：{ id, name, dataUrl, bytes, srcUrl? }
  statusDismissed: false,
};

const REF_MAX = 4;
const REF_MAX_MB = 8;
const EFFORT_LABEL = {
  direct: '直出', none: '无（最快）', min: '轻度', low: '低', standard: '中', medium: '中',
  extended: '高', high: '高', xhigh: '极高', max: '最高',
};

// ------------------------------------------------------------------ 请求
async function api(path, { method = 'GET', body } = {}) {
  const r = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (r.status === 401) { showLogin(); throw new Error('unauthorized'); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}

function toast(msg, isErr, ms) {
  const t = el('div', 'toast' + (isErr ? ' err' : ''), msg);
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), ms || (isErr ? 7000 : 3200));
}

let lastModelHintAt = 0;
function hintModelSwitch(reason = 'model') {
  const hasHistory = (state.conv?.messages || []).some((m) => m.text);
  if (!hasHistory) return;
  const now = Date.now();
  if (now - lastModelHintAt < 8000) return;
  lastModelHintAt = now;
  if (reason === 'mode') {
    toast('已切换网页模式（聊天与工作模式的对话上下文彼此独立）。', false, 5000);
  } else {
    toast('已切换模型，本对话内后续请求会按新模型发送。', false, 4500);
  }
}

// ------------------------------------------------------------------ 登录
function applyLoginMode() {
  const tokenMode = state.authMode === 'token';
  $('#userField').hidden = tokenMode ? true : state.multiUser !== true;
  $('#pwLabel').textContent = tokenMode ? '中转站令牌' : '口令';
  $('#loginPassword').placeholder = tokenMode ? '粘贴你的 sk- 令牌' : '输入访问口令';
  const hint = $('#loginHint');
  if (tokenMode) {
    hint.hidden = false;
    hint.innerHTML =
      '粘贴你的<b>中转站令牌</b>（<code>sk-</code> 开头，和 Codex 用的是同一个）即可，不用填用户名。' +
      '<br />登录时会拿它去中转站实时校验 —— 后台吊销令牌后此处立刻失效。';
  } else {
    hint.hidden = true;
  }
  (state.multiUser ? $('#loginUser') : $('#loginPassword')).focus();
}

function showLogin() {
  $('#app').hidden = true;
  $('#login').hidden = false;
  applyLoginMode();
}

async function boot() {
  try {
    const me = await api('/api/me');
    state.user = me.user;
    await enterApp();
  } catch { showLogin(); }
  try {
    const r = await fetch('/api/health');
    const h = await r.json();
    state.multiUser = h.multiUser === true;
    state.authMode = h.authMode || 'password';
    if (!$('#login').hidden) applyLoginMode();
  } catch (e) {
    console.warn('[boot] 探测登录方式失败', e);
  }
}

$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#loginErr');
  err.hidden = true;
  try {
    const res = await fetch('/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: $('#loginPassword').value, user: $('#loginUser').value.trim() }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '登录失败');
    state.user = data.user;
    $('#loginPassword').value = '';
    await enterApp();
  } catch (e2) {
    err.textContent = e2.message;
    err.hidden = false;
  }
});

$('#btnLogout').addEventListener('click', async () => {
  await fetch('/api/logout', { method: 'POST' });
  state.user = null; state.conv = null; state.conversations = [];
  showLogin();
});

async function enterApp() {
  $('#login').hidden = true;
  $('#app').hidden = false;
  $('#whoami').textContent = state.user;
  renderSamples();
  await loadModels();
  await loadConversations();
  if (state.conversations.length) await openConversation(state.conversations[0].id);
  else await newConversation();
  checkWebStatus();
}

// ------------------------------------------------------------------ 网页通道健康 / Cookie 提醒
async function checkWebStatus() {
  if (!state.user || state.statusDismissed) return;
  const bar = $('#statusBanner');
  const txt = $('#statusBannerText');
  if (!bar || !txt) return;
  try {
    const s = await api('/api/web-status');
    let warn = '';
    if (!s.reachable) {
      warn = '⚠️ 网页管线网关暂时不可达：发图可能自动回退备用通道，或可手动切「Codex 原生」。';
    } else if (s.expiredCount > 0) {
      warn = '⚠️ 网页管线有 ChatGPT 凭据已过期，请管理员更新 Cookie；期间可切「Codex 原生」使用。';
    } else if (s.breakerLeftS > 0 || (s.poolTotal > 0 && s.blockedCount >= s.poolTotal)) {
      const left = s.breakerLeftS > 0 ? `（约 ${Math.ceil(s.breakerLeftS / 60)} 分钟后恢复）` : '';
      warn = `⚠️ 网页管线账号池暂时冷却中${left}，可稍后再试或切「Codex 原生」。`;
    } else if (typeof s.minExpiresInHours === 'number' && s.minExpiresInHours <= 48) {
      warn = `⏰ 网页管线凭据将在约 ${Math.max(1, s.minExpiresInHours)} 小时后过期，记得提前更新 Cookie。`;
    }
    if (warn) {
      txt.textContent = warn;
      bar.hidden = false;
    } else {
      bar.hidden = true;
    }
  } catch { /* 静默忽略，不影响使用 */ }
}
$('#statusBannerClose')?.addEventListener('click', () => {
  state.statusDismissed = true;
  const bar = $('#statusBanner');
  if (bar) bar.hidden = true;
});

// ------------------------------------------------------------------ 顶部左侧：模型 + 思考程度 合并选择器
const effortsForModel = (m) => state.effortsByModel[m] || [];
let pickerCtrl = null;

function initModelPicker() {
  const root = $('#modelPicker');
  if (!root) return null;
  root.innerHTML = '';

  const btn = el('button', 'picker-btn');
  btn.type = 'button';
  btn.setAttribute('aria-haspopup', 'dialog');
  btn.setAttribute('aria-expanded', 'false');

  const pop = el('div', 'picker-pop');
  pop.hidden = true;
  root.append(btn, pop);

  let closeTimer = null;
  const close = () => {
    if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
    pop.hidden = true;
    root.classList.remove('open');
    btn.setAttribute('aria-expanded', 'false');
    document.removeEventListener('mousedown', onOutside, true);
  };
  const onOutside = (e) => { if (!root.contains(e.target)) close(); };
  const open = () => {
    if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
    pop.hidden = false;
    root.classList.add('open');
    btn.setAttribute('aria-expanded', 'true');
    document.addEventListener('mousedown', onOutside, true);
    pop.querySelector('.picker-opt.on')?.scrollIntoView({ block: 'nearest' });
  };

  btn.addEventListener('click', (e) => { e.stopPropagation(); pop.hidden ? open() : close(); });
  root.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });

  const render = () => {
    const isCodex = state.pipeline === 'codex';
    const efforts = effortsForModel(state.model);
    if (efforts.length && !efforts.includes(state.effort)) {
      state.effort = efforts.includes('中') ? '中' : (efforts.includes('medium') ? 'medium' : efforts[0]);
    }
    if (!efforts.length) state.effort = '';

    // 1) 触发按钮：模型名 + 思考/推理档 + 下拉箭头（网页优先与 Codex 原生体验完全统一）
    const isDirect = isCodex && state.effort === 'direct';
    const displayName = isDirect
      ? 'Codex 直出'
      : (state.modelLabels[state.model] || state.model || '选择模型');
    const effortLabel = isDirect
      ? '2.6-flare'
      : (state.effort ? (EFFORT_LABEL[state.effort] || state.effort) : '');
    btn.innerHTML = '';
    btn.append(el('span', 'picker-name', displayName));
    if (effortLabel) btn.append(el('span', 'picker-effort', effortLabel));
    btn.append(el('span', 'caret', '▾'));
    btn.title = isCodex
      ? (isDirect
        ? 'Codex 直出：跳过对话模型直连 codex-gpt-image-2.6-flare（最快、零改写）'
        : `Codex 对话生图：${displayName} · 推理：${effortLabel}（详细提示词忠实透传，简短提示词智能补全）`)
      : `模型：${displayName}${effortLabel ? ` · 思考：${effortLabel}` : ''}（点此切换模型与思考程度）`;

    // 2) 弹层内容：模型列表 + 底部固定思考/推理程度分段条
    pop.innerHTML = '';

    const secModel = el('div', 'picker-sec');
    const headModel = el('div', 'picker-head');
    headModel.append(el('span', null, isCodex
      ? 'Codex 对话模型'
      : `模型 · ${state.webMode === 'work' ? '工作模式' : '聊天模式'}`));
    secModel.append(headModel);

    const listBox = el('div', 'picker-list');
    for (const m of state.models) {
      const label = state.modelLabels[m] || m;
      const sub = state.modelLabels[m] && state.modelLabels[m] !== m ? m : '';
      const active = m === state.model;
      const opt = el('button', 'picker-opt' + (active ? ' on' : ''));
      opt.type = 'button';
      const main = el('span', 'picker-opt-main');
      main.append(el('span', null, label));
      if (sub) main.append(el('span', 'picker-opt-sub', sub));
      opt.append(main);
      if (active) opt.append(el('span', 'picker-check', '✓'));
      opt.addEventListener('click', (e) => {
        e.stopPropagation();
        const changed = !!state.model && state.model !== m;
        state.model = m;
        const nextEfforts = effortsForModel(m);
        if (nextEfforts.length && !nextEfforts.includes(state.effort)) {
          state.effort = nextEfforts.includes('中') ? '中' : (nextEfforts.includes('medium') ? 'medium' : nextEfforts[0]);
        }
        savePrefs();
        render();
        if (changed) hintModelSwitch('model');
        if (!nextEfforts.length || !changed) close();
      });
      listBox.append(opt);
    }
    secModel.append(listBox);
    pop.append(secModel);

    if (efforts.length) {
      const secEff = el('div', 'picker-sec');
      const headEff = el('div', 'picker-head');
      headEff.append(el('span', null, isCodex ? '推理程度' : '思考程度'));
      if (isCodex) {
        headEff.append(el('span', 'picker-slug', isDirect ? '跳过 Agent → 2.6-flare' : 'Responses · 详细直出'));
      } else {
        const preset = (state.presetMap[state.model] || {})[state.effort];
        if (preset && preset.slug) headEff.append(el('span', 'picker-slug', preset.slug));
      }
      secEff.append(headEff);

      const pills = el('div', 'effort-pills');
      for (const ef of efforts) {
        const efLabel = EFFORT_LABEL[ef] || ef;
        const pBtn = el('button', 'effort-pill' + (ef === state.effort ? ' on' : ''), efLabel);
        pBtn.type = 'button';
        if (isCodex && ef === 'direct') {
          pBtn.title = '跳过对话模型，直接用 codex-gpt-image-2.6-flare 极速出图（适合已写好的详细提示词）';
        }
        pBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          state.effort = ef;
          savePrefs();
          render();
          if (closeTimer) clearTimeout(closeTimer);
          closeTimer = setTimeout(close, 150);
        });
        pills.append(pBtn);
      }
      secEff.append(pills);
      pop.append(secEff);
    }
  };

  return { render, close };
}

function readPrefs() {
  try { return JSON.parse(localStorage.getItem('mssk.prefs') || '{}') || {}; }
  catch { return {}; }
}

function savePrefs() {
  const prev = readPrefs();
  const next = {
    ...prev,
    pipeline: state.pipeline,
    webMode: state.webMode,
    model: state.model,
    effort: state.effort,
  };
  if (state.pipeline === 'codex') {
    next.modelCodex = state.model;
    next.effortCodex = state.effort;
  } else if (state.webMode === 'work') {
    next.modelWebWork = state.model;
    next.effortWork = state.effort;
  } else {
    next.modelWebChat = state.model;
    next.effortChat = state.effort;
  }
  localStorage.setItem('mssk.prefs', JSON.stringify(next));
}

async function loadModels() {
  let info;
  const saved = readPrefs();
  if (saved.pipeline === 'codex' || saved.pipeline === 'web') state.pipeline = saved.pipeline;
  if (saved.webMode === 'work' || saved.webMode === 'chat') state.webMode = saved.webMode;
  try { info = await api(`/api/models?pipeline=${state.pipeline}&mode=${state.webMode}`); } catch { return; }

  state.models = info.models || [];
  state.modelLabels = info.labels || {};
  state.presetMap = info.presetMap || {};
  state.effortsByModel = info.effortsByModel || {};
  state.efforts = info.efforts || [];

  const savedModel = state.pipeline === 'codex'
    ? saved.modelCodex
    : (state.webMode === 'work' ? (saved.modelWebWork || saved.modelWeb) : (saved.modelWebChat || saved.modelWeb));
  state.model = state.models.includes(savedModel)
    ? savedModel
    : (info.default && state.models.includes(info.default.model) ? info.default.model : (state.models[0] || ''));

  const savedEffort = state.pipeline === 'codex'
    ? saved.effortCodex
    : (state.webMode === 'work'
      ? (saved.effortWork || saved.effortChoice)
      : (saved.effortChat || saved.effortChoice));
  const availEfforts = effortsForModel(state.model);
  state.effort = availEfforts.includes(savedEffort)
    ? savedEffort
    : (availEfforts.includes('中') ? '中' : (availEfforts.includes('medium') ? 'medium' : (availEfforts[0] || '')));

  const pg = $('#pipelineGroup');
  if (pg) [...pg.querySelectorAll('.seg-btn')].forEach((c) => c.classList.toggle('active', c.dataset.pipeline === state.pipeline));
  const mg = $('#modeGroup');
  if (mg) {
    mg.hidden = state.pipeline === 'codex';
    [...mg.querySelectorAll('.seg-btn')].forEach((c) => c.classList.toggle('active', c.dataset.mode === state.webMode));
  }

  if (!pickerCtrl) pickerCtrl = initModelPicker();
  pickerCtrl?.render();
}

// ------------------------------------------------------------------ 对话列表
async function loadConversations() {
  state.conversations = await api('/api/conversations');
  renderConvList();
}

function renderConvList() {
  const box = $('#convList');
  box.innerHTML = '';
  for (const c of state.conversations) {
    const item = el('div', 'conv' + (state.conv && state.conv.id === c.id ? ' active' : ''));
    const main = el('div', 'conv-main');
    main.appendChild(el('div', 'conv-title', c.title || '新对话'));
    const when = new Date(c.updatedAt || c.createdAt);
    main.appendChild(el('div', 'conv-sub', `${c.count || 0} 张 · ${when.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}`));
    item.appendChild(main);
    const del = el('button', 'conv-del', '×');
    del.title = '删除对话';
    del.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!confirm(`删除「${c.title}」及其所有图片？`)) return;
      await api(`/api/conversations/${c.id}`, { method: 'DELETE' });
      if (state.conv && state.conv.id === c.id) state.conv = null;
      await loadConversations();
      if (state.conv) renderConversation();
      else if (state.conversations.length) await openConversation(state.conversations[0].id);
      else await newConversation();
    });
    item.appendChild(del);
    item.addEventListener('click', () => openConversation(c.id));
    if (state.streams.has(c.id)) {
      const dot = el('span', null, '●');
      dot.style.color = '#e8a33d';
      dot.title = '这个对话正在生成中';
      item.appendChild(dot);
    } else if (state.unread.has(c.id)) {
      const badge = el('span', null, '新');
      badge.style.color = '#e8a33d';
      badge.title = '后台已经完成，点开查看';
      item.appendChild(badge);
    }
    box.appendChild(item);
  }
}

async function newConversation() {
  if (state.conv) saveConvDraft();
  const conv = await api('/api/conversations', { method: 'POST' });
  state.conv = conv;
  refreshConvUI();
  await loadConversations();
  const fresh = state.conversations.find((c) => c.id === conv.id);
  state.conv = await api(`/api/conversations/${conv.id}`);
  state.refs = [];
  loadConvDraft(conv.id);
  renderConversation();
  renderConvList();
  updateDocTitle();
  return fresh;
}

async function openConversation(id) {
  if (state.conv && state.conv.id !== id) saveConvDraft();
  state.conv = await api(`/api/conversations/${id}`);
  renderConversation();
  loadConvDraft(id);
  state.unread.delete(id);
  if (state.conv.running) {
    attachRemoteJob(id, state.conv.runningSince, state.conv.runningStage);
  }
  refreshConvUI();
  syncSendButton();
  renderConvList();
  updateDocTitle();
  if (!state.streams.has(id) && (state.queues.get(id) || []).length) {
    const next = state.queues.get(id).shift();
    toast('排队中的任务自动开始');
    generate(next);
  }
  $('.sidebar')?.classList.remove('open');
}

// ------------------------------------------------------------------ 渲染对话
function renderConversation() {
  const stream = $('#stream');
  stream.innerHTML = '';
  const conv = state.conv;
  const titleEl = $('#convTitle');
  if (titleEl) titleEl.textContent = conv ? conv.title : '新对话';
  if (!conv || conv.messages.length === 0) {
    stream.appendChild(buildEmpty());
    return;
  }
  for (const m of conv.messages) {
    if (m.role === 'user') stream.appendChild(userBubble(m));
    else stream.appendChild(assistantCard(m));
  }
  scrollDown();
  syncRefTags();
}

function buildEmpty() {
  const wrap = el('div', 'empty');
  wrap.id = 'empty';
  const img = el('img', 'empty-art'); img.src = '/assets/chibi.png'; img.alt = '';
  wrap.appendChild(img);
  wrap.appendChild(el('h2', null, '描述你想要的画面'));
  const p = el('p', 'muted');
  p.innerHTML =
    '<b>同对话续聊</b>：直接发下一句即可修改刚生成的图，无需重新上传。<br />' +
    '<b>参考图与画幅</b>：支持拖拽、Ctrl+V 粘贴或点「＋ 参考图」；画幅比例、透明背景等直接写在提示词里，原样透传不改写。';
  wrap.appendChild(p);
  const s = el('div', 'samples'); s.id = 'samples';
  wrap.appendChild(s);
  renderSamples(s);
  return wrap;
}

function renderSamples(box) {
  const target = box || $('#samples');
  if (!target) return;
  target.innerHTML = '';
  for (const t of SAMPLES) {
    const b = el('div', 'sample', t);
    b.addEventListener('click', () => { $('#prompt').value = t; autoGrow(); $('#prompt').focus(); });
    target.appendChild(b);
  }
}

function userBubble(m) {
  const row = el('div', 'msg user');
  const b = el('div', 'bubble');
  b.appendChild(el('div', null, m.text));
  if (m.refs && m.refs.length) {
    const rb = el('div', 'msg-refs');
    for (const r of m.refs) {
      const img = el('img');
      img.src = r.url || r.dataUrl; img.alt = '参考图'; img.title = '参考图 —— 点击放大';
      img.addEventListener('click', () => openLightbox(img.src, '参考图', 'image/png'));
      rb.appendChild(img);
    }
    b.appendChild(rb);
  }
  row.appendChild(b);
  return row;
}

// ------------------------------------------------------------------ 动图播放器（原生 GIF + 帧解码调速）
function makeSpriteView(im) {
  const box = el('div', 'sprite-box');
  const frameBox = el('div', 'sprite-frame');

  const gifImg = el('img', 'gen');
  gifImg.src = im.url;
  gifImg.alt = '动图';
  gifImg.addEventListener('click', () => openLightbox(
    im.url,
    `${im.w || '?'} × ${im.h || '?'} · 动图${im.animation?.frame_count ? ` ${im.animation.frame_count} 帧` : ''} · ${(im.bytes / 1024 / 1024).toFixed(2)} MB`,
    'image/gif',
  ));
  frameBox.appendChild(gifImg);

  const baseMs = Math.max(20, Number((im.animation && im.animation.frame_duration_ms) || 120));
  const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];

  let canvas = null, ctx = null, frames = null;
  let timer = null, idx = 0, speed = 1, playing = true, decoding = false, decodeFailed = false;

  const stopTimer = () => { if (timer) { clearInterval(timer); timer = null; } };
  const drawFrame = () => {
    if (!frames || !frames.length || !ctx) return;
    const bmp = frames[idx % frames.length];
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    idx = (idx + 1) % frames.length;
  };
  const play = () => {
    stopTimer();
    if (!playing || !frames || !frames.length) return;
    timer = setInterval(drawFrame, Math.max(20, Math.round(baseMs / speed)));
  };

  const ensureFrames = async () => {
    if (frames) return true;
    if (decodeFailed || decoding) return false;
    if (typeof window.ImageDecoder !== 'function') { decodeFailed = true; return false; }
    decoding = true;
    try {
      const resp = await fetch(im.url);
      const data = await resp.arrayBuffer();
      const dec = new window.ImageDecoder({ data, type: 'image/gif' });
      if (dec.tracks && dec.tracks.ready) await dec.tracks.ready;
      const track = dec.tracks && dec.tracks.selectedTrack;
      const n = track ? Number(track.frameCount) || 0 : 0;
      const out = [];
      for (let i = 0; i < n; i++) {
        const { image } = await dec.decode({ frameIndex: i });
        out.push(image);
      }
      frames = out.length ? out : null;
      if (!frames) note('这个 GIF 解不出帧，已按原速播放');
      return !!frames;
    } catch {
      decodeFailed = true;
      return false;
    } finally {
      decoding = false;
    }
  };

  const showGif = () => {
    stopTimer();
    playing = false;
    idx = 0;
    if (frameBox.firstChild !== gifImg) frameBox.replaceChildren(gifImg);
  };

  const note = (txt) => {
    let n = box.querySelector('.sprite-note');
    if (!n) { n = el('div', 'sprite-note'); box.appendChild(n); }
    n.textContent = txt;
  };

  const showCanvas = async (v) => {
    const ok = await ensureFrames();
    if (!ok) {
      showGif();
      bar.style.display = 'none';
      note('当前浏览器不支持帧解码调速，已按原速播放 GIF');
      return;
    }
    note('');
    if (!canvas) {
      canvas = el('canvas', 'gen sprite-canvas');
      canvas.width = Math.max(1, Math.round(im.w || 1));
      canvas.height = Math.max(1, Math.round(im.h || 1));
      canvas.style.width = 'auto';
      canvas.style.height = 'auto';
      canvas.style.maxWidth = '100%';
      canvas.style.maxHeight = 'min(64vh, 620px)';
      canvas.addEventListener('click', () => openLightbox(
        im.url,
        `${im.w || '?'} × ${im.h || '?'} · 动图${im.animation?.frame_count ? ` ${im.animation.frame_count} 帧` : ''} · ${(im.bytes / 1024 / 1024).toFixed(2)} MB`,
        'image/gif',
      ));
      ctx = canvas.getContext('2d');
    }
    speed = v;
    playing = true;
    idx = 0;
    if (frameBox.firstChild !== canvas) frameBox.replaceChildren(canvas);
    drawFrame();
    play();
  };

  const bar = el('div', 'speed-bar');
  SPEEDS.forEach((v) => {
    const b = el('button', 'speed-btn' + (v === 1 ? ' on' : ''), v + 'x');
    b.type = 'button';
    b.title = v === 1 ? '原速（播放原版 GIF）' : `播放速度 ${v}x`;
    b.addEventListener('click', async () => {
      for (const x of bar.querySelectorAll('.speed-btn')) x.classList.remove('on');
      b.classList.add('on');
      if (v === 1) showGif(); else await showCanvas(v);
    });
    bar.appendChild(b);
  });

  const ctrl = el('div', 'anim-bar');
  const tog = el('button', 'speed-btn', '暂停');
  tog.type = 'button';
  tog.addEventListener('click', async () => {
    if (frameBox.firstChild === gifImg) {
      await showCanvas(speed);
      playing = false;
      stopTimer();
      tog.textContent = '播放';
      return;
    }
    playing = !playing;
    tog.textContent = playing ? '暂停' : '播放';
    if (playing) play(); else stopTimer();
  });
  ctrl.appendChild(bar);
  ctrl.appendChild(tog);

  box.appendChild(frameBox);
  box.appendChild(ctrl);
  return box;
}

function appendMetaCommon(meta, m) {
  if (m.meta?.elapsed) meta.appendChild(el('span', null, `${m.meta.elapsed.toFixed(1)}s`));
  const modelText = m.meta?.modelLabel || m.meta?.model || '';
  if (modelText) meta.appendChild(el('span', null, modelText));
  if (m.meta?.pipeline === 'codex') {
    const parts = ['Codex 原生'];
    if (m.meta?.effort && m.meta.effort !== '(默认)' && m.meta.effort !== '直出') {
      parts.push(EFFORT_LABEL[m.meta.effort] || m.meta.effort);
    }
    meta.appendChild(el('span', null, parts.join(' · ')));
  } else {
    const parts = [];
    if (m.meta?.mode === 'work') parts.push('工作');
    else if (m.meta?.mode === 'chat') parts.push('聊天');
    if (m.meta?.effort && m.meta.effort !== '(默认)') parts.push(EFFORT_LABEL[m.meta.effort] || m.meta.effort);
    if (parts.length) meta.appendChild(el('span', null, parts.join(' · ')));
  }
  if (m.meta?.degraded) {
    const d = el('span', null, '备用通道');
    d.style.color = '#e8a33d';
    d.title = m.meta.degradedReason || '网页管线不可用，已自动切备用通道';
    meta.appendChild(d);
  }
}

function assistantCard(m) {
  const row = el('div', 'msg');
  const imgs = m.images || [];

  // 【2026-11-24】纯文本回复（模型反问确认细节或文字说明）：直接按官方聊天助手气泡展示
  if (!imgs.length && m.text) {
    const card = el('div', 'card text-only');
    card.appendChild(el('div', 'text-reply', m.text));
    const meta = el('div', 'meta');
    appendMetaCommon(meta, m);
    meta.appendChild(el('span', 'spacer'));
    meta.appendChild(el('span', null, '可直接回复继续对话'));
    card.appendChild(meta);
    row.appendChild(card);
    return row;
  }

  const card = el('div', 'card');
  if (m.text) card.appendChild(el('div', 'caption', m.text));
  for (const im of imgs) {
    const wrap = el('div', 'img-wrap');
    const isAnim = im.mime === 'image/gif' || !!(im.animation && im.animation.frame_count);
    if (isAnim) {
      wrap.appendChild(makeSpriteView(im));
    } else {
      const img = el('img', 'gen');
      img.src = im.url; img.alt = m.text || '生成结果'; img.loading = 'lazy';
      img.addEventListener('click', () => openLightbox(im.url, `${im.w} × ${im.h} · ${(im.bytes / 1024 / 1024).toFixed(2)} MB`, 'image/png'));
      wrap.appendChild(img);
    }
    // 低调的「引用此图」按钮：仅用于多轮后回头指定引用某张旧图（直接改刚出的图无需点它）
    const tag = el('button', 'img-tag', '引用此图');
    tag.dataset.src = im.url;
    tag.type = 'button';
    tag.title = '加入附件以指定引用这张图（再点一次移出）；如果只是修改刚生成的图，直接发文字即可';
    tag.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleRefFromUrl(im.url).catch((err) => toast('引用失败：' + err.message, true));
    });
    wrap.appendChild(tag);
    card.appendChild(wrap);

    const meta = el('div', 'meta');
    if (im.w && im.h) meta.appendChild(el('span', null, `${im.w} × ${im.h}`));
    if (im.bytes) meta.appendChild(el('span', null, (im.bytes / 1024 / 1024).toFixed(2) + ' MB'));
    appendMetaCommon(meta, m);
    meta.appendChild(el('span', 'spacer'));
    const dl = el('button', 'act', '下载原图');
    dl.addEventListener('click', () => download(im.url, `MSSK-${Date.now()}${isAnim ? '.gif' : '.png'}`));
    meta.appendChild(dl);
    card.appendChild(meta);
  }
  row.appendChild(card);
  return row;
}

// ------------------------------------------------------------------ 灯箱预览与下载
let lbUrl = null;
let lbExt = '.png';
function openLightbox(url, info = '', mime = 'image/png') {
  lbUrl = url;
  lbExt = (mime === 'image/gif' || /\.gif(?:$|\?)/i.test(url)) ? '.gif' : '.png';
  $('#lightboxImg').src = url;
  $('#lbStage').classList.remove('actual');
  $('#lbZoom').textContent = '按原尺寸看';
  $('#lbInfo').textContent = info;
  $('#lightbox').hidden = false;
}
function closeLightbox() { $('#lightbox').hidden = true; }

$('#lbZoom').addEventListener('click', () => {
  const st = $('#lbStage');
  st.classList.toggle('actual');
  const on = st.classList.contains('actual');
  $('#lbZoom').textContent = on ? '适应屏幕' : '按原尺寸看';
  if (on) st.scrollTo({ top: 0, left: (st.scrollWidth - st.clientWidth) / 2 });
});
$('#lightboxImg').addEventListener('click', () => $('#lbZoom').click());
$('#lbClose').addEventListener('click', closeLightbox);
$('#lbDownload').addEventListener('click', () => { if (lbUrl) download(lbUrl, `MSSK-${Date.now()}${lbExt}`); });
$('#lightbox').addEventListener('click', (e) => {
  if (e.target.id === 'lightbox' || e.target.id === 'lbStage') closeLightbox();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeLightbox(); });

async function download(url, name) {
  const rawUrl = url + (url.includes('?') ? '&' : '?') + 'raw=1';
  const r = await fetch(rawUrl, { credentials: 'same-origin' });
  const blob = await r.blob();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

const scrollDown = () => { const s = $('#stream'); s.scrollTop = s.scrollHeight; };

// ------------------------------------------------------------------ 简洁进度卡片（无假 4 阶段条）
function progressCard(startedAt) {
  const row = el('div', 'msg');
  const card = el('div', 'card progress');
  const top = el('div', 'progress-top');
  const spin = el('div', 'spinner');
  top.appendChild(spin);
  const label = el('div', 'progress-label', '正在提交请求…');
  top.appendChild(label);
  const elapsed = el('div', 'progress-elapsed', '0.0s');
  top.appendChild(elapsed);
  card.appendChild(top);
  const detail = el('div', 'err-detail'); detail.hidden = true;
  card.appendChild(detail);
  row.appendChild(card);

  const t0 = Number(startedAt) || Date.now();
  const timer = setInterval(() => { elapsed.textContent = ((Date.now() - t0) / 1000).toFixed(1) + 's'; }, 100);
  return {
    row, card,
    setStage(stage, text) {
      if (text) label.textContent = text;
      else if (stage === 'generating') label.textContent = '正在等待模型响应…';
    },
    error(msg, detailText) {
      clearInterval(timer);
      card.classList.add('err-box');
      spin.remove();
      label.className = 'err-title';
      label.textContent = '✗ ' + msg;
      if (detailText) { detail.hidden = false; detail.textContent = detailText; }
    },
    done() { clearInterval(timer); },
    elapsedMs: () => Date.now() - t0,
  };
}

// ------------------------------------------------------------------ 草稿与状态同步
function saveConvDraft() {
  if (!state.conv) return;
  const t = $('#prompt') ? $('#prompt').value : '';
  state.drafts.set(state.conv.id, t);
  state.refTrays.set(state.conv.id, state.refs.slice());
}

function loadConvDraft(convId) {
  state.refs = (state.refTrays.get(convId) || []).slice();
  const p = $('#prompt');
  if (p) { p.value = state.drafts.get(convId) || ''; autoGrow(); }
  renderRefs();
}

function refreshConvUI() {
  const btn = $('#btnSend');
  const rec = state.conv ? state.streams.get(state.conv.id) : null;
  if (btn) {
    btn.disabled = false;
    btn.textContent = rec ? '停止' : '生成';
    btn.classList.toggle('btn-stop', !!rec);
  }
  state.canStop = !!rec;

  const hint = $('#hint');
  if (hint) {
    if (rec) {
      const s0 = Math.round((Date.now() - rec.startedAt) / 1000);
      hint.textContent = `当前对话生成中（已 ${s0}s）；可切到别的对话继续操作，后台不会中断。`;
    } else if (/生成中|正在停止|等待模型/.test(hint.textContent || '')) {
      hint.textContent = '';
    }
  }

  if (rec) {
    const attached = rec.prog && rec.prog.row && rec.prog.row.isConnected;
    if (!attached) {
      const prog = progressCard(rec.startedAt);
      if (rec.stage || rec.label) prog.setStage(rec.stage, rec.label || '');
      rec.prog = prog;
      const stream = $('#stream');
      if (stream) { stream.appendChild(prog.row); scrollDown(); }
    }
  }
}

const remoteTimers = new Map();
function attachRemoteJob(convId, since, stage) {
  if (state.streams.has(convId) && !state.streams.get(convId).detached) return;
  const rec = {
    convId, detached: true, ac: null, mine: null,
    startedAt: Number(since) || Date.now(), stage: stage || '', label: '正在等待模型响应…',
    prog: progressCard(Number(since) || Date.now()),
  };
  if (stage) rec.prog.setStage(stage, '正在等待模型响应…');
  state.streams.set(convId, rec);
  refreshConvUI();

  if (remoteTimers.has(convId)) return;
  const timer = setInterval(async () => {
    let c = null;
    try { c = await api(`/api/conversations/${convId}`); } catch { return; }
    if (c.running) {
      const r = state.streams.get(convId);
      if (r && c.runningStage && r.stage !== c.runningStage) {
        r.stage = c.runningStage;
        r.prog.setStage(c.runningStage, '');
      }
      return;
    }
    clearInterval(timer); remoteTimers.delete(convId);
    const rec2 = state.streams.get(convId);
    state.streams.delete(convId);
    try { rec2.prog.row.remove(); } catch { /* 已移除 */ }
    if (state.conv && state.conv.id === convId) {
      state.conv = c;
      renderConversation();
      toast('后台任务已完成');
    } else if ((c.messages || []).length) {
      state.unread.add(convId);
      toast(`「${c.title || '对话'}」已完成，点左侧查看`);
    }
    await loadConversations();
    renderConvList();
    refreshConvUI();
    updateDocTitle();
  }, 3000);
  remoteTimers.set(convId, timer);
}

function updateDocTitle() {
  const base = 'MSSK 生图';
  const running = state.streams.size;
  const unread = state.unread.size;
  const parts = [];
  if (running) parts.push(`${running} 个进行中`);
  if (unread) parts.push(`${unread} 个新结果`);
  document.title = parts.length ? `(${parts.join(' · ')}) ${base}` : base;
}

function syncSendButton() {
  const btn = $('#btnSend');
  if (!btn) return;
  const rec = state.conv && state.streams.get(state.conv.id);
  btn.disabled = false;
  btn.textContent = rec ? '停止' : '生成';
  btn.classList.toggle('btn-stop', !!rec);
  state.canStop = !!rec;
}

// ------------------------------------------------------------------ 生成
async function generate(job) {
  const fromQueue = !!job;
  const prompt = (job ? job.prompt : ($('#prompt').value || '')).trim();
  if (!fromQueue && !prompt && !state.refs.length) { toast('写点描述，或者附一张参考图', true); return; }
  if (!state.conv) await newConversation();
  const convId = state.conv.id;
  const refs = job ? (job.refs || []) : state.refs.slice();

  if (!state.streams.has(convId) && state.conv && state.conv.running) {
    attachRemoteJob(convId, state.conv.runningSince, state.conv.runningStage);
    toast('这个对话正在后台生成，已恢复进度');
    return;
  }

  // 同对话正在跑 → 自动排队
  if (state.streams.has(convId)) {
    const q = state.queues.get(convId) || [];
    q.push({ prompt, refs });
    state.queues.set(convId, q);
    if (!fromQueue) {
      $('#prompt').value = ''; autoGrow(); state.drafts.set(convId, '');
      state.refs = []; state.refTrays.set(convId, []); renderRefs();
    }
    toast(`已排队（前面还有 ${q.length} 个），当前完成后自动开始`);
    return;
  }

  state.stoppedByUser = false;
  const ac = new AbortController();
  // 【2026-11-24】对齐官方网页端：发送即清空输入框和参考图托盘（防止下一轮续聊改图重复上传旧参考图）
  // 如果失败或主动停止，showErrorCard / catch 会自动把文字和附件还原回来。
  if (!fromQueue) {
    $('#prompt').value = ''; autoGrow(); state.drafts.set(convId, '');
    state.refs = []; state.refTrays.set(convId, []); renderRefs();
  }

  $('#btnSend').disabled = false;
  $('#btnSend').textContent = '停止';
  $('#btnSend').classList.add('btn-stop');

  const empty = $('#stream .empty'); if (empty) empty.remove();
  const mine = userBubble({
    text: prompt || '（按参考图生成）',
    refs: refs.map((r) => ({ dataUrl: r.dataUrl })),
  });
  $('#stream').appendChild(mine);
  const prog = progressCard();
  if (state.conv && state.conv.id === convId) { $('#stream').appendChild(prog.row); scrollDown(); }
  const rec = { convId, ac, prog, mine, prompt, refs, startedAt: Date.now(), stage: 'submitting', label: '正在提交请求…' };
  state.streams.set(convId, rec);
  refreshConvUI();
  const ticker = setInterval(() => {
    if (!state.streams.has(convId)) { clearInterval(ticker); return; }
    refreshConvUI();
  }, 1000);
  rec.ticker = ticker;

  const isCodex = state.pipeline === 'codex';
  const preset = !isCodex ? ((state.presetMap[state.model] || {})[state.effort] || {}) : {};
  const payload = {
    prompt,
    pipeline: state.pipeline,
    imageModel: isCodex ? 'codex-gpt-image-2.6-flare' : 'gpt-image-2',
    model: state.model,
    effort: isCodex ? state.effort : '',
    modelLabel: state.modelLabels[state.model] || state.model,
    effortLabel: EFFORT_LABEL[state.effort] || state.effort,
    ...(isCodex ? {} : {
      web_mode: state.webMode,
      web_model: preset.slug || '',
      web_effort: preset.effort || '',
    }),
    refs: refs.map((r) => r.dataUrl),
  };

  try {
    const r = await fetch(`/api/conversations/${convId}/generate`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ac.signal,
    });
    if (!r.ok) {
      const d = await r.json().catch(() => ({}));
      const msg = d.error || `HTTP ${r.status}`;
      mine.remove();
      if (r.status === 429) {
        showErrorCard(rec.prog, {
          message: '暂时没排上（前面还有任务在跑）',
          detail: msg,
          hint: '稍等片刻后直接点「重试」即可。',
        }, prompt, refs);
      } else if (r.status === 401) {
        showErrorCard(rec.prog, { message: '登录已失效', detail: '请刷新页面重新登录。' }, prompt, refs);
      } else {
        showErrorCard(rec.prog, { message: '请求被拒绝：' + msg, detail: `HTTP ${r.status}` }, prompt, refs);
      }
      return;
    }

    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let finished = false;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
        const line = chunk.split('\n').find((l) => l.startsWith('data: '));
        if (!line) continue;
        let evt; try { evt = JSON.parse(line.slice(6)); } catch { continue; }
        if (evt.type === 'stage') {
          rec.stage = evt.stage; rec.label = evt.label || '';
          rec.prog.setStage(evt.stage, evt.label);
        } else if (evt.type === 'error') {
          rec.mine.remove();
          if (state.conv && state.conv.id === convId) {
            showErrorCard(rec.prog, evt, prompt, refs);
          } else {
            rec.prog.row.remove();
            toast(`另一个对话生成失败：${String(evt.message || '').slice(0, 48)}`, true);
          }
          finished = true;
        } else if (evt.type === 'done') {
          rec.prog.done();
          finished = true;
          let updated = null;
          try { updated = await api(`/api/conversations/${convId}`); } catch { /* 忽略 */ }
          const watching = state.conv && state.conv.id === convId;
          rec.prog.row.remove();
          if (watching && updated) {
            state.conv = updated;
            const titleEl = $('#convTitle');
            if (titleEl) titleEl.textContent = updated.title || state.conv.title;
            renderConversation();
            $('#hint').textContent = evt.textOnly
              ? `💬 模型回复了文字（${evt.elapsed.toFixed(1)}s），可直接继续回复`
              : `✅ 完成，用时 ${evt.elapsed.toFixed(1)} 秒`;
          } else {
            const n = (evt.message && evt.message.images && evt.message.images.length) || 0;
            state.unread.add(convId);
            toast(n
              ? `「${(updated && updated.title) || '另一个对话'}」已出 ${n} 张，点左侧查看`
              : `「${(updated && updated.title) || '另一个对话'}」收到文字回复，点左侧查看`);
          }
          await loadConversations();
          renderConvList();
        }
      }
    }
    if (!finished) {
      mine.remove();
      showErrorCard(rec.prog, {
        message: '连接中断',
        detail: '连接在收到结果前就断了，可以直接点「重试」。',
      }, prompt, refs);
    }
  } catch (e) {
    mine.remove();
    if (e.name === 'AbortError' || state.stoppedByUser) {
      rec.prog.error('已停止', '本次请求已中止（输入内容与附件已为你还原）。');
      restoreInput(prompt, refs);
      $('#hint').textContent = '已停止，可直接修改后再发送';
    } else {
      showErrorCard(rec.prog, {
        message: '连接中断：' + (e.message || '未知错误'),
        detail: '与服务器的连接断了（可能服务器重启或网络波动）。可以点「重试」。',
      }, prompt, refs);
      $('#hint').textContent = '';
    }
  } finally {
    try { clearInterval(rec.ticker); } catch { /* 忽略 */ }
    state.streams.delete(convId);
    state.stoppedByUser = false;
    refreshConvUI();
    renderConvList();
    updateDocTitle();
    const q = state.queues.get(convId) || [];
    if (q.length && state.conv && state.conv.id === convId) {
      const next = q.shift();
      state.queues.set(convId, q);
      toast('接着跑排队中的下一个任务');
      generate(next);
    }
  }
}

async function stopGeneration() {
  const convId = state.conv && state.conv.id;
  const rec = convId && state.streams.get(convId);
  if (!rec) return;
  state.stoppedByUser = true;
  $('#hint').textContent = '正在停止…';
  try {
    await fetch(`/api/conversations/${convId}/stop`, { method: 'POST', credentials: 'same-origin' });
  } catch { /* 服务端已经结束 */ }
  if (rec.detached) {
    state.streams.delete(convId);
    try { rec.prog.row.remove(); } catch { /* 已移除 */ }
    refreshConvUI();
    return;
  }
  try { rec.ac.abort(); } catch { /* 已结束 */ }
}

function restoreInput(prompt, refs) {
  if (!$('#prompt').value.trim() && prompt) {
    $('#prompt').value = prompt;
    autoGrow();
  }
  if (!state.refs.length && Array.isArray(refs) && refs.length) {
    state.refs = refs.slice();
    renderRefs();
  }
}

function showErrorCard(prog, evt, prompt, refs) {
  prog.error(evt.message, evt.detail);
  if (evt.hint) prog.card.appendChild(el('div', 'err-hint', evt.hint));

  const row = el('div', 'err-actions');
  const retry = el('button', 'act', '重试');
  retry.addEventListener('click', () => { prog.row.remove(); generate(); });
  row.appendChild(retry);
  prog.card.appendChild(row);

  if (evt.code === 'upstream_overloaded') {
    let left = 15;
    retry.disabled = true;
    retry.textContent = `重试（${left}s）`;
    const t = setInterval(() => {
      left -= 1;
      if (left <= 0) { clearInterval(t); retry.disabled = false; retry.textContent = '重试'; return; }
      retry.textContent = `重试（${left}s）`;
    }, 1000);
  }

  restoreInput(prompt, refs);
  toast(evt.code === 'upstream_overloaded' ? '上游过载，等十几秒再点重试' : '生成失败：' + evt.message, true);
  scrollDown();
}

// ------------------------------------------------------------------ 参考图托盘
function renderRefs() {
  const tray = $('#refTray');
  const list = $('#refList');
  tray.hidden = state.refs.length === 0;
  list.innerHTML = '';
  state.refs.forEach((r, i) => {
    const item = el('div', 'ref-item');
    item.title = r.name;
    const img = el('img'); img.src = r.dataUrl; img.alt = r.name;
    img.addEventListener('click', () => openLightbox(r.dataUrl, '参考图', 'image/png'));
    item.appendChild(img);
    item.appendChild(el('span', 'ref-no', String(i + 1)));
    const x = el('button', 'ref-x', '×');
    x.title = '移除';
    x.addEventListener('click', () => { state.refs.splice(i, 1); renderRefs(); });
    item.appendChild(x);
    list.appendChild(item);
  });
  $('#refHint').textContent = state.refs.length ? `已附 ${state.refs.length}/${REF_MAX} 张参考图` : '';
  syncRefTags();
}

function addRefFiles(files) {
  const list = [...files];
  if (!list.length) return;
  for (const f of list) {
    if (state.refs.length >= REF_MAX) { toast(`最多 ${REF_MAX} 张参考图`, true); break; }
    if (!/^image\/(png|jpeg|webp)$/.test(f.type)) { toast(`不支持 ${f.type || f.name}（只收 PNG/JPEG/WebP）`, true); continue; }
    if (f.size > REF_MAX_MB * 1024 * 1024) { toast(`${f.name} 太大（单张上限 ${REF_MAX_MB}MB）`, true); continue; }
    const reader = new FileReader();
    reader.onload = () => {
      state.refs.push({ id: Math.random().toString(36).slice(2), name: f.name, dataUrl: reader.result, bytes: f.size });
      renderRefs();
    };
    reader.onerror = () => toast(`读不了 ${f.name}`, true);
    reader.readAsDataURL(f);
  }
}

/** 低调的「引用此图」开关：拉原图（?raw=1）进附件，再点一次移出 */
async function toggleRefFromUrl(url) {
  const idx = state.refs.findIndex((r) => r.srcUrl === url);
  if (idx >= 0) {
    state.refs.splice(idx, 1);
    renderRefs();
    toast('已移出引用');
    return;
  }
  if (state.refs.length >= REF_MAX) { toast(`最多 ${REF_MAX} 张参考图`, true); return; }
  const rawUrl = url + (url.includes('?') ? '&' : '?') + 'raw=1';
  const r = await fetch(rawUrl, { credentials: 'same-origin' });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const blob = await r.blob();
  if (blob.size > REF_MAX_MB * 1024 * 1024) throw new Error(`超过 ${REF_MAX_MB}MB`);
  const dataUrl = await new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(fr.result); fr.onerror = () => rej(new Error('读取失败'));
    fr.readAsDataURL(blob);
  });
  state.refs.push({ id: Math.random().toString(36).slice(2), name: '引用的图片', dataUrl, bytes: blob.size, srcUrl: url });
  renderRefs();
  toast(`已引用到附件（共 ${state.refs.length} 张）`);
  $('#prompt').focus();
}

function syncRefTags() {
  for (const t of document.querySelectorAll('.img-tag')) {
    const on = state.refs.some((r) => r.srcUrl === t.dataset.src);
    t.classList.toggle('on', on);
    t.textContent = on ? '✓ 已引用' : '引用此图';
  }
}

$('#btnRef').addEventListener('click', () => $('#refInput').click());
$('#refInput').addEventListener('change', (e) => { addRefFiles(e.target.files); e.target.value = ''; });
$('#btnClearRefs').addEventListener('click', () => { state.refs = []; renderRefs(); });

const composerBox = $('#composerBox');
['dragenter', 'dragover'].forEach((t) => composerBox.addEventListener(t, (e) => {
  e.preventDefault(); composerBox.classList.add('dragover');
}));
['dragleave', 'drop'].forEach((t) => composerBox.addEventListener(t, (e) => {
  e.preventDefault(); composerBox.classList.remove('dragover');
}));
composerBox.addEventListener('drop', (e) => {
  if (e.dataTransfer?.files?.length) addRefFiles(e.dataTransfer.files);
});
$('#prompt').addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
  if (files.length) { e.preventDefault(); addRefFiles(files); }
});

// ------------------------------------------------------------------ 交互
$('#btnNew').addEventListener('click', async () => {
  await newConversation();
  $('#prompt').focus();
});
$('#btnSend').addEventListener('click', () => {
  if (state.conv && state.streams.has(state.conv.id)) { stopGeneration(); return; }
  generate();
});
$('#btnMenu')?.addEventListener('click', () => $('.sidebar').classList.toggle('open'));

$('#prompt').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); generate(); }
});
function autoGrow() { const t = $('#prompt'); t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight, 180) + 'px'; }
$('#prompt').addEventListener('input', autoGrow);

// 通道切换：网页优先 / Codex 原生（顶部右侧分段开关）
$('#pipelineGroup').addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-btn'); if (!btn) return;
  if (btn.dataset.pipeline === state.pipeline) return;
  [...$('#pipelineGroup').querySelectorAll('.seg-btn')].forEach((c) => c.classList.remove('active'));
  btn.classList.add('active');
  state.pipeline = btn.dataset.pipeline;
  pickerCtrl?.close();
  savePrefs();
  loadModels();
  toast(state.pipeline === 'codex'
    ? 'Codex 原生：可选对话模型与推理程度（选「直出」则跳过对话模型最快出图）'
    : '网页优先：走 ChatGPT 网页管线（支持同对话续聊/动图/多图，仅通道故障时回退原生）');
});

// 网页模式：聊天 / 工作（顶部居中分段开关，对齐官方 ChatGPT 网页端）
$('#modeGroup').addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-btn'); if (!btn) return;
  if (btn.dataset.mode === state.webMode) return;
  [...$('#modeGroup').querySelectorAll('.seg-btn')].forEach((c) => c.classList.remove('active'));
  btn.classList.add('active');
  state.webMode = btn.dataset.mode;
  pickerCtrl?.close();
  savePrefs();
  loadModels();
  hintModelSwitch('mode');
});

// ------------------------------------------------------------------ 版本轮询
let loadedBuild = null;
let updateTimer = null;
function showUpdateBar(seconds = 8) {
  const bar = $('#updateBar');
  if (!bar || updateTimer) return;
  bar.hidden = false;
  let left = seconds;
  const txt = $('#updateText');
  const tick = () => { if (txt) txt.textContent = `🔄 站点已更新 · ${left} 秒后自动刷新…`; };
  tick();
  updateTimer = setInterval(() => {
    left -= 1;
    if (left <= 0) { clearInterval(updateTimer); location.reload(); return; }
    tick();
  }, 1000);
}

async function checkVersion() {
  try {
    const v = await api('/api/version');
    if (!v || !v.build) return;
    if (loadedBuild === null) { loadedBuild = v.build; return; }
    if (v.build !== loadedBuild) showUpdateBar();
  } catch { /* 忽略 */ }
}

$('#updateNow')?.addEventListener('click', () => location.reload());
boot();
setInterval(checkVersion, 20000);
setInterval(checkWebStatus, 5 * 60 * 1000);
checkVersion();
