import http from 'node:http';
import https from 'node:https';
import { randomBytes } from 'node:crypto';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOAuth } from './lib/oauth.mjs';
import { createStore } from './lib/store.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(await readFile(path.join(root, 'hackathon.config.json'), 'utf8'));
const publicDir = path.join(root, 'public');
const dataDir = process.env.DATA_DIR || path.join(root, 'data');
const oauth = createOAuth(config);
const store = createStore(path.join(dataDir, 'space.db'), { mediaDir: path.join(dataDir, 'photos') });
const runtimeHost = process.env.HOST || (process.env.PORT ? '0.0.0.0' : config.host);
const runtimePort = Number(process.env.PORT || config.port);
const types = new Map([['.html', 'text/html; charset=utf-8'], ['.css', 'text/css; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8']]);

function headers(type = 'application/json; charset=utf-8') {
  return {
    'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' https: data:; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  };
}
function json(response, status, payload) { response.writeHead(status, headers()); response.end(JSON.stringify(payload)); }
function redirect(response, location) { response.writeHead(302, { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }); response.end(); }

function readBody(request, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        request.destroy();
        reject(Object.assign(new Error('提交的内容太大了'), { code: 'BODY_TOO_LARGE' }));
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('请求内容不是合法 JSON'), { code: 'BAD_JSON' })); }
    });
    request.on('error', reject);
  });
}

function statusFor(code) {
  if (code === 'LOGIN_REQUIRED') return 401;
  if (code === 'ROOM_NOT_FOUND') return 404;
  if (code === 'ROOM_FULL') return 409;
  return 400;
}

function fail(response, code, message) {
  json(response, statusFor(code), { ok: false, error: { code, message } });
}

// 应用页是单文件 HTML（内联脚本 + 内联样式），用 nonce 放行内联脚本、放开内联样式，其余限制保持不变。
function pageHeaders(nonce) {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': `default-src 'self'; img-src 'self' https: data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'`,
  };
}

async function appPage(request, response) {
  const status = await oauth.status(request, response);
  const html = await readFile(path.join(publicDir, 'index.html'), 'utf8');
  const nonce = randomBytes(16).toString('base64url');
  const boot = JSON.stringify({
    authorized: Boolean(status.authorized),
    profile: status.profile || null,
    error: status.error || null,
  }).replace(/</g, '\\u003c');
  const body = html
    .replace('<!--ZHIHU_BOOT-->', `<script nonce="${nonce}">window.__ZHIHU__=${boot};</script>`)
    .replace(/<script>/g, `<script nonce="${nonce}">`);
  response.writeHead(200, pageHeaders(nonce));
  response.end(body);
}

const handler = async (request, response) => {
  const url = new URL(request.url, `http://${config.host}:${config.port}`);
  try {
    if (request.method === 'GET' && url.pathname === '/api/health') return json(response, 200, { ok: true, project: config.projectName, oauthEnabled: true });
    if (request.method === 'GET' && url.pathname === '/api/oauth/status') return json(response, 200, { ok: true, ...(await oauth.status(request, response)) });
    if (request.method === 'GET' && url.pathname === '/api/oauth/start') {
      try { return redirect(response, await oauth.start(request, response)); }
      catch (error) { oauth.record(request, response, error); return redirect(response, '/?oauth=error'); }
    }
    if (request.method === 'GET' && url.pathname === '/auth/callback') {
      try { await oauth.callback(request, response, url); return redirect(response, '/?oauth=success'); }
      catch (error) { oauth.record(request, response, error); return redirect(response, '/?oauth=error'); }
    }
    if (request.method === 'POST' && url.pathname === '/api/oauth/run-all') return json(response, 200, { ok: true, results: await oauth.runAll(request, response) });
    if (request.method === 'POST' && url.pathname === '/api/zhihu/feed') return json(response, 200, { ok: true, groups: await oauth.feed(request, response) });

    // 房间数据：整份 state 存在 SQLite 的一行里，按成员身份归属。
    // 相片先落盘，state 里只留 URL，避免每次轮询都背几 MB 的 base64。
    if (url.pathname.startsWith('/api/space/')) {
      const who = oauth.identity(request, response);
      if (!who) return fail(response, 'LOGIN_REQUIRED', '请先用知乎账号登录');

      // 图片读取：只有同一个房间的成员能拿到自己的照片。
      const media = /^\/api\/space\/media\/([A-Za-z0-9_-]{8,64})\/([a-f0-9]{24}\.(?:jpg|png|webp))$/.exec(url.pathname);
      if (request.method === 'GET' && media) {
        const file = store.mediaFile(who, media[1], media[2]);
        if (!file || file.forbidden) return fail(response, 'NOT_FOUND', '这张照片不在这个房间里');
        response.writeHead(200, {
          'Content-Type': file.type,
          'Content-Length': file.size,
          'Cache-Control': 'private, max-age=31536000, immutable',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        });
        createReadStream(file.path).pipe(response);
        return undefined;
      }

      if (request.method === 'POST' && url.pathname === '/api/space/photo') {
        const body = await readBody(request, 12 * 1024 * 1024);
        const saved = store.addMedia(who, body.dataUrl);
        if (saved.error) return fail(response, saved.error, saved.message);
        return json(response, 200, { ok: true, id: saved.id, url: saved.url, bytes: saved.bytes });
      }
      if (request.method === 'POST' && url.pathname === '/api/space/photo/remove') {
        const body = await readBody(request);
        store.removeMedia(who, body.url);
        return json(response, 200, { ok: true });
      }
      if (request.method === 'POST' && url.pathname === '/api/space/reset') {
        const fresh = store.reset(who);
        return json(response, 200, { ok: true, changed: true, ...fresh });
      }
      if (request.method === 'GET' && url.pathname === '/api/space/state') {
        const since = url.searchParams.has('since') ? Number(url.searchParams.get('since')) : null;
        const payload = store.state(who, since);
        if (!payload.changed) return json(response, 200, { ok: true, changed: false, rev: payload.rev });
        return json(response, 200, { ok: true, changed: true, ...payload });
      }
      if (request.method === 'POST' && url.pathname === '/api/space/join') {
        const body = await readBody(request);
        const result = store.join(who, body.code);
        if (result.error) return fail(response, result.error, result.message);
        return json(response, 200, { ok: true, changed: true, ...result.state });
      }
      if (request.method === 'PUT' && url.pathname === '/api/space/state') {
        const body = await readBody(request);
        const result = store.save(who, body.baseRev, body.data);
        if (result.error) return fail(response, result.error, result.message);
        if (result.conflict) {
          return json(response, 409, {
            ok: false,
            error: { code: 'REV_CONFLICT', message: '对方刚更新了内容，已换成最新版本。' },
            ...result.state,
          });
        }
        return json(response, 200, { ok: true, changed: true, ...result.state });
      }
      return fail(response, 'METHOD_NOT_ALLOWED', '不支持的请求方法');
    }
    if (request.method === 'GET' && url.pathname === '/api/oauth/profile') return json(response, 200, { ok: true, profile: await oauth.profile(request, response) });
    if (request.method === 'POST' && url.pathname === '/api/oauth/logout') { oauth.logout(request, response); return json(response, 200, { ok: true }); }
    if (request.method !== 'GET') return json(response, 405, { ok: false, error: { message: '不支持的请求方法' } });
    if (url.pathname === '/') return appPage(request, response);
    const requested = url.pathname;
    const filePath = path.join(publicDir, path.normalize(requested));
    if (!filePath.startsWith(publicDir) || !existsSync(filePath)) return json(response, 404, { ok: false, error: { message: '页面不存在' } });
    response.writeHead(200, headers(types.get(path.extname(filePath)) || 'application/octet-stream'));
    response.end(await readFile(filePath));
  } catch (error) {
    const code = String(error.code || 'REQUEST_FAILED');
    const status = code === 'LOGIN_REQUIRED' ? 401 : code === 'BODY_TOO_LARGE' ? 413 : 400;
    json(response, status, { ok: false, error: { code, message: String(error.message || '请求失败') } });
  }
};

const server = (process.env.HTTPS_CERT && process.env.HTTPS_KEY)
  ? https.createServer({ cert: readFileSync(process.env.HTTPS_CERT), key: readFileSync(process.env.HTTPS_KEY) }, handler)
  : http.createServer(handler);

server.listen(runtimePort, runtimeHost, () => process.stdout.write(`${config.projectName}: ${process.env.HTTPS_CERT ? 'https' : 'http'}://${runtimeHost}:${runtimePort}/\n`));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
