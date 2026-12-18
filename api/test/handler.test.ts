// DynamoDB をメモリ上の簡易版に差し替えて、API を通しで動かすテスト (MyTask! と家計簿の 2 つのテーブル)
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { LambdaClient } from '@aws-sdk/client-lambda';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import type { CompleteResult, CreatedToken, DoneLog, Task, TodayData, WidgetData } from '../src/types.js';
import { clearAccessCache } from '../src/access.js';

// テーブル名は読み込み時に決まるので、環境変数を設定してから読み込む
process.env.TABLE_NAME = 'mytask';
process.env.KAKEIBO_TABLE = 'kakeibo';
const { handler } = await import('../src/handler.js');
const { runJob } = await import('../src/ai-worker.js');
import type { AiJobView } from '../src/ai-jobs.js';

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
      const n = i.ExpressionAttributeNames ?? {};
      const v = i.ExpressionAttributeValues ?? {};
      if (i.Key.PK === 'AIUSE') {
        // AI の 1 日の回数
        const cur = store.get(key(i.TableName, i.Key));
        const count = (cur?.count as number | undefined) ?? 0;
        if (count >= v[':limit']) throw fail();
        store.set(key(i.TableName, i.Key), { ...i.Key, count: count + 1, ttl: v[':ttl'] });
        return {};
      }
      if (i.Key.PK === 'AIJOB') {
        // AI の依頼が終わった
        const cur = store.get(key(i.TableName, i.Key))!;
        const next: Item = { ...cur, [n['#s']]: v[':s'], [n['#r']]: v[':r'], [n['#m']]: v[':m'] };
        delete next[n['#i']];
        store.set(key(i.TableName, i.Key), next);
        return {};
      }
      checkCondition(i.TableName, i, i.Key);
      const it = store.get(key(i.TableName, i.Key));
      if (it && i.UpdateExpression === 'SET lastUsedAt = :t') it.lastUsedAt = i.ExpressionAttributeValues[':t'];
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

const USER = 'user-a';

// ---- AI のワーカー Lambda の起動は記録だけする ----
const invoked: string[] = [];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(LambdaClient.prototype as any).send = async (cmd: { input: { Payload: Uint8Array } }) => {
  invoked.push((JSON.parse(Buffer.from(cmd.input.Payload).toString()) as { jobId: string }).jobId);
  return {};
};

// ---- Cognito (ショートカットのトークンの持ち主が今も使えるか) ----
/** sub → 状態。ここにない人は「使える」 */
const cognitoUsers = new Map<string, { enabled: boolean; groups: string[] } | 'error'>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(CognitoIdentityProviderClient.prototype as any).send = async (cmd: { constructor: { name: string }; input: { Filter?: string; Username?: string } }) => {
  const sub = cmd.input.Username ?? cmd.input.Filter!.match(/"(.*)"/)![1]!;
  const u = cognitoUsers.get(sub) ?? { enabled: true, groups: ['app-mytask'] };
  if (u === 'error') throw Object.assign(new Error('down'), { name: 'ServiceUnavailable' });
  if (cmd.constructor.name === 'AdminListGroupsForUserCommand') return { Groups: u.groups.map((GroupName) => ({ GroupName })) };
  return { Users: [{ Username: sub, Enabled: u.enabled }] };
};
const routeOf = (method: string, path: string) => {
  const p = path.split('?')[0]!;
  const tpl = p
    .replace(/^\/tasks\/[^/]+\/(complete|keep)$/, '/tasks/{id}/$1')
    .replace(/^\/(tasks|logs|tokens|ai\/jobs)\/[^/]+$/, '/$1/{id}');
  return `${method} ${tpl}`;
};

async function call<R>(method: string, path: string, body?: unknown, opts: { groups?: string; headers?: Record<string, string>; sub?: string } = {}) {
  const [p, qs] = path.split('?');
  const id = p!.match(/^\/(?:tasks|logs|tokens|ai\/jobs)\/([^/]+)/)?.[1];
  const event = {
    routeKey: routeOf(method, path),
    rawPath: p,
    headers: opts.headers ?? {},
    queryStringParameters: qs ? Object.fromEntries(new URLSearchParams(qs)) : undefined,
    pathParameters: id ? { id } : undefined,
    body: body === undefined ? undefined : JSON.stringify(body),
    isBase64Encoded: false,
    requestContext: { authorizer: { jwt: { claims: { sub: opts.sub ?? USER, 'cognito:groups': opts.groups ?? '[app-mytask]' } } } },
  } as unknown as APIGatewayProxyEventV2;
  const res = (await handler(event)) as APIGatewayProxyStructuredResultV2;
  return { status: res.statusCode!, body: JSON.parse(res.body as string) as R };
}

const kakeiboItems = () => [...store.entries()].filter(([k]) => k.startsWith('kakeibo|')).map(([, v]) => v);

beforeEach(() => {
  invoked.length = 0;
  cognitoUsers.clear();
  clearAccessCache();
  store.clear();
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

test('今日やること: 期限・知らせる日・目安を過ぎた家事', async () => {
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date());
  await call('POST', '/tasks', { title: '書類を出す', due: today });
  await call('POST', '/tasks', { title: '電話する', remindOn: today });
  await call('POST', '/tasks', { title: '来月の予定', remindOn: '2999-01-01' });
  await call('POST', '/tasks', { title: '排水口', kind: 'interval', intervalDays: 30, lastDoneOn: '2020-01-01' });
  const r = await call<TodayData>('GET', '/today');
  assert.deepEqual(r.body.due.map((t) => t.title), ['書類を出す']);
  assert.deepEqual(r.body.remind.map((t) => t.title), ['電話する']);
  assert.deepEqual(r.body.over.map((t) => t.title), ['排水口']);
  assert.equal(r.body.message, '期限: 書類を出す\n今日やる: 電話する\n目安を過ぎた家事: 排水口');

  // iPhone のオートメーションはトークンで同じ内容を読む
  const tok = await call<CreatedToken>('POST', '/tokens', { name: 'オートメーション' });
  const s = await call<TodayData>('GET', `/shortcut/today?token=${tok.body.token}`, undefined, { headers: {} });
  assert.equal(s.body.message, r.body.message);
});

test('おうちダッシュボードの電池残量から、電池交換のタスクを 1 回だけ作る', async () => {
  const devices = [
    { id: 'switchbot:A', name: '温湿度計', battery: 15 },
    { id: 'switchbot:B', name: 'カーテン', battery: 80 },
    { id: 'switchbot:C', name: 'ボット', battery: 20 },
    { id: '', name: '不正', battery: 1 },
  ];
  const r1 = await call<{ created: Task[] }>('POST', '/auto/battery', { devices });
  assert.deepEqual(r1.body.created.map((t) => t.title).sort(), ['ボットの電池交換', '温湿度計の電池交換']);
  assert.equal(r1.body.created[0]?.energy, 'light');
  assert.equal(r1.body.created[0]?.auto?.type, 'battery');

  // 未完了のうちは作らない
  const r2 = await call<{ created: Task[] }>('POST', '/auto/battery', { devices });
  assert.equal(r2.body.created.length, 0);

  // 完了したあとにまた少なくなったら作る
  const t = r1.body.created.find((x) => x.auto?.deviceId === 'switchbot:A')!;
  await call('POST', `/tasks/${t.id}/complete`, {});
  const r3 = await call<{ created: Task[] }>('POST', '/auto/battery', { devices });
  assert.deepEqual(r3.body.created.map((x) => x.title), ['温湿度計の電池交換']);

  // 編集しても自動で作った印は残る
  const edited = await call<Task>('PUT', `/tasks/${r3.body.created[0]!.id}`, { title: '温湿度計の電池 (単4)' });
  assert.equal(edited.body.auto?.deviceId, 'switchbot:A');

  assert.equal((await call('POST', '/auto/battery', { devices: 'x' })).status, 400);
});

test('ショートカット: 停止・権限を外された人のトークンは使えない。Cognito に聞けないときは通す', async () => {
  const tok = await call<CreatedToken>('POST', '/tokens', { name: 'ウィジェット' });
  const send = () => call('GET', `/shortcut/widget?token=${tok.body.token}`);
  assert.equal((await send()).status, 200);
  cognitoUsers.set(USER, { enabled: true, groups: ['app-kakeibo'] }); // MyTask! の権限を外した
  clearAccessCache();
  assert.equal((await send()).status, 403);
  cognitoUsers.set(USER, { enabled: false, groups: ['app-mytask'] }); // 停止した
  clearAccessCache();
  assert.equal((await send()).status, 403);
  cognitoUsers.set(USER, 'error');
  clearAccessCache();
  assert.equal((await send()).status, 200);
});

test('AI のふりかえり: 集計だけを送り、結果は本人だけが見られる。1 日 10 回まで', async () => {
  assert.equal((await call('POST', '/ai/reflect', { summary: '' })).status, 400);
  assert.equal((await call('POST', '/ai/reflect', { summary: 'あ'.repeat(4001) })).status, 400);
  assert.equal((await call('POST', '/ai/reflect', { summary: 'x' }, { groups: '[app-kakeibo]' })).status, 403);

  const started = await call<AiJobView>('POST', '/ai/reflect', { summary: '# MyTask! のふりかえり\n- 完了したタスク: 12 件', question: '週末に偏らないようにするには?' });
  assert.equal(started.status, 202);
  assert.deepEqual(invoked, [started.body.id]);
  assert.equal((await call('GET', `/ai/jobs/${started.body.id}`, undefined, { sub: 'user-b' })).status, 404);

  let prompt = '';
  await runJob(started.body.id, async (input) => {
    prompt = input.prompt;
    return { text: '■ よくできたところ\n・12 件こなしました', model: 'test', inputTokens: 1, outputTokens: 1 };
  });
  assert.match(prompt, /完了したタスク: 12 件/);
  assert.match(prompt, /週末に偏らない/);
  const done = await call<AiJobView<{ text: string }>>('GET', `/ai/jobs/${started.body.id}`);
  assert.equal(done.body.status, 'done');
  assert.match(done.body.result!.text, /12 件こなしました/);
  assert.equal(store.get(key('mytask', { PK: 'AIJOB', SK: started.body.id }))?.input, undefined); // 集計は残さない

  for (let i = 1; i < 10; i++) assert.equal((await call('POST', '/ai/reflect', { summary: 'x' })).status, 202);
  const over = await call<{ message: string }>('POST', '/ai/reflect', { summary: 'x' });
  assert.equal(over.status, 429);
  assert.match(over.body.message, /1 日 10 回/);
  // 別の人は別に数える
  assert.equal((await call('POST', '/ai/reflect', { summary: 'x' }, { sub: 'user-b' })).status, 202);
});
