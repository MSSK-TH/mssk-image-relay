// 保活代理 v4：流式透传，不缓冲请求体
//
// 链路：客户端 → CF/DMIT → 本进程(3002) → new-api(3001)
//
// v3 → v4 的改动（2026-11-25，修复大请求体上传中途提前回 200 导致断流与吞错）：
//   ① 提前保活定时器改为在 cReq 'end'（客户端请求体完全收齐）之后才开始计时，
//      彻底避免 10MB+ 大对话上传耗时超过 EARLY_MS 时半路强行回 200 OK 导致
//      客户端/反代断连（new-api 报 400 unexpected EOF / socket hang up）
//   ② 默认 EARLY_MS 从 20s 调整为 45s（仍远低于 CF 100s 超时），减少误触发
//   ③ 若提前发过 200 text/event-stream 后上游返回非 200 或非 SSE 响应，
//      改为收集错误体（上限 64KB）并包装成标准 SSE error 事件发回客户端，
//      不再把未加 data: 前缀的裸 JSON 直接灌进 SSE 导致客户端无声卡死
//   ④ 日志区分「上传耗时」与「上游首包耗时」，方便区分上传慢还是上游慢

import http from 'node:http';
import { request as httpRequest } from 'node:http';

const LISTEN_PORT = Number(process.env.PORT || 3002);
const UPSTREAM = { host: '127.0.0.1', port: Number(process.env.UPSTREAM_PORT || 3001) };
const PING_MS = Number(process.env.PING_MS || 10000);
const EARLY_MS = Number(process.env.EARLY_MS || 45000);
const SNIFF_MAX = 16 * 1024;
const ERR_BODY_MAX = 64 * 1024;

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

function buildSseErrorPayload(status, rawText) {
  let parsed = null;
  try { parsed = JSON.parse(rawText); } catch {}
  const inner = (parsed && typeof parsed.error === 'object' && parsed.error) ? parsed.error : null;
  const message =
    (inner && typeof inner.message === 'string' && inner.message) ||
    (parsed && typeof parsed.message === 'string' && parsed.message) ||
    (parsed && typeof parsed.detail === 'string' && parsed.detail) ||
    (rawText && rawText.trim().slice(0, 400)) ||
    `Upstream returned HTTP ${status}`;
  const code =
    (inner && inner.code) ||
    (parsed && parsed.code) ||
    `http_${status}`;
  const type =
    (inner && inner.type) ||
    'upstream_error';
  return {
    type: 'error',
    code,
    message,
    error: { type, code, message, status },
  };
}

const server = http.createServer((cReq, cRes) => {
  const started = Date.now();

  let upReq = null;
  let clientHeadSent = false;
  let earlySent = false;
  let reqEnded = false;
  let reqEndAt = 0;
  let earlyTimer = null;
  let pingTimer = null;
  let lastWrite = Date.now();
  let sent = 0;
  let sniffed = false;
  let upstreamGone = false;
  let streaming = /text\/event-stream/i.test(cReq.headers.accept || '');

  const headers = { ...cReq.headers, host: `${UPSTREAM.host}:${UPSTREAM.port}` };
  delete headers['accept-encoding'];

  function ping() {
    if (Date.now() - lastWrite >= PING_MS - 300) {
      try { cRes.write(': keepalive\n\n'); lastWrite = Date.now(); } catch {}
    }
  }

  function startEarly() {
    if (!reqEnded || !streaming || earlyTimer || clientHeadSent || upstreamGone) return;
    earlyTimer = setTimeout(() => {
      if (clientHeadSent || upstreamGone) return;
      try {
        cRes.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          'connection': 'keep-alive',
          'x-accel-buffering': 'no',
        });
        cRes.flushHeaders?.();
        cRes.write(': waiting for upstream\n\n');
        clientHeadSent = true;
        earlySent = true;
        lastWrite = Date.now();
        if (!pingTimer) pingTimer = setInterval(ping, PING_MS);
        log(`提前保活生效 ${cReq.url}（上传完后上游 ${EARLY_MS}ms 未响应）`);
      } catch {}
    }, EARLY_MS);
  }

  function cleanup() {
    if (earlyTimer) { clearTimeout(earlyTimer); earlyTimer = null; }
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
  }

  upReq = httpRequest(
    { host: UPSTREAM.host, port: UPSTREAM.port, path: cReq.url, method: cReq.method, headers },
    (upRes) => {
      if (earlyTimer) { clearTimeout(earlyTimer); earlyTimer = null; }
      const headAt = Date.now();
      const status = upRes.statusCode || 502;
      const upType = String(upRes.headers['content-type'] || '');
      const isSSE = streaming && upType.includes('text/event-stream');

      // 若已提前发过 200 SSE 头，但上游返回了错误或非 SSE 响应，不能裸灌 JSON，需转成标准 SSE error 事件
      if (earlySent && (status >= 400 || !upType.includes('text/event-stream'))) {
        const chunks = [];
        let errBytes = 0;
        upRes.on('data', (buf) => {
          if (errBytes < ERR_BODY_MAX) {
            const take = buf.subarray(0, ERR_BODY_MAX - errBytes);
            chunks.push(take);
            errBytes += take.length;
          }
        });
        upRes.on('end', () => {
          cleanup();
          const raw = Buffer.concat(chunks).toString('utf8');
          const payload = buildSseErrorPayload(status, raw);
          try {
            if (!cRes.destroyed && !cRes.writableEnded) {
              cRes.write(`event: error\ndata: ${JSON.stringify(payload)}\n\n`);
              cRes.end();
            }
          } catch {}
          const ms = Date.now() - started;
          const upS = (headAt - (reqEndAt || started)) / 1000;
          log(`上游错误转SSE ${cReq.method} ${cReq.url} req=${(sent / 1024).toFixed(0)}KB status=${status} 首包=${upS.toFixed(2)}s 总=${(ms / 1000).toFixed(2)}s msg=${String(payload.message).slice(0, 140)}`);
        });
        upRes.on('error', () => { cleanup(); try { cRes.end(); } catch {} });
        return;
      }

      if (!clientHeadSent) {
        try {
          cRes.writeHead(status, { ...upRes.headers, 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
          cRes.flushHeaders?.();
        } catch {}
        clientHeadSent = true;
        lastWrite = Date.now();
      }
      if (isSSE && !pingTimer) pingTimer = setInterval(ping, PING_MS);

      upRes.on('data', (buf) => {
        lastWrite = Date.now();
        if (cRes.destroyed) return;
        if (!cRes.write(buf)) {
          upRes.pause();
          cRes.once('drain', () => { if (!cRes.destroyed) upRes.resume(); });
        }
      });

      upRes.on('end', () => {
        cleanup();
        try { cRes.end(); } catch {}
        const ms = Date.now() - started;
        const uploadMs = reqEndAt ? Math.max(0, reqEndAt - started) : 0;
        const upS = Math.max(0, headAt - (reqEndAt || started)) / 1000;
        const upInfo = uploadMs >= 500 ? ` 上传=${(uploadMs / 1000).toFixed(2)}s` : '';
        log(`${cReq.method} ${cReq.url} req=${(sent / 1024).toFixed(0)}KB${upInfo} 首包=${upS.toFixed(2)}s 总=${(ms / 1000).toFixed(2)}s ${status}`);
      });

      upRes.on('error', () => { cleanup(); try { cRes.end(); } catch {} });
    },
  );

  upReq.setTimeout(0);

  upReq.on('error', (e) => {
    cleanup();
    upstreamGone = true;
    log(`上游错误 ${cReq.method} ${cReq.url}: ${e.message}`);
    if (!clientHeadSent) {
      try {
        cRes.writeHead(502, { 'content-type': 'application/json' });
        cRes.end('{"error":{"message":"upstream unreachable"}}');
      } catch {}
    } else {
      const payload = buildSseErrorPayload(502, `upstream unreachable: ${e.message}`);
      try { cRes.write(`event: error\ndata: ${JSON.stringify(payload)}\n\n`); cRes.end(); } catch {}
    }
  });

  // 请求体：边收边转发，不缓冲（提前保活严格等到 cReq 'end' 后再启动）
  cReq.on('data', (c) => {
    if (!upstreamGone) sent += c.length;

    if (!sniffed) {
      if (/"stream"\s*:\s*true/.test(c.toString('latin1'))) {
        streaming = true; sniffed = true;
      } else if (sent >= SNIFF_MAX) {
        sniffed = true;
      }
    }

    if (upstreamGone) return;
    if (!upReq.write(c)) {
      cReq.pause();
      upReq.once('drain', () => { if (!cReq.destroyed) cReq.resume(); });
    }
  });

  cReq.on('end', () => {
    reqEnded = true;
    reqEndAt = Date.now();
    if (!upstreamGone) {
      try { upReq.end(); } catch {}
      startEarly();
    }
  });
  cReq.on('aborted', () => { cleanup(); upstreamGone = true; try { upReq.destroy(); } catch {} });
  cReq.on('error', () => { cleanup(); upstreamGone = true; try { upReq.destroy(); } catch {} });

  cRes.on('close', () => {
    cleanup();
    if (!cRes.writableEnded) { upstreamGone = true; try { upReq.destroy(); } catch {} }
  });
});

server.keepAliveTimeout = 0;
server.headersTimeout = 0;
server.requestTimeout = 0;

server.listen(LISTEN_PORT, '127.0.0.1', () => {
  log(`保活代理 v4 启动: 127.0.0.1:${LISTEN_PORT} → ${UPSTREAM.host}:${UPSTREAM.port}  ping=${PING_MS}ms early=${EARLY_MS}ms 流式透传`);
});

process.on('uncaughtException', (e) => { log('uncaught', e && e.message); });
process.on('unhandledRejection', (e) => { log('unhandled', e && e.message); });
