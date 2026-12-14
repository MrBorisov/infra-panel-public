import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eq } from 'drizzle-orm';
import { app, BRIDGE_TOKEN, bridge, db, makeUser, schema } from './helpers.js';

const { dispatch } = await import('../src/server/notify.js');

// Мост бота на VDS и личный Telegram — ядро, от модулей не зависят

const alice = await makeUser('Alice');
db.update(schema.users).set({ telegramUserId: 555 }).where(eq(schema.users.id, alice.userId)).run();
for (const title of ['web-1 упал', 'web-2 упал', 'db-1 упал', 'web-1 поднялся']) dispatch(alice.workspaceId, { topic: 'infra.status', severity: 'critical', title });

test('мост бота: контракт', async () => {
  const get = (url: string, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url, headers });
  assert.equal((await get('/api/v1/tg/pending/')).statusCode, 403);
  assert.equal((await get('/api/v1/tg/pending/', { 'x-bot-token': 'wrong' })).statusCode, 403);
  assert.equal((await get(`/api/v1/tg/pending/?token=${BRIDGE_TOKEN}`)).statusCode, 403);

  const pending = (await get('/api/v1/tg/pending/', { authorization: `Bearer ${BRIDGE_TOKEN}` })).json();
  assert.equal(pending.length, 4);
  assert.deepEqual(Object.keys(pending[0]).sort(), ['id', 'text', 'tg_user_id']);

  const mark = await bridge('mark-sent', { ids: [pending[0].id, pending[1].id], failed: { [String(pending[2].id)]: 'Forbidden: bot was blocked' } });
  assert.deepEqual(mark.json(), { marked: 3 });
  assert.equal((await bridge('pending')).json().length, 1);
});

test('привязка Telegram через бота', async () => {
  const { deepLink } = (await alice.req('POST', '/api/me/telegram/link', {})).body;
  const token = new URL(deepLink).searchParams.get('start');
  assert.match(deepLink, /^https:\/\/t\.me\/panel_test_bot\?start=/);
  const link = (payload: object) => bridge('link', payload);
  assert.deepEqual((await link({ link_token: 'x'.repeat(20), tg_user_id: 777 })).json(), { ok: false, reason: 'expired' });
  assert.equal((await link({ link_token: token })).statusCode, 400);
  assert.deepEqual((await link({ link_token: token, tg_user_id: 777, tg_username: 'alice' })).json(), { ok: true });
  assert.equal(db.select().from(schema.users).where(eq(schema.users.id, alice.userId)).get()!.telegramUserId, 777);
  // одноразовая
  assert.deepEqual((await link({ link_token: token, tg_user_id: 888 })).json(), { ok: false, reason: 'expired' });
});

test('повторная тревога с тем же текстом уходит снова: сервер мог упасть второй раз', async () => {
  const bob = await makeUser('Bob');
  db.update(schema.users).set({ telegramUserId: 9001 }).where(eq(schema.users.id, bob.userId)).run();
  const down = { topic: 'infra.status', severity: 'critical', title: 'Сервер «prod» недоступен' } as const;
  dispatch(bob.workspaceId, down);
  dispatch(bob.workspaceId, down);
  assert.equal(db.select().from(schema.tgQueue).where(eq(schema.tgQueue.chatId, '9001')).all().length, 2);
});
