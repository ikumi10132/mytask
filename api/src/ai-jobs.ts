// AI の依頼 (ジョブ) と 1 日の回数。kakeibo / mytask / eventor で同じファイルを使う
// - ジョブ: PK = AIJOB, SK = <id>。1 日たつと ttl で消える
// - 回数: PK = AIUSE, SK = <sub>#<日本の日付>。2 日たつと ttl で消える
// 流れ: API が依頼を保存 → ワーカー Lambda を非同期で起動して すぐ返す → 画面が数秒ごとに結果を取りに来る
import { randomBytes } from 'node:crypto';
import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetCommand, PutCommand, UpdateCommand, DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';

const TABLE = process.env.TABLE_NAME ?? '';
const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
const lambda = new LambdaClient({});

export type AiJobStatus = 'pending' | 'done' | 'error';

export interface AiJob<I = unknown, R = unknown> {
  id: string;
  kind: string;
  /** 依頼した人 (W-SSO の sub)。本人しか結果を見られない */
  owner: string;
  status: AiJobStatus;
  input: I;
  result?: R;
  /** 画面に出すエラー文 */
  message?: string;
  createdAt: string;
}

/** 画面に返す形 (入力は返さない) */
export interface AiJobView<R = unknown> {
  id: string;
  status: AiJobStatus;
  result?: R;
  message?: string;
}

const DAY = 24 * 60 * 60;
const nowSec = () => Math.floor(Date.now() / 1000);
/** 日本の日付 (回数は日本の 0 時で戻る) */
export const jstDate = (now = Date.now()) => new Date(now + 9 * 3600_000).toISOString().slice(0, 10);

export class AiLimitError extends Error {}

/** 1 日の回数を 1 つ使う。上限を超えるときは AiLimitError */
export async function useQuota(sub: string, limit: number, now = Date.now()): Promise<void> {
  try {
    await doc.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { PK: 'AIUSE', SK: `${sub}#${jstDate(now)}` },
        UpdateExpression: 'ADD #c :one SET #t = :ttl',
        ConditionExpression: 'attribute_not_exists(#c) OR #c < :limit',
        ExpressionAttributeNames: { '#c': 'count', '#t': 'ttl' },
        ExpressionAttributeValues: { ':one': 1, ':limit': limit, ':ttl': Math.floor(now / 1000) + 2 * DAY },
      }),
    );
  } catch (e) {
    if (e instanceof ConditionalCheckFailedException) throw new AiLimitError(`AI は 1 日 ${limit} 回までです。明日またお試しください`);
    throw e;
  }
}

/** 依頼を保存して、ワーカーを非同期で起動する */
export async function startJob<I>(kind: string, owner: string, input: I): Promise<AiJobView> {
  const job: AiJob<I> = { id: randomBytes(12).toString('base64url'), kind, owner, status: 'pending', input, createdAt: new Date().toISOString() };
  await doc.send(new PutCommand({ TableName: TABLE, Item: { PK: 'AIJOB', SK: job.id, ...job, ttl: nowSec() + DAY } }));
  await lambda.send(
    new InvokeCommand({ FunctionName: process.env.AI_WORKER, InvocationType: 'Event', Payload: Buffer.from(JSON.stringify({ jobId: job.id })) }),
  );
  return { id: job.id, status: job.status };
}

export async function getJob(id: string): Promise<AiJob | undefined> {
  if (!/^[A-Za-z0-9_-]{16}$/.test(id)) return undefined;
  const res = await doc.send(new GetCommand({ TableName: TABLE, Key: { PK: 'AIJOB', SK: id } }));
  if (!res.Item) return undefined;
  const { PK: _p, SK: _s, ttl: _t, ...job } = res.Item;
  return job as AiJob;
}

/** 本人の依頼の状態 (ほかの人の依頼は、ないのと同じに見せる) */
export async function jobView(id: string, owner: string): Promise<AiJobView | undefined> {
  const job = await getJob(id);
  if (!job || job.owner !== owner) return undefined;
  // 5 分たっても終わらないものは、止まったとみなす
  if (job.status === 'pending' && Date.now() - Date.parse(job.createdAt) > 5 * 60_000) {
    return { id, status: 'error', message: 'AI の処理が止まってしまいました。もう一度お試しください' };
  }
  return { id, status: job.status, result: job.result, message: job.message };
}

export async function finishJob(id: string, patch: { status: 'done'; result: unknown } | { status: 'error'; message: string }): Promise<void> {
  await doc.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { PK: 'AIJOB', SK: id },
      // 終わったら入力は消す (家計簿の集計などを残さないため)
      UpdateExpression: 'SET #s = :s, #r = :r, #m = :m REMOVE #i',
      ExpressionAttributeNames: { '#s': 'status', '#r': 'result', '#m': 'message', '#i': 'input' },
      ExpressionAttributeValues: {
        ':s': patch.status,
        ':r': patch.status === 'done' ? patch.result : null,
        ':m': patch.status === 'error' ? patch.message : null,
      },
    }),
  );
}
