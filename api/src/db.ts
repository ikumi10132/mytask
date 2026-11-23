// DynamoDB (1 テーブル) の読み書き
//
// PK               SK                          内容
// USER#<sub>       META                        初めて使った日時
// USER#<sub>       TASK#<id>                   タスク
// USER#<sub>       LOG#<YYYY-MM-DD>#<id>       やったこと日記 (完了の記録。日付順に並ぶので月単位で取り出せる)
// USER#<sub>       TOKEN#<id>                  ショートカット・ウィジェット用トークンの情報 (一覧表示用)
// USER#<sub>       NOTIFY / PUSH#<hash>        通知の設定と端末 (push.ts)
// TOKEN#<sha256>   TOKEN                       トークンからユーザーを引くための項目
// USERS            USER#<sub>                  使っている人の一覧 (朝のまとめ通知を送るため)
// REMIND           <ISO 日時>#<sub>#<taskId>    リマインドの予定 (5 分ごとに、時刻を過ぎたものを送る)
// SYSTEM           VAPID                       通知を送るための鍵 (push.ts)
//
// 家計簿 (kakeibo) のテーブル: 完了したときに支出の明細を作る (waripo と同じく、kakeibo の形のまま書く)
//   USER#<sub>      TX#<日付>#<id>          明細
//   USER#<sub>      CAT#<id>                カテゴリー (読むだけ)
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { ApiToken, CreatedToken, DoneLog, KakeiboCategory, Task } from './types.js';

const TABLE = process.env.TABLE_NAME ?? 'mytask';
const KAKEIBO_TABLE = process.env.KAKEIBO_TABLE ?? '';
const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

const userPk = (uid: string) => `USER#${uid}`;
export const shortId = () => randomUUID().replace(/-/g, '').slice(0, 12);
const strip = <T>(item: Record<string, unknown>): T => {
  const { PK: _pk, SK: _sk, ...rest } = item;
  return rest as T;
};

async function queryAll(table: string, pk: string, skPrefix: string): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const res = await doc.send(
      new QueryCommand({
        TableName: table,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
        ExpressionAttributeValues: { ':pk': pk, ':sk': skPrefix },
        ExclusiveStartKey: start,
      }),
    );
    items.push(...(res.Items ?? []));
    start = res.LastEvaluatedKey;
  } while (start);
  return items;
}

// ---------- 利用者 ----------

/** 初めて使う人を、朝のまとめ通知を送る一覧に入れる (2 回目以降は読み取り 1 回) */
export async function ensureUser(uid: string): Promise<void> {
  const meta = await doc.send(new GetCommand({ TableName: TABLE, Key: { PK: userPk(uid), SK: 'META' } }));
  if (meta.Item) return;
  const createdAt = new Date().toISOString();
  await doc.send(
    new TransactWriteCommand({
      TransactItems: [
        { Put: { TableName: TABLE, Item: { PK: userPk(uid), SK: 'META', createdAt } } },
        { Put: { TableName: TABLE, Item: { PK: 'USERS', SK: userPk(uid), uid, createdAt } } },
      ],
    }),
  );
}

export async function listUserIds(): Promise<string[]> {
  return (await queryAll(TABLE, 'USERS', 'USER#')).map((i) => i.uid as string);
}

// ---------- タスク ----------

export async function listTasks(uid: string): Promise<Task[]> {
  return (await queryAll(TABLE, userPk(uid), 'TASK#')).map((i) => strip<Task>(i));
}

export async function getTask(uid: string, id: string): Promise<Task | undefined> {
  const res = await doc.send(new GetCommand({ TableName: TABLE, Key: { PK: userPk(uid), SK: `TASK#${id}` } }));
  return res.Item ? strip<Task>(res.Item) : undefined;
}

const remindSk = (remindAt: string, uid: string, taskId: string) => `${remindAt}#${uid}#${taskId}`;

/** タスクを保存する。リマインドの予定も一緒に付け替える */
export async function putTask(uid: string, task: Task, old?: Task): Promise<Task> {
  const items: NonNullable<ConstructorParameters<typeof TransactWriteCommand>[0]['TransactItems']> = [
    { Put: { TableName: TABLE, Item: { PK: userPk(uid), SK: `TASK#${task.id}`, ...task } } },
  ];
  if (old?.remindAt && old.remindAt !== task.remindAt) {
    items.push({ Delete: { TableName: TABLE, Key: { PK: 'REMIND', SK: remindSk(old.remindAt, uid, task.id) } } });
  }
  if (task.remindAt && task.remindAt !== old?.remindAt) {
    items.push({ Put: { TableName: TABLE, Item: { PK: 'REMIND', SK: remindSk(task.remindAt, uid, task.id), uid, taskId: task.id } } });
  }
  await doc.send(new TransactWriteCommand({ TransactItems: items }));
  return task;
}

export async function deleteTask(uid: string, task: Task): Promise<void> {
  await doc.send(new DeleteCommand({ TableName: TABLE, Key: { PK: userPk(uid), SK: `TASK#${task.id}` } }));
  if (task.remindAt) {
    await doc.send(new DeleteCommand({ TableName: TABLE, Key: { PK: 'REMIND', SK: remindSk(task.remindAt, uid, task.id) } }));
  }
}

export interface DueReminder {
  sk: string;
  uid: string;
  taskId: string;
  remindAt: string;
}

/** 時刻を過ぎたリマインドの予定 */
export async function dueReminders(now: Date): Promise<DueReminder[]> {
  const res = await doc.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'PK = :pk AND SK <= :now',
      ExpressionAttributeValues: { ':pk': 'REMIND', ':now': `${now.toISOString()}~` },
      Limit: 200,
    }),
  );
  return (res.Items ?? []).map((i) => {
    const sk = i.SK as string;
    return { sk, uid: i.uid as string, taskId: i.taskId as string, remindAt: sk.slice(0, sk.indexOf('#')) };
  });
}

export async function deleteReminder(sk: string): Promise<void> {
  await doc.send(new DeleteCommand({ TableName: TABLE, Key: { PK: 'REMIND', SK: sk } }));
}

/** 送ったリマインドをタスクから外す (その間に別の時刻に変えられていたら何もしない) */
export async function clearRemindAt(uid: string, taskId: string, remindAt: string): Promise<void> {
  await doc
    .send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { PK: userPk(uid), SK: `TASK#${taskId}` },
        UpdateExpression: 'SET remindAt = :null',
        ConditionExpression: 'remindAt = :r',
        ExpressionAttributeValues: { ':null': null, ':r': remindAt },
      }),
    )
    .catch((e: Error) => {
      if (!(e instanceof ConditionalCheckFailedException)) throw e;
    });
}

// ---------- やったこと日記 ----------

const logSk = (id: string) => {
  const [date, rand] = id.split('_');
  if (!date || !rand) throw new Error('記録の id が不正です');
  return `LOG#${date}#${rand}`;
};

export const newLogId = (date: string) => `${date}_${shortId()}`;

export async function putLog(uid: string, log: DoneLog): Promise<void> {
  await doc.send(new PutCommand({ TableName: TABLE, Item: { PK: userPk(uid), SK: logSk(log.id), ...log } }));
}

/** month = "YYYY-MM"。省略時はすべて。新しい順 */
export async function listLogs(uid: string, month?: string): Promise<DoneLog[]> {
  const items = await queryAll(TABLE, userPk(uid), month ? `LOG#${month}` : 'LOG#');
  return items.map((i) => strip<DoneLog>(i)).sort((a, b) => (a.date === b.date ? (a.createdAt < b.createdAt ? 1 : -1) : a.date < b.date ? 1 : -1));
}

export async function getLog(uid: string, id: string): Promise<DoneLog | undefined> {
  const res = await doc.send(new GetCommand({ TableName: TABLE, Key: { PK: userPk(uid), SK: logSk(id) } }));
  return res.Item ? strip<DoneLog>(res.Item) : undefined;
}

export async function deleteLog(uid: string, id: string): Promise<void> {
  await doc.send(new DeleteCommand({ TableName: TABLE, Key: { PK: userPk(uid), SK: logSk(id) } }));
}

// ---------- 家計簿 (kakeibo のテーブル) ----------

export const kakeiboEnabled = () => !!KAKEIBO_TABLE;

const kakeiboTxKey = (uid: string, id: string) => {
  const [date, rand] = id.split('_');
  if (!date || !rand) throw new Error('家計簿の明細の id が不正です');
  return { PK: userPk(uid), SK: `TX#${date}#${rand}` };
};

export async function listKakeiboCategories(uid: string): Promise<KakeiboCategory[]> {
  if (!KAKEIBO_TABLE) return [];
  const items = (await queryAll(KAKEIBO_TABLE, userPk(uid), 'CAT#')) as unknown as (Omit<KakeiboCategory, 'label'> & {
    type: string;
    order: number;
  })[];
  const expense = items.filter((c) => c.type === 'expense').sort((a, b) => a.order - b.order);
  const byId = new Map(expense.map((c) => [c.id, c]));
  return expense
    .filter((c) => !c.parentId)
    .flatMap((p) => [p, ...expense.filter((c) => c.parentId === p.id)])
    .map((c) => {
      const parent = c.parentId ? byId.get(c.parentId) : undefined;
      return { id: c.id, name: c.name, parentId: c.parentId, icon: c.icon, label: parent ? `${parent.name} > ${c.name}` : c.name };
    });
}

export interface KakeiboExpense {
  date: string;
  amount: number;
  categoryId: string | null;
  merchant: string;
  memo: string;
}

/**
 * 家計簿に支出の明細を作る (kakeibo の Transaction と同じ形)。
 * カテゴリーがあれば確認済み、なければ家計簿の「未確認」に入る
 */
export async function createKakeiboExpense(uid: string, e: KakeiboExpense): Promise<string> {
  if (!KAKEIBO_TABLE) throw new Error('家計簿と連携していません');
  const id = `${e.date}_${shortId()}`;
  await doc.send(
    new PutCommand({
      TableName: KAKEIBO_TABLE,
      Item: {
        ...kakeiboTxKey(uid, id),
        id,
        date: e.date,
        type: 'expense',
        amount: e.amount,
        categoryId: e.categoryId,
        payment: 'other',
        merchant: e.merchant,
        memo: e.memo,
        source: 'mytask',
        confirmed: !!e.categoryId,
        advance: false,
        received: null,
        createdAt: new Date().toISOString(),
      },
      ConditionExpression: 'attribute_not_exists(PK)',
    }),
  );
  return id;
}

/** MyTask! が作った明細だけを消す。家計簿ですでに削除されていた (または MyTask! の明細ではない) ときは false */
export async function deleteKakeiboExpense(uid: string, id: string): Promise<boolean> {
  if (!KAKEIBO_TABLE) return false;
  try {
    await doc.send(
      new DeleteCommand({
        TableName: KAKEIBO_TABLE,
        Key: kakeiboTxKey(uid, id),
        ConditionExpression: '#s = :s',
        ExpressionAttributeNames: { '#s': 'source' },
        ExpressionAttributeValues: { ':s': 'mytask' },
      }),
    );
    return true;
  } catch (e) {
    if (e instanceof ConditionalCheckFailedException) return false;
    throw e;
  }
}

// ---------- ショートカット・ウィジェット用トークン ----------
// トークン本体は保存せず、SHA-256 のハッシュだけを保存する

const TOKEN_PREFIX = 'mt_';
const hash = (token: string) => createHash('sha256').update(token).digest('hex');

export async function listTokens(uid: string): Promise<ApiToken[]> {
  const items = await queryAll(TABLE, userPk(uid), 'TOKEN#');
  return items.map((i) => {
    const { hash: _h, ...t } = strip<ApiToken & { hash: string }>(i);
    return t;
  });
}

export async function createToken(uid: string, name: string): Promise<CreatedToken> {
  const token = `${TOKEN_PREFIX}${randomBytes(24).toString('base64url')}`;
  const info: ApiToken = { id: shortId(), name, createdAt: new Date().toISOString() };
  const h = hash(token);
  await doc.send(
    new TransactWriteCommand({
      TransactItems: [
        { Put: { TableName: TABLE, Item: { PK: userPk(uid), SK: `TOKEN#${info.id}`, ...info, hash: h } } },
        { Put: { TableName: TABLE, Item: { PK: `TOKEN#${h}`, SK: 'TOKEN', userId: uid, tokenId: info.id } } },
      ],
    }),
  );
  return { ...info, token };
}

export async function deleteToken(uid: string, id: string): Promise<void> {
  const res = await doc.send(new GetCommand({ TableName: TABLE, Key: { PK: userPk(uid), SK: `TOKEN#${id}` } }));
  if (!res.Item) return;
  await doc.send(
    new TransactWriteCommand({
      TransactItems: [
        { Delete: { TableName: TABLE, Key: { PK: userPk(uid), SK: `TOKEN#${id}` } } },
        { Delete: { TableName: TABLE, Key: { PK: `TOKEN#${res.Item.hash as string}`, SK: 'TOKEN' } } },
      ],
    }),
  );
}

/** トークンが有効ならユーザー id を返す */
export async function userIdFromToken(token: string): Promise<string | undefined> {
  if (!token.startsWith(TOKEN_PREFIX)) return undefined;
  const res = await doc.send(new GetCommand({ TableName: TABLE, Key: { PK: `TOKEN#${hash(token)}`, SK: 'TOKEN' } }));
  if (!res.Item) return undefined;
  const uid = res.Item.userId as string;
  // 最終利用日時は失敗しても処理に影響させない
  await doc
    .send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { PK: userPk(uid), SK: `TOKEN#${res.Item.tokenId as string}` },
        UpdateExpression: 'SET lastUsedAt = :t',
        ConditionExpression: 'attribute_exists(PK)',
        ExpressionAttributeValues: { ':t': new Date().toISOString() },
      }),
    )
    .catch(() => undefined);
  return uid;
}
