import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, writeFileSync, rmSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

// 房间码去掉 0/O/1/I 这类容易看错的字符，方便口头念给对方。
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_STATE_BYTES = 512 * 1024;
const MAX_MEMBERS = 2;
const LIST_LIMITS = { messages: 500, todos: 300, approvals: 200, reading: 200 };
const MAX_MEDIA_BYTES = 8 * 1024 * 1024;
const MEDIA_ROOM = /^[A-Za-z0-9_-]{8,64}$/;
const MEDIA_FILE = /^[a-f0-9]{24}\.(jpg|png|webp)$/;
const MEDIA_PATH = /^\/api\/space\/media\/([A-Za-z0-9_-]{8,64})\/([a-f0-9]{24}\.(?:jpg|png|webp))$/;
const IMAGE_TYPES = new Map([['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/webp', 'webp']]);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function makeCode() {
  const bytes = randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i += 1) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}

function makeRoomId() {
  return randomBytes(12).toString('base64url');
}

function plainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function str(value, max = 400) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function dateOr(value, fallback = null) {
  return DATE_RE.test(value || '') ? value : fallback;
}

function num(value, fallback = 0, min = 0, max = 1e15) {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

function role(value) {
  return value === 'ta' ? 'ta' : 'me';
}

// 只接受本服务自己发出去的图片地址，避免被塞进外链或 data: 的超大 base64。
function mediaUrl(value) {
  return typeof value === 'string' && MEDIA_PATH.test(value) ? value : '';
}

function decodeImage(dataUrl) {
  if (typeof dataUrl !== 'string' || dataUrl.length > MAX_MEDIA_BYTES * 2) return null;
  const matched = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl);
  if (!matched) return null;
  const buffer = Buffer.from(matched[2], 'base64');
  if (!buffer.length || buffer.length > MAX_MEDIA_BYTES) return null;
  return { type: matched[1], ext: IMAGE_TYPES.get(matched[1]), buffer };
}

// 服务端只接受白名单字段，并且截断长度。
// 相片和申请附图先落到磁盘（mediaDir），state 里只留 URL，
// 否则整份 state 会被 base64 撑爆，每个轮询请求都要背上几 MB。
function sanitizeState(input) {
  const source = plainObject(input);
  const out = {};

  for (const key of ['messages', 'todos', 'approvals', 'reading']) {
    out[key] = Array.isArray(source[key]) ? source[key] : [];
  }

  out.messages = out.messages
    .filter((m) => m && typeof m === 'object')
    .slice(-LIST_LIMITS.messages)
    .map((m) => ({
      id: str(m.id, 64) || randomBytes(8).toString('hex'),
      author: role(m.author),
      text: str(m.text, 2000),
      createdAt: num(m.createdAt, Date.now()),
      replyTo: m.replyTo ? str(m.replyTo, 64) : null,
    }))
    .filter((m) => m.text.trim());

  out.todos = out.todos
    .filter((t) => t && typeof t === 'object' && str(t.text, 200).trim())
    .slice(-LIST_LIMITS.todos)
    .map((t) => ({
      id: str(t.id, 64) || randomBytes(8).toString('hex'),
      text: str(t.text, 200),
      done: Boolean(t.done),
      owner: role(t.owner),
      createdAt: num(t.createdAt, Date.now()),
      doneAt: Number.isFinite(t.doneAt) ? t.doneAt : null,
    }));

  out.photos = (Array.isArray(source.photos) ? source.photos : [])
    .filter((p) => p && typeof p === 'object' && mediaUrl(p.src))
    .slice(-300)
    .map((p) => ({
      id: str(p.id, 64) || randomBytes(8).toString('hex'),
      src: mediaUrl(p.src),
      note: str(p.note, 200),
      date: dateOr(p.date),
      createdAt: num(p.createdAt, Date.now()),
      by: role(p.by),
    }));

  out.approvals = out.approvals
    .filter((a) => a && typeof a === 'object' && str(a.title, 80).trim())
    .slice(-LIST_LIMITS.approvals)
    .map((a) => ({
      id: str(a.id, 64) || randomBytes(8).toString('hex'),
      from: role(a.from),
      title: str(a.title, 80),
      reason: str(a.reason, 600),
      images: (Array.isArray(a.images) ? a.images : []).map(mediaUrl).filter(Boolean).slice(0, 3),
      status: ['pending', 'approved', 'rejected'].includes(a.status) ? a.status : 'pending',
      decidedAt: Number.isFinite(a.decidedAt) ? a.decidedAt : null,
      note: str(a.note, 300),
      createdAt: num(a.createdAt, Date.now()),
    }));

  out.reading = out.reading
    .filter((r) => r && typeof r === 'object' && (r.title || r.url))
    .slice(-LIST_LIMITS.reading)
    .map((r) => ({
      title: str(r.title, 300),
      url: /^https?:\/\//.test(r.url || '') ? str(r.url, 600) : '',
      from: str(r.from, 80),
      addedAt: num(r.addedAt, Date.now()),
    }));

  const couple = plainObject(source.couple);
  out.couple = {
    startDate: dateOr(couple.startDate),
    meName: str(couple.meName, 40),
    taName: str(couple.taName, 40),
  };

  // 自定义纪念日：在一起的那天由 couple.startDate 表示，这里放生日、第一次旅行这类。
  out.events = (Array.isArray(source.events) ? source.events : [])
    .filter((e) => e && typeof e === 'object' && str(e.title, 60).trim() && dateOr(e.date))
    .slice(-60)
    .map((e) => ({
      id: str(e.id, 64) || randomBytes(8).toString('hex'),
      title: str(e.title, 60),
      date: dateOr(e.date),
      repeat: ['year', 'month', 'once'].includes(e.repeat) ? e.repeat : 'year',
      note: str(e.note, 300),
      by: role(e.by),
      createdAt: num(e.createdAt, Date.now()),
    }));

  const pet = plainObject(source.pet);
  out.pet = {
    name: str(pet.name, 20),
    points: Math.round(num(pet.points, 0, 0, 1e7)),
    owned: Array.isArray(pet.owned) ? pet.owned.slice(0, 100).map((x) => str(x, 40)) : [],
    placed: plainObject(pet.placed),
    earn: plainObject(pet.earn),
    affection: Math.round(num(pet.affection, 0, 0, 100)),
    lastFedAt: num(pet.lastFedAt, 0),
    lastPlayedAt: num(pet.lastPlayedAt, 0),
  };

  const period = plainObject(source.period);
  out.period = {
    shareLevel: [0, 1, 2, 3].includes(period.shareLevel) ? period.shareLevel : 1,
    records: (Array.isArray(period.records) ? period.records : [])
      .filter((r) => r && typeof r === 'object' && dateOr(r.startDate))
      .slice(-120)
      .map((r) => ({
        id: str(r.id, 64) || randomBytes(8).toString('hex'),
        startDate: dateOr(r.startDate),
        endDate: dateOr(r.endDate, dateOr(r.startDate)),
        symptoms: (Array.isArray(r.symptoms) ? r.symptoms : []).slice(0, 8).map((s) => str(s, 20)),
        note: str(r.note, 300),
        shared: r.shared !== false,
      })),
  };

  out.version = 2;
  return out;
}

export function createStore(file, options = {}) {
  if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
  const mediaDir = options.mediaDir ? path.resolve(options.mediaDir) : null;
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS rooms (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      data TEXT,
      rev INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS members (
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      user_key TEXT NOT NULL,
      role TEXT NOT NULL,
      name TEXT,
      avatar TEXT,
      joined_at INTEGER NOT NULL,
      PRIMARY KEY (room_id, user_key)
    );
    CREATE INDEX IF NOT EXISTS members_user ON members(user_key);
  `);

  const q = {
    roomByMember: db.prepare('SELECT r.* FROM rooms r JOIN members m ON m.room_id = r.id WHERE m.user_key = ?'),
    roomByCode: db.prepare('SELECT * FROM rooms WHERE code = ?'),
    roomById: db.prepare('SELECT * FROM rooms WHERE id = ?'),
    members: db.prepare('SELECT * FROM members WHERE room_id = ? ORDER BY joined_at ASC'),
    member: db.prepare('SELECT * FROM members WHERE room_id = ? AND user_key = ?'),
    insertRoom: db.prepare('INSERT INTO rooms (id, code, data, rev, created_at, updated_at) VALUES (?, ?, NULL, 0, ?, ?)'),
    insertMember: db.prepare('INSERT INTO members (room_id, user_key, role, name, avatar, joined_at) VALUES (?, ?, ?, ?, ?, ?)'),
    touchMember: db.prepare('UPDATE members SET name = ?, avatar = ? WHERE room_id = ? AND user_key = ?'),
    deleteMember: db.prepare('DELETE FROM members WHERE room_id = ? AND user_key = ?'),
    writeState: db.prepare('UPDATE rooms SET data = ?, rev = rev + 1, updated_at = ? WHERE id = ? AND rev = ?'),
    resetState: db.prepare('UPDATE rooms SET data = NULL, rev = rev + 1, updated_at = ? WHERE id = ?'),
  };

  function shapeRoom(room, userKey) {
    const members = q.members.all(room.id);
    const mine = members.find((m) => m.user_key === userKey);
    let data = null;
    if (room.data) {
      try { data = JSON.parse(room.data); } catch { data = null; }
    }
    return {
      room: { id: room.id, code: room.code, createdAt: room.created_at },
      rev: room.rev,
      updatedAt: room.updated_at,
      data,
      me: mine ? { role: mine.role, name: mine.name, avatar: mine.avatar, userKey } : null,
      members: members.map((m) => ({ role: m.role, name: m.name, avatar: m.avatar })),
    };
  }

  function touch(room, user) {
    const mine = q.member.get(room.id, user.key);
    if (mine && (mine.name !== user.name || mine.avatar !== user.avatar)) {
      q.touchMember.run(user.name, user.avatar, room.id, user.key);
    }
  }

  function createRoom(user) {
    const now = Date.now();
    let code = makeCode();
    for (let i = 0; i < 8 && q.roomByCode.get(code); i += 1) code = makeCode();
    const id = makeRoomId();
    q.insertRoom.run(id, code, now, now);
    q.insertMember.run(id, user.key, 'me', user.name, user.avatar, now);
    return q.roomById.get(id);
  }

  // 找到我所在的房间；第一次来就开一间，房间本身是空的。
  function roomFor(user, create = true) {
    const existing = q.roomByMember.get(user.key);
    if (existing) { touch(existing, user); return existing; }
    if (!create) return null;
    return createRoom(user);
  }

  function state(user, since) {
    const room = roomFor(user);
    const payload = shapeRoom(room, user.key);
    const changed = since === null || since === undefined ? true : Number(since) !== room.rev;
    return { ...payload, changed };
  }

  // 换房间：旧房间的成员记录删掉，数据留在原房间。
  function join(user, code) {
    const wanted = q.roomByCode.get(String(code || '').trim().toUpperCase());
    if (!wanted) return { error: 'ROOM_NOT_FOUND', message: '没有找到这个房间码，再核对一下。' };
    const current = q.roomByMember.get(user.key);
    if (current && current.id === wanted.id) {
      touch(wanted, user);
      return { state: shapeRoom(wanted, user.key) };
    }
    const members = q.members.all(wanted.id);
    if (members.length >= MAX_MEMBERS && !members.some((m) => m.user_key === user.key)) {
      return { error: 'ROOM_FULL', message: '这个房间已经住满两个人了。' };
    }
    const now = Date.now();
    const nextRole = members.some((m) => m.role === 'me') ? 'ta' : 'me';
    if (current) q.deleteMember.run(current.id, user.key);
    q.insertMember.run(wanted.id, user.key, nextRole, user.name, user.avatar, now);
    return { state: shapeRoom(q.roomById.get(wanted.id), user.key) };
  }

  function save(user, baseRev, incoming) {
    const room = roomFor(user);
    const data = sanitizeState(incoming);
    const text = JSON.stringify(data);
    if (Buffer.byteLength(text) > MAX_STATE_BYTES) {
      return { error: 'STATE_TOO_LARGE', message: '这个房间的内容太大了，先删掉一些再保存。' };
    }
    const now = Date.now();
    const result = q.writeState.run(text, now, room.id, Number(baseRev));
    const fresh = q.roomById.get(room.id);
    if (result.changes === 0) {
      // 别人在这期间写过了：把最新的给回去，让前端整体换成服务器版本。
      return { conflict: true, state: shapeRoom(fresh, user.key) };
    }
    return { state: shapeRoom(fresh, user.key) };
  }

  // 重新开始：清空房间内容，房间码和成员都留着，对方不用重新加入。
  function reset(user) {
    const room = roomFor(user);
    q.resetState.run(Date.now(), room.id);
    if (mediaDir) rmSync(path.join(mediaDir, room.id), { recursive: true, force: true });
    return shapeRoom(q.roomById.get(room.id), user.key);
  }

  function addMedia(user, dataUrl) {
    if (!mediaDir) return { error: 'MEDIA_DISABLED', message: '这台服务器没有配置图片存储' };
    const image = decodeImage(dataUrl);
    if (!image) return { error: 'BAD_IMAGE', message: '这张图片的格式不支持，换 JPG 或 PNG 试试' };
    const room = roomFor(user);
    const dir = path.join(mediaDir, room.id);
    mkdirSync(dir, { recursive: true });
    const name = randomBytes(12).toString('hex') + '.' + image.ext;
    writeFileSync(path.join(dir, name), image.buffer);
    return { id: name.replace(/\.[a-z]+$/, ''), url: `/api/space/media/${room.id}/${name}`, bytes: image.buffer.length };
  }

  function mediaFile(user, roomId, name) {
    if (!mediaDir || !MEDIA_ROOM.test(roomId) || !MEDIA_FILE.test(name)) return null;
    if (!q.member.get(roomId, user.key)) return { forbidden: true };
    const target = path.resolve(mediaDir, roomId, name);
    if (!target.startsWith(mediaDir + path.sep) || !existsSync(target)) return null;
    return { path: target, size: statSync(target).size, type: name.endsWith('.png') ? 'image/png' : name.endsWith('.webp') ? 'image/webp' : 'image/jpeg' };
  }

  function removeMedia(user, url) {
    if (!mediaDir) return false;
    const matched = MEDIA_PATH.exec(String(url || ''));
    if (!matched) return false;
    const [, roomId, name] = matched;
    if (!q.member.get(roomId, user.key)) return false;
    rmSync(path.join(mediaDir, roomId, name), { force: true });
    return true;
  }

  return { state, join, save, reset, addMedia, mediaFile, removeMedia };
}

export const limits = { MAX_STATE_BYTES, MAX_MEMBERS, MAX_MEDIA_BYTES };
