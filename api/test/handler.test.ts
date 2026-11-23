// DynamoDB をメモリ上の簡易版に差し替えて、API を通しで動かすテスト (MyTask! と家計簿の 2 つのテーブル)
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import type { CompleteResult, CreatedToken, DoneLog, Task, WidgetData } from '../src/types.js';

// テーブル名は読み込み時に決まるので、環境変数を設定してから読み込む
process.env.TABLE_NAME = 'mytask';
process.env.KAKEIBO_TABLE = 'kakeibo';
const { handler, tick, morningMessage } = await import('../src/handler.js');
const { setSender } = await import('../src/push.js');

type Item = Record<string, unknown> & { PK: string; SK: string };
const store = new Map<string, Item>();
const key = (table: string, k: { PK: unknown; SK: unknown }) => `${table}|${k.PK}|${k.SK}`;
const fail = () => new ConditionalCheckFailedException({ message: 'condition', $metadata: {} });

/* eslint-disable @typescript-eslint/no-explicit-any */
function checkCondition(table: string, i: any, k: { PK: unknown; SK: unknown }) {
  const cur = store.get(key(table, k));
  const cond: string | undefined = i.ConditionExpression;
  if (!cond) return;
  if (cond.includes('attribute_not_exists') && cur) throw fail();
  if (cond.includes('attribute_exists') && !cur) throw fail();
  if (cond === '#s = :s' && cur?.source !== i.ExpressionAttributeValues[':s']) throw fail();
  if (cond === 'remindAt = :r' && cur?.remindAt !== i.ExpressionAttributeValues[':r']) throw fail();
}

(DynamoDBDocumentClient.prototype as any).send = async function (cmd: { constructor: { name: string }; input: any }) {
  const i = cmd.input;
  switch (cmd.constructor.name) {
    case 'GetCommand':
      return { Item: structuredClone(store.get(key(i.TableName, i.Key))) };
    case 'PutCommand':
      checkCondition(i.TableName, i, i.Item);
      store.set(key(i.TableName, i.Item), structuredClone(i.Item));
      return {};
    case 'DeleteCommand':
      checkCondition(i.TableName, i, i.Key);
      store.delete(key(i.TableName, i.Key));
      return {};
    case 'UpdateCommand': {
      checkCondition(i.TableName, i, i.Key);
      const it = store.get(key(i.TableName, i.Key));
      if (it && i.UpdateExpression === 'SET lastUsedAt = :t') it.lastUsedAt = i.ExpressionAttributeValues[':t'];
      if (it && i.UpdateExpression === 'SET remindAt = :null') it.remindAt = null;
      return {};
    }
    case 'QueryCommand': {
      const v = i.ExpressionAttributeValues;
      const Items = [...store.entries()]
        .filter(([k]) => k.startsWith(`${i.TableName}|`))
        .map(([, x]) => x)
        .filter((x) => x.PK === v[':pk'] && (v[':sk'] !== undefined ? x.SK.startsWith(v[':sk']) : x.SK <= v[':now']))
        .sort((a, b) => (a.SK < b.SK ? -1 : 1))
        .map((x) => structuredClone(x));
      return { Items };
    }
    case 'TransactWriteCommand':
      for (const t of i.TransactItems) {
        if (t.Put) store.set(key(t.Put.TableName, t.Put.Item), structuredClone(t.Put.Item));
        if (t.Delete) store.delete(key(t.Delete.TableName, t.Delete.Key));
      }
      return {};
    default:
      throw new Error(`未対応: ${cmd.constructor.name}`);
  }
};
/* eslint-enable @typescript-eslint/no-explicit-any */

const sent: { endpoint: string; payload: string }[] = [];
setSender(async (sub, payload) => {
  sent.push({ endpoint: sub.endpoint, payload });
  return { statusCode: 201 };
});

const USER = 'user-a';
const routeOf = (method: string, path: string) => {
  const p = path.split('?')[0]!;
  const tpl = p
    .replace(/^\/tasks\/[^/]+\/(complete|keep)$/, '/tasks/{id}/$1')
    .replace(/^\/(tasks|logs|tokens)\/[^/]+$/, '/$1/{id}');
  return `${method} ${tpl}`;
};

async function call<R>(method: string, path: string, body?: unknown, opts: { groups?: string; headers?: Record<string, string> } = {}) {
  const [p, qs] = path.split('?');
  const id = p!.match(/^\/(?:tasks|logs|tokens)\/([^/]+)/)?.[1];
  const event = {
    routeKey: routeOf(method, path),
    rawPath: p,
    headers: opts.headers ?? {},
    queryStringParameters: qs ? Object.fromEntries(new URLSearchParams(qs)) : undefined,
    pathParameters: id ? { id } : undefined,
    body: body === undefined ? undefined : JSON.stringify(body),
    isBase64Encoded: false,
    requestContext: { authorizer: { jwt: { claims: { sub: USER, 'cognito:groups': opts.groups ?? '[app-mytask]' } } } },
  } as unknown as APIGatewayProxyEventV2;
  const res = (await handler(event)) as APIGatewayProxyStructuredResultV2;
  return { status: res.statusCode!, body: JSON.parse(res.body as string) as R };
}

const kakeiboItems = () => [...store.entries()].filter(([k]) => k.startsWith('kakeibo|')).map(([, v]) => v);

beforeEach(() => {
  store.clear();
  sent.length = 0;
  store.set(key('kakeibo', { PK: `USER#${USER}`, SK: 'CAT#food' }), {
    PK: `USER#${USER}`, SK: 'CAT#food', id: 'food', name: '食費', type: 'expense', parentId: null, icon: '🍙', color: '#000000', order: 1,
  });
  store.set(key('kakeibo', { PK: `USER#${USER}`, SK: 'CAT#daily' }), {
    PK: `USER#${USER}`, SK: 'CAT#daily', id: 'daily', name: '日用品', type: 'expense', parentId: 'food', icon: '🧻', color: '#000000', order: 2,
  });
  store.set(key('kakeibo', { PK: `USER#${USER}`, SK: 'CAT#salary' }), {
    PK: `USER#${USER}`, SK: 'CAT#salary', id: 'salary', name: '給料', type: 'income', parentId: null, icon: '💰', color: '#000000', order: 3,
  });
});

test('グループに入っていない人は使えない', async () => {
  const r = await call<{ message: string }>('GET', '/tasks', undefined, { groups: '[app-kakeibo]' });
  assert.equal(r.status, 403);
  assert.equal((await call('GET', '/tasks', undefined, { groups: '[admin]' })).status, 200);
});

test('タスクを作って、編集して、消す', async () => {
  const c = await call<Task>('POST', '/tasks', { title: '  歯医者の予約 ', energy: 'light', minutes: '5', due: '2026-12-01' });
  assert.equal(c.status, 201);
  assert.equal(c.body.title, '歯医者の予約');
  assert.equal(c.body.minutes, 5);
  assert.equal(c.body.kind, 'once');

  const u = await call<Task>('PUT', `/tasks/${c.body.id}`, { title: '歯医者に電話', kind: 'interval', energy: 'heavy' });
  assert.equal(u.status, 200);
  assert.equal(u.body.kind, 'once'); // 種類は変えられない
  assert.equal(u.body.energy, 'heavy');
  assert.equal(u.body.createdAt, c.body.createdAt);

  assert.equal((await call('POST', '/tasks', { title: '' })).status, 400);
  assert.equal((await call('POST', '/tasks', { title: 'x', kind: 'interval' })).status, 400); // 日数がない
  assert.equal((await call('DELETE', `/tasks/${c.body.id}`)).status, 200);
  assert.deepEqual((await call<Task[]>('GET', '/tasks')).body, []);
});

test('前回から何日のタスクを完了すると、日数が 0 に戻り日記に残る。取り消すと元に戻る', async () => {
  const c = await call<Task>('POST', '/tasks', { title: '排水口掃除', kind: 'interval', intervalDays: 30, lastDoneOn: '2026-10-01' });
  assert.equal(c.body.lastDoneOn, '2026-10-01');
  const done = await call<CompleteResult>('POST', `/tasks/${c.body.id}/complete`, {});
  assert.equal(done.status, 200);
  const today = done.body.log.date;
  assert.equal(done.body.task?.lastDoneOn, today);
  assert.ok(done.body.log.daysSince! > 30);
  assert.equal(done.body.log.title, '排水口掃除');

  const month = today.slice(0, 7);
  const logs = await call<DoneLog[]>('GET', `/logs?month=${month}`);
  assert.equal(logs.body.length, 1);

  const undo = await call<{ task: Task }>('DELETE', `/logs/${done.body.log.id}`);
  assert.equal(undo.body.task.lastDoneOn, '2026-10-01');
  assert.equal((await call<DoneLog[]>('GET', `/logs?month=${month}`)).body.length, 0);
});

test('1 回きりのタスクは 2 回完了できない', async () => {
  const c = await call<Task>('POST', '/tasks', { title: '書類を出す' });
  assert.equal((await call('POST', `/tasks/${c.body.id}/complete`, {})).status, 200);
  assert.equal((await call('POST', `/tasks/${c.body.id}/complete`, {})).status, 400);
});

test('家計簿と連携: 完了すると家計簿に支出が入り、取り消すと消える', async () => {
  const cats = await call<{ enabled: boolean; categories: { id: string; label: string }[] }>('GET', '/kakeibo/categories');
  assert.equal(cats.body.enabled, true);
  assert.deepEqual(cats.body.categories.map((c) => c.label), ['食費', '食費 > 日用品']); // 収入のカテゴリーは出さない

  const c = await call<Task>('POST', '/tasks', {
    title: '洗剤を買う', kakeibo: { categoryId: 'daily', merchant: 'ドラッグストア', amount: '¥398' },
  });
  assert.equal(c.body.kakeibo?.amount, 398);
  const done = await call<CompleteResult>('POST', `/tasks/${c.body.id}/complete`, { amount: '420' });
  assert.equal(done.body.log.amount, 420);
  assert.ok(done.body.log.kakeiboTxId);

  const [tx] = kakeiboItems().filter((i) => String(i.SK).startsWith('TX#'));
  assert.ok(tx);
  assert.equal(tx.amount, 420);
  assert.equal(tx.categoryId, 'daily');
  assert.equal(tx.merchant, 'ドラッグストア');
  assert.equal(tx.source, 'mytask');
  assert.equal(tx.confirmed, true);
  assert.equal(tx.type, 'expense');
  assert.equal(tx.SK, `TX#${tx.date}#${String(tx.id).split('_')[1]}`); // kakeibo と同じキーの形

  const undo = await call<{ kakeiboDeleted: boolean; task: Task }>('DELETE', `/logs/${done.body.log.id}`);
  assert.equal(undo.body.kakeiboDeleted, true);
  assert.equal(undo.body.task.doneAt, null);
  assert.equal(kakeiboItems().filter((i) => String(i.SK).startsWith('TX#')).length, 0);
});

test('家計簿と連携: 金額を入れなければ記録しない。MyTask! 以外の明細は取り消しても消さない', async () => {
  const c = await call<Task>('POST', '/tasks', { title: '電池', kind: 'interval', intervalDays: 90, kakeibo: { categoryId: null } });
  const noAmount = await call<CompleteResult>('POST', `/tasks/${c.body.id}/complete`, {});
  assert.equal(noAmount.body.log.kakeiboTxId, null);

  const withAmount = await call<CompleteResult>('POST', `/tasks/${c.body.id}/complete`, { amount: 500 });
  const tx = kakeiboItems().find((i) => i.id === withAmount.body.log.kakeiboTxId)!;
  assert.equal(tx.confirmed, false); // カテゴリーなし → 家計簿の「未確認」
  tx.source = 'manual';
  const undo = await call<{ kakeiboDeleted: boolean }>('DELETE', `/logs/${withAmount.body.log.id}`);
  assert.equal(undo.body.kakeiboDeleted, false);
  assert.equal(kakeiboItems().filter((i) => String(i.SK).startsWith('TX#')).length, 1);
});

test('連携していないタスクでは、金額を送っても家計簿に入らない', async () => {
  const c = await call<Task>('POST', '/tasks', { title: '散歩' });
  const r = await call<CompleteResult>('POST', `/tasks/${c.body.id}/complete`, { amount: 1000 });
  assert.equal(r.body.log.amount, null);
  assert.equal(kakeiboItems().filter((i) => String(i.SK).startsWith('TX#')).length, 0);
});

test('放置の確認: 「いつか」に入れられる', async () => {
  const c = await call<Task>('POST', '/tasks', { title: '本棚の整理' });
  const r = await call<Task>('POST', `/tasks/${c.body.id}/keep`, { someday: true });
  assert.equal(r.body.someday, true);
});

test('今の元気度に合うタスク', async () => {
  await call('POST', '/tasks', { title: '重い', energy: 'heavy' });
  await call('POST', '/tasks', { title: '軽い', energy: 'light', minutes: 5 });
  const r = await call<Task[]>('GET', '/pick?energy=light&minutes=10');
  assert.deepEqual(r.body.map((t) => t.title), ['軽い']);
});

test('集計の書き出しにはタスク名が入らない', async () => {
  const c = await call<Task>('POST', '/tasks', { title: '病院の予約' });
  const done = await call<CompleteResult>('POST', `/tasks/${c.body.id}/complete`, {});
  const r = await call<{ text: string }>('GET', `/summary?month=${done.body.log.date.slice(0, 7)}`);
  assert.match(r.body.text, /完了したタスク: 1 件/);
  assert.ok(!r.body.text.includes('病院'));
});

test('ウィジェットとショートカット: トークンで読み書きできる', async () => {
  const tok = await call<CreatedToken>('POST', '/tokens', { name: 'ウィジェット' });
  assert.match(tok.body.token, /^mt_/);
  await call('POST', '/tasks', { title: 'フィルター掃除', kind: 'interval', intervalDays: 30, lastDoneOn: '2026-01-01' });
  const shortcut = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    call<Record<string, unknown>>(method, path, body, { headers });

  const w = await shortcut('GET', `/shortcut/widget?token=${tok.body.token}`);
  assert.equal(w.status, 200);
  const data = w.body as unknown as WidgetData;
  assert.equal(data.intervals[0]?.title, 'フィルター掃除');
  assert.equal(data.intervals[0]?.level, 'over');

  const add = await shortcut('POST', '/shortcut/tasks', { title: '牛乳を買う' }, { authorization: `Bearer ${tok.body.token}` });
  assert.equal(add.status, 201);
  assert.equal(add.body.message, '「牛乳を買う」を追加しました');

  const done = await shortcut('POST', '/shortcut/done', { token: tok.body.token, title: 'フィルター 掃除' });
  assert.equal(done.body.ok, true);
  const after = (await shortcut('GET', `/shortcut/widget?token=${tok.body.token}`)).body as unknown as WidgetData;
  assert.equal(after.intervals[0]?.daysSince, 0);

  const missing = await shortcut('POST', '/shortcut/done', { token: tok.body.token, title: '存在しない' });
  assert.equal(missing.body.ok, false);

  assert.equal((await shortcut('GET', '/shortcut/widget?token=mt_wrong')).status, 401);
  assert.equal((await shortcut('GET', '/shortcut/widget?token=kb_kakeibo')).status, 401);
  await call('DELETE', `/tokens/${tok.body.id}`);
  assert.equal((await shortcut('GET', `/shortcut/widget?token=${tok.body.token}`)).status, 401);
});

test('リマインド: 時刻を過ぎたら 1 回だけ通知し、完了したタスクには送らない', async () => {
  await call('POST', '/push/subscriptions', { subscription: { endpoint: 'https://push.example/1', keys: { p256dh: 'p', auth: 'a' } } });
  await call('GET', '/push'); // 鍵を作る
  const remindAt = new Date(Date.now() + 60 * 60_000).toISOString();
  const a = await call<Task>('POST', '/tasks', { title: 'ゴミ出し', remindAt });
  const b = await call<Task>('POST', '/tasks', { title: '完了済み', remindAt });
  await call('POST', `/tasks/${b.body.id}/complete`, {});
  assert.equal((await call<Task>('POST', '/tasks', { title: '過去', remindAt: '2020-01-01T00:00:00Z' })).body.remindAt, null);

  assert.deepEqual(await tick(new Date()), { reminded: 0, morning: 0 }); // まだ早い
  const later = new Date(Date.now() + 2 * 60 * 60_000);
  const r = await tick(later);
  assert.equal(r.reminded, 1);
  assert.match(sent[0]!.payload, /ゴミ出し/);
  assert.equal((await call<Task[]>('GET', '/tasks')).body.find((t) => t.id === a.body.id)?.remindAt, null);
  assert.equal((await tick(later)).reminded, 0); // 2 回は送らない
});

test('リマインドの時刻を変えると、前の予定は送られない', async () => {
  await call('POST', '/push/subscriptions', { subscription: { endpoint: 'https://push.example/1', keys: { p256dh: 'p', auth: 'a' } } });
  await call('GET', '/push');
  const soon = new Date(Date.now() + 10 * 60_000).toISOString();
  const c = await call<Task>('POST', '/tasks', { title: '電話', remindAt: soon });
  await call('PUT', `/tasks/${c.body.id}`, { title: '電話', remindAt: new Date(Date.now() + 5 * 60 * 60_000).toISOString() });
  assert.equal((await tick(new Date(Date.now() + 60 * 60_000))).reminded, 0);
});

test('朝のまとめの文', () => {
  const base = {
    memo: '', energy: 'normal', minutes: null, remindAt: null, doneAt: null, someday: false, kakeibo: null,
    touchedAt: '2026-11-22T00:00:00Z', createdAt: '', due: null, intervalDays: null, lastDoneOn: null,
  } as const;
  const msg = morningMessage(
    [
      { ...base, id: '1', title: '書類', kind: 'once', due: '2026-11-23' },
      { ...base, id: '2', title: '排水口', kind: 'interval', intervalDays: 30, lastDoneOn: '2026-10-01' },
      { ...base, id: '3', title: '古い', kind: 'once', touchedAt: '2026-10-01T00:00:00Z' },
    ],
    '2026-11-23',
  );
  assert.equal(msg, '期限が今日まで 1 件 / 目安を過ぎた家事 1 件 (排水口) / しばらく手を付けていないタスク 1 件');
  assert.equal(morningMessage([], '2026-11-23'), null);
});
