import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createStore } from '../lib/store.mjs';

const alice = { key: 'alice', name: '阿黎', avatar: null };
const bob = { key: 'bob', name: '小柏', avatar: null };
const carol = { key: 'carol', name: '阿灿', avatar: null };

const newStore = () => createStore(':memory:', { mediaDir: mkdtempSync(path.join(tmpdir(), 'space-test-')) });

test('第一个进来的人拿到一间空房间，房间码是六位', () => {
  const store = newStore();
  const s = store.state(alice, null);
  assert.equal(s.rev, 0);
  assert.equal(s.data, null);
  assert.equal(s.me.role, 'me');
  assert.match(s.room.code, /^[A-Z2-9]{6}$/);
});

test('保存之后，第二个成员读到同一份内容并且是 TA 的身份', () => {
  const store = newStore();
  const first = store.state(alice, null);
  const saved = store.save(alice, 0, {
    messages: [{ id: 'm1', author: 'me', text: '阳台的花开了', createdAt: 1 }],
  });
  assert.equal(saved.state.rev, 1);
  assert.equal(saved.state.data.messages[0].text, '阳台的花开了');

  const joined = store.join(bob, first.room.code);
  assert.equal(joined.state.me.role, 'ta');
  assert.equal(joined.state.data.messages[0].text, '阳台的花开了');
  assert.equal(joined.state.members.length, 2);
});

test('回信会带上 replyTo，服务端不丢', () => {
  const store = newStore();
  store.state(alice, null);
  store.save(alice, 0, {
    messages: [
      { id: 'm1', author: 'me', text: '第一封', createdAt: 1 },
      { id: 'm2', author: 'ta', text: '回你', createdAt: 2, replyTo: 'm1' },
    ],
  });
  const s = store.state(alice, null);
  assert.equal(s.data.messages[1].replyTo, 'm1');
});

test('相片只接受房间里的图片地址，base64 会被丢掉', () => {
  const store = newStore();
  store.state(alice, null);
  const raw = store.save(alice, 0, {
    photos: [
      { id: 'p1', src: 'data:image/png;base64,xxx' },
      { id: 'p2', src: 'https://example.com/a.jpg' },
    ],
  });
  assert.equal(raw.state.data.photos.length, 0, '外链和 base64 都不收');
});

test('自定义纪念日按白名单保存，坏的日期被过滤', () => {
  const store = newStore();
  store.state(alice, null);
  store.save(alice, 0, {
    events: [
      { id: 'e1', title: 'TA 的生日', date: '1998-04-12', repeat: 'year' },
      { id: 'e2', title: '坏日期', date: '明天' },
    ],
  });
  const s = store.state(alice, null);
  assert.equal(s.data.events.length, 1);
  assert.equal(s.data.events[0].repeat, 'year');
});

test('重置会清空房间内容但保留房间码和成员', () => {
  const store = newStore();
  const room = store.state(alice, null).room;
  store.join(bob, room.code);
  store.save(alice, 0, { messages: [{ id: 'm1', author: 'me', text: '在' }] });
  const fresh = store.reset(alice);
  assert.equal(fresh.data, null);
  assert.equal(fresh.room.code, room.code);
  assert.equal(fresh.members.length, 2);
  assert.equal(fresh.rev, 2);
});

test('房间住满两个人后不再放人进来', () => {
  const store = newStore();
  const code = store.state(alice, null).room.code;
  store.join(bob, code);
  const third = store.join(carol, code);
  assert.equal(third.error, 'ROOM_FULL');
});

test('房间码写错时返回 ROOM_NOT_FOUND', () => {
  const store = newStore();
  store.state(alice, null);
  assert.equal(store.join(bob, 'ZZZZZZ').error, 'ROOM_NOT_FOUND');
});

test('拿旧的 rev 写入会被判成冲突，并把最新版本给回去', () => {
  const store = newStore();
  store.state(alice, null);
  store.save(alice, 0, { messages: [] });
  const conflict = store.save(alice, 0, { messages: [{ id: 'x', text: '旧的一次' }] });
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.state.rev, 1);
});

test('rev 没变时轮询拿到 changed:false', () => {
  const store = newStore();
  const s = store.state(alice, null);
  assert.equal(store.state(alice, s.rev).changed, false);
  store.save(alice, s.rev, { messages: [] });
  assert.equal(store.state(alice, s.rev).changed, true);
});

test('两个人各自看到自己的身份，但共享同一份留言', () => {
  const store = newStore();
  const code = store.state(alice, null).room.code;
  store.join(bob, code);
  store.save(alice, 0, { messages: [{ id: 'a1', author: 'me', text: '我在写' }] });
  store.save(bob, 1, {
    messages: [
      { id: 'a1', author: 'me', text: '我在写' },
      { id: 'b1', author: 'ta', text: '我也在写' },
    ],
  });
  const forAlice = store.state(alice, null);
  const forBob = store.state(bob, null);
  assert.equal(forAlice.me.role, 'me');
  assert.equal(forBob.me.role, 'ta');
  assert.equal(forAlice.data.messages.length, 2);
  assert.equal(forBob.data.messages.length, 2);
});

test('图片会被写进房间目录，同一个房间的成员才读得到', () => {
  const store = newStore();
  store.state(alice, null);
  const png = 'data:image/png;base64,' + Buffer.from('fake-png-bytes').toString('base64');
  const saved = store.addMedia(alice, png);
  assert.ok(saved.url, '上传成功会返回地址');
  const [, roomId, name] = /^\/api\/space\/media\/([^/]+)\/(.+)$/.exec(saved.url);
  const file = store.mediaFile(alice, roomId, name);
  assert.ok(file && file.path, '本人能读到');
  assert.equal(store.mediaFile(carol, roomId, name).forbidden, true, '别人读不到');
  assert.equal(store.removeMedia(alice, saved.url), true);
  assert.equal(store.mediaFile(alice, roomId, name), null, '删掉之后就没有了');
});

test('非法图片数据不会落盘', () => {
  const store = newStore();
  store.state(alice, null);
  assert.equal(store.addMedia(alice, 'data:text/plain;base64,aGk=').error, 'BAD_IMAGE');
  assert.equal(store.addMedia(alice, 'https://example.com/x.jpg').error, 'BAD_IMAGE');
});
