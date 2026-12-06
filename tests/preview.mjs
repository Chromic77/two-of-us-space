// 仅本地预览用：绕开知乎 OAuth，模拟两个已登录的账号，验证房间同步的前端逻辑。
// 不参与部署，也不影响 server.mjs。
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { createReadStream, mkdtempSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from '../lib/store.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mediaDir = mkdtempSync(path.join(tmpdir(), 'space-preview-'));
const store = createStore(':memory:', { mediaDir });
const people = {
  alice: { key: 'alice', name: '阿黎', avatar: null },
  bob: { key: 'bob', name: '小柏', avatar: null },
};
const port = Number(process.env.PORT || 4180);

function who(request) {
  const cookie = String(request.headers.cookie || '');
  const hit = cookie.split(';').map((s) => s.trim()).find((s) => s.startsWith('preview_user='));
  const id = hit ? decodeURIComponent(hit.split('=')[1]) : 'alice';
  return people[id] || people.alice;
}

function json(response, status, payload) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(payload));
}

async function body(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  try {
    // /?as=bob 或 /?as=alice：切到另一个模拟账号（顺便保留 join 参数）。
    if (url.searchParams.get('as')) {
      const rest = new URLSearchParams();
      for (const [k, v] of url.searchParams) if (k !== 'as') rest.set(k, v);
      const tail = rest.toString() ? '?' + rest.toString() : '';
      response.writeHead(302, {
        'Set-Cookie': `preview_user=${encodeURIComponent(url.searchParams.get('as'))}; Path=/; SameSite=Lax`,
        Location: '/' + tail,
      });
      response.end();
      return;
    }
    if (url.pathname === '/api/space/photo' && request.method === 'POST') {
      const input = await body(request);
      const saved = store.addMedia(who(request), input.dataUrl);
      if (saved.error) return json(response, 400, { ok: false, error: { code: saved.error, message: saved.message } });
      return json(response, 200, { ok: true, ...saved });
    }
    if (url.pathname === '/api/space/photo/remove' && request.method === 'POST') {
      const input = await body(request);
      store.removeMedia(who(request), input.url);
      return json(response, 200, { ok: true });
    }
    if (url.pathname === '/api/space/reset' && request.method === 'POST') {
      return json(response, 200, { ok: true, changed: true, ...store.reset(who(request)) });
    }
    const media = /^\/api\/space\/media\/([A-Za-z0-9_-]{8,64})\/([a-f0-9]{24}\.(?:jpg|png|webp))$/.exec(url.pathname);
    if (media && request.method === 'GET') {
      const file = store.mediaFile(who(request), media[1], media[2]);
      if (!file || file.forbidden) { response.writeHead(404); response.end('not found'); return; }
      response.writeHead(200, { 'Content-Type': file.type, 'Cache-Control': 'no-store' });
      createReadStream(file.path).pipe(response);
      return;
    }
    if (url.pathname === '/api/space/state' && request.method === 'GET') {
      const since = url.searchParams.has('since') ? Number(url.searchParams.get('since')) : null;
      const payload = store.state(who(request), since);
      if (!payload.changed) return json(response, 200, { ok: true, changed: false, rev: payload.rev });
      return json(response, 200, { ok: true, changed: true, ...payload });
    }
    if (url.pathname === '/api/space/state' && request.method === 'PUT') {
      const input = await body(request);
      const result = store.save(who(request), input.baseRev, input.data);
      if (result.error) return json(response, 400, { ok: false, error: result.error });
      if (result.conflict) return json(response, 409, { ok: false, error: { code: 'REV_CONFLICT', message: '冲突' }, ...result.state });
      return json(response, 200, { ok: true, changed: true, ...result.state });
    }
    if (url.pathname === '/api/space/join' && request.method === 'POST') {
      const input = await body(request);
      const result = store.join(who(request), input.code);
      if (result.error) return json(response, 400, { ok: false, error: { code: result.error, message: result.message } });
      return json(response, 200, { ok: true, changed: true, ...result.state });
    }
    if (url.pathname === '/api/oauth/profile') return json(response, 200, { ok: false });
    if (url.pathname !== '/' && request.method === 'GET') {
      response.writeHead(404); response.end('not found'); return;
    }
    if (request.method !== 'GET') { response.writeHead(405); response.end(); return; }

    const html = await readFile(path.join(root, 'public', 'index.html'), 'utf8');
    const nonce = randomBytes(16).toString('base64url');
    const me = who(request);
    const boot = JSON.stringify({ authorized: true, profile: { name: me.name, url: 'https://www.zhihu.com/people/' + me.key, avatarUrl: null }, error: null });
    const page = html
      .replace('<!--ZHIHU_BOOT-->', `<script nonce="${nonce}">window.__ZHIHU__=${boot};</script>`)
      .replace(/<script>/g, `<script nonce="${nonce}">`);
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': `default-src 'self'; img-src 'self' https: data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'`,
    });
    response.end(page);
  } catch (error) {
    json(response, 500, { ok: false, error: { message: error.message } });
  }
});

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`preview: http://127.0.0.1:${port}/   (切换账号: 在控制台 document.cookie='preview_user=bob;path=/' 或访问 /?as=bob)\n`);
});
