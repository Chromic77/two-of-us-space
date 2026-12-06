import { execFile } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const userInterfaces = [
  ['contents', '我的创作', '/api/v1/user/contents'],
  ['followees', '我的关注', '/api/v1/user/followees'],
  ['favlists', '收藏夹', '/api/v1/user/favlists'],
  ['favlist_contents', '收藏内容', '/api/v1/user/favlist_contents'],
  ['collections', '近期收藏', '/api/v1/user/collections'],
].map(([id, name, endpoint]) => ({ id, name, endpoint }));

function keychain(service, account) {
  // 只有 macOS 有 security 命令；Windows/Linux 上凭证一律走环境变量或平台 Secret。
  if (process.platform !== 'darwin') return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile('/usr/bin/security', ['find-generic-password', '-s', service, '-a', account, '-w'], (error, stdout) => {
      resolve(!error ? stdout.toString().trim() : null);
    });
  });
}

// 用 Node 内置 fetch 代替 curl，Windows/Linux/容器里行为一致，也不依赖外部二进制。
async function requestJson({ method, url, headers = {}, body = null, timeout = 30000 }) {
  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
    });
  } catch (error) {
    const reason = error?.name === 'TimeoutError'
      ? '请求超时'
      : String(error?.cause?.code || error?.message || 'unknown');
    throw Object.assign(new Error(`网络请求失败：${reason}`), { code: 'NETWORK_ERROR' });
  }
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('知乎开放平台返回了无法解析的响应');
  }
}

function safe(value) {
  if (!value || /[\r\n"\\]/.test(value)) throw new Error('凭证格式无效');
  return value;
}

// 知乎用户接口按「每秒请求数」限流，串行调用也要留间隔；被拒时退避重试一次。
const RATE_GAP_MS = 400;
const RATE_RETRY_MS = 1200;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isRateLimited(message) {
  return /limit exceeded|too many requests|rate limit|429/i.test(String(message || ''));
}

async function fetchWithRetry(definition, query, accessSecret, token) {
  const url = `https://developer.zhihu.com${definition.endpoint}?${new URLSearchParams(query)}`;
  const headers = userRequestHeaders(accessSecret, token);
  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await requestJson({ method: 'GET', url, headers });
    } catch (error) {
      lastError = error;
      if (!isRateLimited(error.message)) throw error;
      await sleep(RATE_RETRY_MS * (attempt + 1));
    }
  }
  throw lastError;
}

function payloadError(payload, fallback) {
  const data = payload?.data ?? payload?.Data;
  const message = typeof data === 'string' ? data : data?.message || payload?.message || payload?.Message || fallback;
  const error = new Error(String(message).slice(0, 200));
  error.code = payload?.code ?? payload?.Code ?? 'OAUTH_FAILED';
  return error;
}

function cookieId(request) {
  const value = (request.headers.cookie || '').split(';').map((item) => item.trim()).find((item) => item.startsWith('zhihu_hackathon_session='));
  return value ? decodeURIComponent(value.slice(value.indexOf('=') + 1)) : null;
}

function equal(left, right) {
  const a = Buffer.from(String(left || ''));
  const b = Buffer.from(String(right || ''));
  return a.length === b.length && timingSafeEqual(a, b);
}

function firstItem(payload) {
  return Array.isArray(payload?.Data?.Items) ? payload.Data.Items[0] || null : null;
}

function itemList(payload) {
  return Array.isArray(payload?.Data?.Items) ? payload.Data.Items : [];
}

// 知乎各接口的包裹层不统一：data / Data / data.user / data.data 都见过。
function unwrapProfile(payload) {
  let node = payload?.data ?? payload?.Data ?? payload ?? null;
  for (let depth = 0; depth < 3 && node && typeof node === 'object'; depth += 1) {
    if (node.name || node.Name || node.Fullname || node.fullname) return node;
    if (Array.isArray(node) && node[0] && typeof node[0] === 'object') return node[0];
    node = node.user || node.User || node.data || node.Data || node.profile || null;
  }
  return null;
}

function shapeProfile(source) {
  return {
    name: source.name || source.Name || source.Fullname || source.fullname || null,
    avatarUrl: source.avatar_url || source.AvatarUrl || source.avatarUrl || null,
    headline: source.headline || source.Headline || source.description || null,
    url: source.url || source.Url || null,
  };
}

function userRequestHeaders(accessSecret, oauthToken) {
  return {
    Authorization: `Bearer ${safe(accessSecret)}`,
    'X-OAuth-Token': safe(oauthToken),
    'X-Request-Timestamp': String(Math.floor(Date.now() / 1000)),
    'Content-Type': 'application/json',
  };
}

export function createOAuth(config) {
  const sessions = new Map();
  const oauthConfig = config.oauth;

  function session(request, response) {
    let id = cookieId(request);
    let current = id ? sessions.get(id) : null;
    if (!current) {
      id = randomBytes(24).toString('base64url');
      current = { id, state: null, token: null, expiresAt: null, profile: null, stateVerified: null, error: null };
      sessions.set(id, current);
      response.setHeader('Set-Cookie', `zhihu_hackathon_session=${id}; HttpOnly; SameSite=Lax; Path=/; Max-Age=28800`);
    }
    return current;
  }

  async function credentials() {
    const [appKey, accessSecret] = await Promise.all([
      process.env.ZHIHU_OAUTH_APP_KEY || keychain(oauthConfig.credentialService, oauthConfig.credentialAccount),
      process.env.ZHIHU_ACCESS_SECRET || keychain('zhihu-cli', 'access-secret'),
    ]);
    return { appKey, accessSecret };
  }

  async function status(request, response) {
    const current = session(request, response);
    const creds = await credentials();
    if (current.expiresAt && current.expiresAt <= Date.now()) {
      current.token = null;
      current.profile = null;
      current.error = { code: 'TOKEN_EXPIRED', message: '授权已过期，请重新连接。' };
    }
    return {
      configured: Boolean(creds.appKey && creds.accessSecret && oauthConfig.redirectUri),
      callbackConfigured: Boolean(oauthConfig.redirectUri),
      authorized: Boolean(current.token),
      appId: oauthConfig.appId,
      redirectUri: oauthConfig.redirectUri,
      profile: current.profile,
      stateVerified: current.stateVerified,
      expiresAt: current.expiresAt ? new Date(current.expiresAt).toISOString() : null,
      error: current.error,
      interfaces: userInterfaces,
    };
  }

  async function start(request, response) {
    const current = session(request, response);
    if (!oauthConfig.redirectUri) {
      throw Object.assign(new Error('本地地址无法完成知乎登录。请先部署应用并配置公网回调地址。'), { code: 'DEPLOYMENT_REQUIRED' });
    }
    const { appKey } = await credentials();
    if (!appKey) throw Object.assign(new Error('OAuth app_key 尚未配置'), { code: 'APP_KEY_REQUIRED' });
    current.state = randomBytes(24).toString('base64url');
    current.error = null;
    const url = new URL('https://openapi.zhihu.com/authorize');
    url.searchParams.set('redirect_uri', oauthConfig.redirectUri);
    url.searchParams.set('app_id', oauthConfig.appId);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('state', current.state);
    return url.toString();
  }

  async function callback(request, response, url) {
    const current = session(request, response);
    const code = url.searchParams.get('authorization_code') || url.searchParams.get('code');
    const returnedState = url.searchParams.get('state');
    if (!code) throw Object.assign(new Error('回调缺少 authorization_code'), { code: 'CODE_MISSING' });
    if (returnedState && !equal(returnedState, current.state)) {
      throw Object.assign(new Error('state 校验失败'), { code: 'STATE_MISMATCH' });
    }
    const { appKey, accessSecret } = await credentials();
    if (!appKey || !accessSecret) throw new Error('后端凭证配置不完整');
    const form = new URLSearchParams({
      app_id: oauthConfig.appId,
      app_key: safe(appKey),
      grant_type: 'authorization_code',
      redirect_uri: oauthConfig.redirectUri,
      code: safe(code),
    }).toString();
    const payload = await requestJson({
      method: 'POST',
      url: 'https://openapi.zhihu.com/access_token',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
      timeout: 20000,
    });
    const token = payload?.access_token || payload?.data?.access_token || payload?.Data?.access_token;
    if (!token) throw payloadError(payload, '未获得 OAuth access token');
    const expiresIn = Number(payload?.expires_in ?? payload?.data?.expires_in ?? payload?.Data?.expires_in);
    current.token = token;
    current.expiresAt = Number.isFinite(expiresIn) ? Date.now() + expiresIn * 1000 : null;
    current.stateVerified = Boolean(returnedState);
    current.state = null;
    current.error = null;

    try {
      current.profile = await fetchProfile(accessSecret, token);
    } catch (error) {
      current.profile = null;
      console.warn('[oauth] 读取知乎用户信息失败:', error.message);
    }
  }

  async function fetchProfile(accessSecret, token) {
    // 知乎不同接口对凭证位置的要求不一样：
    // developer.zhihu.com/api/v1/* 认 accessSecret + X-OAuth-Token，
    // openapi.zhihu.com/user 更可能只认 OAuth token 自己的 Bearer。逐个试。
    const candidates = [
      { label: 'openapi bearer', url: 'https://openapi.zhihu.com/user', headers: { Authorization: `Bearer ${safe(token)}`, 'Content-Type': 'application/json' } },
      { label: 'openapi bearer+ts', url: 'https://openapi.zhihu.com/user', headers: { Authorization: `Bearer ${safe(token)}`, 'X-Request-Timestamp': String(Math.floor(Date.now() / 1000)), 'Content-Type': 'application/json' } },
      { label: 'openapi secret+token', url: 'https://openapi.zhihu.com/user', headers: userRequestHeaders(accessSecret, token) },
      { label: 'openapi query', url: `https://openapi.zhihu.com/user?access_token=${encodeURIComponent(safe(token))}`, headers: { 'Content-Type': 'application/json' } },
    ];
    for (const candidate of candidates) {
      try {
        const payload = await requestJson({ method: 'GET', url: candidate.url, headers: candidate.headers });
        const source = unwrapProfile(payload);
        if (source) {
          const shaped = shapeProfile(source);
          if (shaped.name) return shaped;
        }
        console.warn('[oauth] profile 候选返回不可用:', candidate.label, JSON.stringify(payload).slice(0, 200));
      } catch (error) {
        console.warn('[oauth] profile 候选请求失败:', candidate.label, error.message);
      }
    }
    throw new Error('用户信息为空');
  }

  // 授权时没拿到昵称头像的，前端可以再要一次。
  async function profile(request, response) {
    const current = session(request, response);
    if (!current.token) throw Object.assign(new Error('请先完成知乎账号授权'), { code: 'LOGIN_REQUIRED' });
    const { accessSecret } = await credentials();
    if (!accessSecret) throw new Error('开放平台 Access Secret 未配置');
    if (!current.profile) current.profile = await fetchProfile(accessSecret, current.token);
    return current.profile;
  }

  async function runAll(request, response) {
    const current = session(request, response);
    if (!current.token) throw Object.assign(new Error('请先完成知乎账号授权'), { code: 'LOGIN_REQUIRED' });
    const { accessSecret } = await credentials();
    if (!accessSecret) throw new Error('开放平台 Access Secret 未配置');
    const context = {};
    const results = [];
    for (const definition of userInterfaces) {
      let query = { Limit: '1' };
      if (definition.id === 'contents') query = { ...query, ContentType: 'all', Offset: '0', SortField: 'ts', SortOrder: 'desc' };
      if (definition.id === 'followees') query.Offset = '0';
      if (definition.id === 'favlist_contents') {
        if (!context.favlistToken) {
          results.push({ ...definition, status: 'empty', item: null, message: '账号没有可用于测试的收藏夹。' });
          continue;
        }
        query = { ...query, FavlistUrlToken: String(context.favlistToken), Offset: '0' };
      }
      try {
        const payload = await fetchWithRetry(definition, query, accessSecret, current.token);
        if (payload?.Code !== 0) throw payloadError(payload, '用户数据接口失败');
        const item = firstItem(payload);
        if (definition.id === 'favlists' && item?.UrlToken) context.favlistToken = item.UrlToken;
        results.push({ ...definition, status: item ? 'success' : 'empty', item, message: item ? null : '接口成功但没有数据。' });
      } catch (error) {
        results.push({ ...definition, status: 'error', item: null, message: error.message });
      }
      // 知乎用户接口有「每秒请求数」限流，逐条之间留出间隔，避免连续调用被拒。
      if (definition !== userInterfaces[userInterfaces.length - 1]) await sleep(RATE_GAP_MS);
    }
    return results;
  }

  // 应用内「知乎」页用：一次取多条的创作 / 关注 / 收藏，供共读清单挑选。
  async function feed(request, response) {
    const current = session(request, response);
    if (!current.token) throw Object.assign(new Error('请先完成知乎账号授权'), { code: 'LOGIN_REQUIRED' });
    const { accessSecret } = await credentials();
    if (!accessSecret) throw new Error('开放平台 Access Secret 未配置');
    const specs = [
      ['contents', '我在知乎的创作', '/api/v1/user/contents', { Limit: '8', ContentType: 'all', Offset: '0', SortField: 'ts', SortOrder: 'desc' }],
      ['followees', '我关注的人', '/api/v1/user/followees', { Limit: '8', Offset: '0' }],
      ['collections', '近期收藏', '/api/v1/user/collections', { Limit: '8' }],
      ['favlists', '我的收藏夹', '/api/v1/user/favlists', { Limit: '8' }],
    ];
    const groups = [];
    let favlistToken = null;
    for (const [id, name, endpoint, query] of specs) {
      try {
        const payload = await fetchWithRetry({ endpoint }, query, accessSecret, current.token);
        if (payload?.Code !== 0) throw payloadError(payload, `${name}读取失败`);
        const items = itemList(payload);
        if (id === 'favlists' && items[0]?.UrlToken) favlistToken = items[0].UrlToken;
        groups.push({ id, name, items, error: null });
      } catch (error) {
        groups.push({ id, name, items: [], error: error.message });
      }
      await sleep(RATE_GAP_MS);
    }
    if (favlistToken) {
      try {
        const payload = await fetchWithRetry(
          { endpoint: '/api/v1/user/favlist_contents' },
          { Limit: '8', Offset: '0', FavlistUrlToken: String(favlistToken) },
          accessSecret,
          current.token,
        );
        const items = payload?.Code === 0 ? itemList(payload) : [];
        groups.push({ id: 'favlist_contents', name: '收藏夹里的内容', items, error: null });
      } catch (error) {
        groups.push({ id: 'favlist_contents', name: '收藏夹里的内容', items: [], error: error.message });
      }
    }
    return groups;
  }

  function logout(request, response) {
    const current = session(request, response);
    current.token = null; current.expiresAt = null; current.profile = null; current.state = null; current.stateVerified = null; current.error = null;
  }

  // 房间存储用的身份：优先知乎主页里的 url_token，保证同一个人每次都是同一个 key。
  // 昵称头像没取到时退化成 token 摘要，宁可各自独立一点，也不要把两个人合并进一个房间。
  function identity(request, response) {
    const current = session(request, response);
    if (!current.token) return null;
    const profile = current.profile || null;
    const rawUrl = String(profile?.url || '').replace(/[?#].*$/, '').replace(/\/+$/, '');
    const slug = rawUrl ? rawUrl.split('/').pop() : '';
    const fallback = 'sid:' + createHash('sha256').update(current.token).digest('hex').slice(0, 16);
    return {
      key: slug || fallback,
      name: String(profile?.name || '知乎用户').slice(0, 40),
      avatar: profile?.avatarUrl || null,
      authorized: true,
    };
  }

  function record(request, response, error) {
    session(request, response).error = { code: String(error.code || 'OAUTH_FAILED'), message: String(error.message).slice(0, 200) };
  }

  return { status, start, callback, runAll, feed, profile, logout, record, identity, credentials };
}
