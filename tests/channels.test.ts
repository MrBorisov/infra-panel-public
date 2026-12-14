import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eq } from 'drizzle-orm';
import { bridge, db, makeUser, schema, TG_CHANNEL } from './helpers.js';

const { dispatch } = await import('../src/server/notify.js');

const owner = await makeUser('Owner');
const other = await makeUser('Other');

test('проверка формата токенов и адресов', async () => {
  const bad = [
    { ...TG_CHANNEL, name: 'tg', secret: 'не токен', topics: ['demo.alert'] },
    { ...TG_CHANNEL, name: 'tg', target: 'чат', topics: ['demo.alert'] },
    { secret: TG_CHANNEL.secret, name: 'tg', topics: ['demo.alert'] },
  ];
  for (const body of bad) assert.equal((await owner.req('POST', '/api/channels', body)).status, 400, JSON.stringify(body));
});

test('свои боты получают сообщения по своим темам', async () => {
  const tg = await owner.req('POST', '/api/channels', { ...TG_CHANNEL, name: 'Группа', topics: ['demo.alert'] });
  const all = await owner.req('POST', '/api/channels', { ...TG_CHANNEL, target: '@mychannel', name: 'Канал', topics: ['demo.alert', 'demo.info'] });
  assert.equal(tg.status, 200);
  assert.equal(all.status, 200);

  dispatch(owner.workspaceId, { topic: 'demo.alert', severity: 'critical', title: 'Атака на Jita - Home' });
  dispatch(owner.workspaceId, { topic: 'demo.info', severity: 'warning', title: 'Топливо' });

  const tgRows = db.select().from(schema.tgQueue).where(eq(schema.tgQueue.channelId, tg.body.id)).all();
  assert.equal(tgRows.length, 1);
  assert.equal(tgRows[0].chatId, '-1001234567890');
  const allRows = db.select().from(schema.tgQueue).where(eq(schema.tgQueue.channelId, all.body.id)).all();
  assert.equal(allRows.length, 2);

  // Мост отдаёт боту на VDS токен своего бота и куда слать
  const pending = (await bridge('pending')).json();
  const mine = pending.find((m: { id: number }) => m.id === tgRows[0].id);
  assert.equal(mine.bot_token, TG_CHANNEL.secret);
  assert.equal(mine.tg_user_id, -1001234567890);
  assert.equal(pending.find((m: { id: number }) => m.id === allRows[0].id).tg_user_id, '@mychannel');

  // Итог доставки виден у канала
  await bridge('mark-sent', { ids: [], failed: { [String(tgRows[0].id)]: 'Bad Request: chat not found' } });
  await bridge('mark-sent', { ids: [allRows[0].id] });
  const list = (await owner.req('GET', '/api/notifications')).body.channels as { id: number; lastError: string | null; lastSentAt: number | null; where: string }[];
  const tgCh = list.find((c) => c.id === tg.body.id)!;
  const allCh = list.find((c) => c.id === all.body.id)!;
  assert.match(tgCh.lastError!, /chat not found/);
  assert.ok(allCh.lastSentAt);
  // Секрет наружу не отдаётся
  assert.ok(!JSON.stringify(list).includes(TG_CHANNEL.secret));
  assert.match(tgCh.where, /^бот 7012345678 → чат -1001234567890$/);
});

test('каналы чужого пространства недоступны', async () => {
  const id = (await owner.req('GET', '/api/notifications')).body.channels[0].id;
  assert.equal((await other.req('PATCH', `/api/channels/${id}`, { name: 'x' })).status, 404);
  assert.equal((await other.req('DELETE', `/api/channels/${id}`)).status, 404);
  assert.equal((await other.req('POST', `/api/channels/${id}/test`, {})).status, 404);
});

test('удаление канала убирает неотправленное вместе с токеном', async () => {
  const ch = (await owner.req('GET', '/api/notifications')).body.channels[0];
  await owner.req('POST', `/api/channels/${ch.id}/test`, {});
  const pendingIds = db
    .select()
    .from(schema.tgQueue)
    .where(eq(schema.tgQueue.channelId, ch.id))
    .all()
    .filter((m) => m.status === 'pending')
    .map((m) => m.id);
  assert.ok(pendingIds.length > 0);
  await owner.req('DELETE', `/api/channels/${ch.id}`);
  // Ищем по id, а не по channel_id: его обнуляет внешний ключ
  const left = db.select().from(schema.tgQueue).all().filter((m) => pendingIds.includes(m.id) && m.status === 'pending');
  assert.equal(left.length, 0);
});

test('удаление пространства убирает неотправленное его каналов, а отправленное и чужое оставляет', async () => {
  const gone = await makeUser('Gone');
  const tg = await gone.req('POST', '/api/channels', { ...TG_CHANNEL, name: 'TG', topics: ['demo.alert'] });
  for (const ws of [gone.workspaceId, gone.workspaceId, owner.workspaceId]) dispatch(ws, { topic: 'demo.alert', severity: 'critical', title: 'Атака' });
  const [sent] = db.select().from(schema.tgQueue).where(eq(schema.tgQueue.channelId, tg.body.id)).all();
  db.update(schema.tgQueue).set({ status: 'sent' }).where(eq(schema.tgQueue.id, sent.id)).run();
  const queued = () => db.select().from(schema.tgQueue).all();
  const pending = queued().filter((m) => m.status === 'pending');
  const mine = pending.filter((m) => m.channelId === tg.body.id);
  assert.deepEqual([mine.length, pending.length > mine.length], [1, true]);

  assert.equal((await gone.req('DELETE', '/api/workspace', { confirmName: 'WS Gone' })).status, 200);
  // Ищем по id: channel_id после удаления обнулит внешний ключ
  const left = new Set(queued().map((m) => m.id));
  assert.deepEqual(pending.filter((m) => !left.has(m.id)), mine, 'ушло неотправленное его каналов, и только оно');
  assert.ok(left.has(sent.id), 'отправленное осталось');
});
