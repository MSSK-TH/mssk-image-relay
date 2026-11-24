/**
 * 把上游 / 网页管线 / 中转站的报错分类，给前端展示清晰、准确且能照做的中文提示。
 *
 * 【2026-11-24 全面同步】
 *   · 网页管线（gpt-image-2）内容安全拒绝不再回退原生，保留真实拒画原话，不再误报「两条路都试过了」
 *   · 补齐网页管线新增错误类：429 新建对话限流、401/Cookie 过期、403 风控/Cloudflare、422 请求体不合法、
 *     web_pipeline_bug、以及网络中断/连接超时
 */
const STAGE_ZH = {
  input: '提示词或参考图阶段被拦下',
  output: '成图阶段被判掉',
};

const CATEGORY_ZH = {
  sexual: '性化/暴露',
  violence: '暴力',
  'self-harm': '自残',
  harassment: '骚扰',
  hate: '仇恨',
  illicit: '违法/违规内容',
  minors: '未成年人相关',
  'sexual/minors': '未成年人性化',
};

/**
 * 内容安全拒绝 → 面向用户的中文主句。
 * · 原生通道（带结构化 stage/categories）：翻成阶段 + 中文类别
 * · 网页管线（自然语言拒画）：保留 ChatGPT 真实的拒画说明，不把原因吞掉
 */
export function humanizeModeration({ stage, categories, requestId, rawMessage } = {}) {
  const s = STAGE_ZH[String(stage || '').toLowerCase()] || String(stage || '');
  const cat = String(categories || '')
    .split(/[,，\s]+/)
    .filter(Boolean)
    .map((c) => CATEGORY_ZH[c.toLowerCase()] || c)
    .join('、');
  if (cat || s) {
    return [
      cat ? `图片被安全系统判定为「${cat}」内容，没有出图` : '图片被安全系统拒绝，没有出图',
      s ? `（${s}）` : '',
      requestId ? ` · 请求 ID：${requestId}` : '',
    ].filter(Boolean).join('');
  }
  const cleanRaw = String(rawMessage || '')
    .replace(/^请求被内容安全拦截[:：]?\s*/i, '')
    .replace(/^上游内容安全系统拒绝（[^）]*）[:：]?\s*/i, '')
    .trim();
  if (cleanRaw) {
    return `安全系统拒绝了这次请求：${cleanRaw.slice(0, 240)}`;
  }
  return '图片被上游安全系统拒绝，没有出图';
}

/** 上游常见英文原话 → 简明中文摘要 */
export function translateUpstream(text) {
  const t = String(text || '');
  if (!t) return '';
  const rules = [
    [/new_conversation_limited|新建对话.*限流/i, '新建对话频率触发保护'],
    [/Invalid conversation body|conduit_token/i, '上游拒绝了当前模型/思考档请求体'],
    [/Unusual activity|turnstile|cf_chl|Just a moment|Sentinel/i, '网页管线触发上游临时风控'],
    [/auth\/session HTTP (?:401|403)|cookie.*过期|JWT.*过期/i, '网页管线 Cookie 凭据已过期'],
    [/web_pipeline_bug|网页管线代码异常/i, '网页管线内部异常'],
    [/couldn'?t generate this image|unable to generate this image|was flagged by the image safety system|rejected by the image/i,
      '上游图像安全系统判定不合规，没有出图'],
    [/server_is_overloaded|currently overloaded/i, '上游（OpenAI）正在过载'],
    [/system cpu overloaded/i, '中转站服务器 CPU 打满'],
    [/token_revoked|invalidated oauth/i, '中转站授权凭据失效'],
    [/no access to model/i, '当前令牌没有该模型权限'],
    [/fetch failed|HeadersTimeoutError|ETIMEDOUT|ECONNRESET|ECONNREFUSED|socket hang up/i, '与中转站/上游的连接中断或超时'],
  ];
  for (const [re, zh] of rules) if (re.test(t)) return zh;
  return '';
}

const RULES = [
  {
    code: 'new_conversation_limited',
    re: /new_conversation_limited|新建对话.{0,12}限流|短时间.*新开对话/i,
    hint: '为避免触发账号风控，网页管线限制了短时间连续新建对话的频率。请直接在已有对话里继续发消息，或等 1 分钟再新建对话。',
  },
  {
    code: 'web_pipeline_bug',
    re: /web_pipeline_bug|网页管线代码异常/i,
    hint: '这是本站网页管线内部异常（不是你的提示词问题）。请把下方原始详情截图发给管理员排查，期间可先切到「Codex 原生」使用。',
  },
  {
    code: 'webpipe_cookie_expired',
    re: /auth\/session HTTP (?:401|403)|cookie.{0,10}过期|JWT.{0,10}过期|所有号.*不可用/i,
    hint: '网页管线的 ChatGPT 账号 Cookie 可能已过期或失效，需要管理员更新 Cookie；当前可临时切到「Codex 原生」出图。',
  },
  {
    code: 'webpipe_blocked',
    re: /Unusual activity|turnstile|cf_chl|Just a moment|chat-requirements HTTP 403|Sentinel|403-feng-kong/i,
    hint: '网页管线触发了上游临时风控，后台账号池会自动冷却并切换账号。稍等十几秒再试，或临时切到「Codex 原生」。',
  },
  {
    code: 'webpipe_invalid_request',
    re: /Invalid conversation body|conduit_token|422-body-rejected|conversation HTTP 422|prepare HTTP 422/i,
    hint: '上游拒绝了当前模型或思考档组合（HTTP 422）。可以换一个模型/思考档，或新建对话再试。',
  },
  {
    code: 'content_safety',
    re: /moderation_blocked|内容安全|安全系统|内容政策|安全政策|使用政策|判定阶段=|safety system|image safety|flagged by the image|rejected by the image|couldn'?t generate (?:this|the) image|unable to generate (?:this|the) image/i,
    hintFor: (pipeline) => (
      pipeline === 'codex'
        ? '这不是网络故障：Codex 原生通道的内容安全系统拦截了本次请求。可调整描述词或更换参考图再试，也可以切回「网页优先」通道。'
        : '这不是网络故障：网页管线的内容安全系统拦截了本次请求（安全拒画不会自动回退原生通道）。可调整敏感措辞或更换参考图再试，或视情况手动切到「Codex 原生」测试。'
    ),
  },
  {
    code: 'no_image_data',
    re: /没有返回图片|没有返回图片数据|no image data/i,
    hint: '上游本次没有产出图片（偶发空回）。可以直接点「重试」再发一次。',
  },
  {
    code: 'upstream_overloaded',
    re: /server_is_overloaded|currently overloaded/i,
    hint: '上游（OpenAI）当前过载，不是你或中转站的问题。请等十几秒到 1 分钟后再试，避免连续猛点。',
  },
  {
    code: 'relay_cpu',
    re: /system cpu overloaded/i,
    hint: '中转站服务器瞬时 CPU 满载，稍等片刻后点重试即可。',
  },
  {
    code: 'token_revoked',
    re: /token_revoked|invalidated oauth/i,
    hint: '中转站上游授权凭据失效，需要管理员刷新凭据。',
  },
  {
    code: 'no_model_access',
    re: /no access to model/i,
    hint: '当前登录令牌没有该模型权限，请检查中转站后台令牌配置。',
  },
  {
    code: 'network_error',
    re: /fetch failed|HeadersTimeoutError|ETIMEDOUT|ECONNRESET|ECONNREFUSED|socket hang up|UND_ERR_|超时|timeout/i,
    hint: '与中转站或上游之间的网络连接中断/超时（可能是跨境波动或生成耗时过长）。可以直接点「重试」。',
  },
  {
    code: 'bad_request',
    re: /Invalid value|Unsupported value|not supported/i,
    hint: '请求参数不被上游支持，请切换模型或思考档后重试。',
  },
];

export function classifyError(msg = '', { pipeline = 'web' } = {}) {
  const s = String(msg || '');
  for (const r of RULES) {
    if (r.re.test(s)) {
      return {
        code: r.code,
        hint: typeof r.hintFor === 'function' ? r.hintFor(pipeline) : r.hint,
      };
    }
  }
  return {
    code: 'upstream_error',
    hint: '上游返回了一个未归类的错误。可以直接点「重试」试一次；如果反复出现，把下方原始详情发给管理员。',
  };
}
