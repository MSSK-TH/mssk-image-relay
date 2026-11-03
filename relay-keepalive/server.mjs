// 保活代理 v2：解决 Cloudflare 100 秒无数据断连
//
// 链路：客户端 → CF → 本进程(3002) → new-api(3001)
//
// 两段静默都要保护：
//   ① 上游还没返回响应头（上传请求体 + 模型 prefill，大上下文可 60~120 秒）
//   ② 上游已返回响应头，但中间思考很久不发数据
//
//   · ①：若 20 秒还没响应头，就先自己发 200 + SSE 注释，之后上游数据到了原样透传
//   · ②：每 PING_MS 发一个 `: keepalive` 注释
//   · 非流式请求（body 里没有 "stream":true）完全透传，绝不插入内容

import http from 'node:http';
import { request as httpRequest } from 'node:http';

const LISTEN_PORT = Number(process.env.PORT || 3002);
const UPSTREAM = { host: '127.0.0.1', port: Number(process.env.UPSTREAM_PORT || 3001) };
const PING_MS = Number(process.env.PING_MS || 10000);
const EARLY_MS = Number(process.env.EARLY_MS || 20000);

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

function isStreamingRequest(buf) {
  if (!buf || buf.length === 0) return false;
  try { return JSON.parse(buf.toString('utf8')).stream === true; } catch { return /"stream"\s*:\s*true/.test(buf.toString('utf8')); }
}

const server = http.createServer((cReq, cRes) => {
  const chunks = [];
  cReq.on('data', (c) => chunks.push(c));
  cReq.on('end', () => {
    const body = Buffer.concat(chunks);
    const streaming = isStreamingRequest(body);
    const started = Date.now();

    const headers = { ...cReq.headers, host: `${UPSTREAM.host}:${UPSTREAM.port}`, 'content-length': String(body.length) };
    delete headers['accept-encoding'];

    let clientHeadSent = false;
    let earlyTimer = null;
    let pingTimer = null;
    let lastWrite = Date.now();

    const ping = () => {
      if (Date.now() - lastWrite >= PING_MS - 300) {
        try { cRes.write(': keepalive\n\n'); lastWrite = Date.now(); } catch {}
      }
    };

    const upReq = httpRequest(
      { host: UPSTREAM.host, port: UPSTREAM.port, path: cReq.url, method: cReq.method, headers },
      (upRes) => {
        if (earlyTimer) { clearTimeout(earlyTimer); earlyTimer = null; }
        const status = upRes.statusCode || 502;
        const upType = upRes.headers['content-type'] || '';
        const isSSE = streaming && upType.includes('text/event-stream');

        if (!clientHeadSent) {
          cRes.writeHead(status, { ...upRes.headers, 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
          cRes.flushHeaders?.();
          clientHeadSent = true;
          lastWrite = Date.now();
        }

        if (isSSE) {
          pingTimer = setInterval(ping, PING_MS);
        }

        upRes.on('data', (buf) => { lastWrite = Date.now(); try { cRes.write(buf); } catch {} });
        upRes.on('end', () => {
          if (pingTimer) clearInterval(pingTimer);
          try { cRes.end(); } catch {}
          const ms = Date.now() - started;
          if (ms > 15000) log(`${cReq.method} ${cReq.url} → ${status} ${(ms / 1000).toFixed(1)}s`);
        });
        upRes.on('error', () => { if (pingTimer) clearInterval(pingTimer); try { cRes.end(); } catch {} });
      },
    );

    // ① 上游迟迟不返回响应头 → 先发 200 + 保活，避免 CF 断连
    if (streaming) {
      earlyTimer = setTimeout(() => {
        if (!clientHeadSent) {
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
            lastWrite = Date.now();
            pingTimer = setInterval(ping, PING_MS);
            log(`提前保活生效 ${cReq.url}（上游 ${EARLY_MS}ms 未响应）`);
          } catch {}
        }
      }, EARLY_MS);
    }

    upReq.on('error', (e) => {
      if (earlyTimer) clearTimeout(earlyTimer);
      if (pingTimer) clearInterval(pingTimer);
      log(`上游错误 ${cReq.method} ${cReq.url}: ${e.message}`);
      if (!clientHeadSent) {
        cRes.writeHead(502, { 'content-type': 'application/json' });
        cRes.end('{"error":{"message":"upstream unreachable"}}');
      } else {
        try { cRes.write(`event: error\ndata: {"error":{"message":"upstream unreachable"}}\n\n`); cRes.end(); } catch {}
      }
    });

    cRes.on('close', () => {
      if (earlyTimer) clearTimeout(earlyTimer);
      if (pingTimer) clearInterval(pingTimer);
      if (!cRes.writableEnded) upReq.destroy();
    });

    upReq.setTimeout(0);
    upReq.end(body);
  });
});

server.keepAliveTimeout = 0;
server.headersTimeout = 0;
server.requestTimeout = 0;
server.listen(LISTEN_PORT, '127.0.0.1', () => {
  log(`保活代理 v2 启动: 127.0.0.1:${LISTEN_PORT} → ${UPSTREAM.host}:${UPSTREAM.port}  ping=${PING_MS}ms early=${EARLY_MS}ms`);
});
