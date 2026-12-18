import type {
  ApiToken,
  CompleteInput,
  CompleteResult,
  CreatedToken,
  DoneLog,
  KakeiboCategory,
  Task,
  TaskInput,
} from '../../api/src/types';
import { getAccessToken } from './auth';
import { getConfig } from './config';

export class AuthError extends Error {}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const token = await getAccessToken();
  if (!token) throw new AuthError('ログインが必要です');
  const res = await fetch(`${getConfig().apiUrl}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  });
  if (res.status === 401) throw new AuthError('ログインの有効期限が切れました');
  const body = (await res.json().catch(() => ({}))) as T & { message?: string };
  if (!res.ok) throw new Error(body.message ?? `エラーが発生しました (${res.status})`);
  return body;
}

const send = <T>(method: string, path: string, body?: unknown) =>
  call<T>(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
const enc = encodeURIComponent;

/** AI の依頼 (api/src/ai-jobs.ts の AiJobView と同じ形) */
interface AiJobView { id: string; status: 'pending' | 'done' | 'error'; result?: unknown; message?: string }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** API Gateway は 30 秒で切れるので、依頼だけ送って結果を数秒ごとに取りに行く */
async function waitJob<R>(job: AiJobView): Promise<R> {
  const started = Date.now();
  let cur = job;
  while (cur.status === 'pending') {
    if (Date.now() - started > 3 * 60_000) throw new Error('AI の答えが返ってきませんでした。もう一度お試しください');
    await sleep(2500);
    cur = await call<AiJobView>(`/ai/jobs/${enc(job.id)}`);
  }
  if (cur.status === 'error') throw new Error(cur.message ?? 'AI でエラーが発生しました');
  return cur.result as R;
}

export const api = {
  tasks: () => call<Task[]>('/tasks'),
  createTask: (t: TaskInput) => send<Task>('POST', '/tasks', t),
  updateTask: (id: string, t: TaskInput) => send<Task>('PUT', `/tasks/${enc(id)}`, t),
  deleteTask: (id: string) => send<{ ok: true }>('DELETE', `/tasks/${enc(id)}`),
  complete: (id: string, input: CompleteInput) => send<CompleteResult>('POST', `/tasks/${enc(id)}/complete`, input),
  /** 放置の確認:「まだやる」(someday: false) /「いつか」(someday: true) */
  keep: (id: string, someday: boolean) => send<Task>('POST', `/tasks/${enc(id)}/keep`, { someday }),

  logs: (month: string) => call<DoneLog[]>(`/logs?month=${month}`),
  undo: (id: string) => send<{ task: Task | null; kakeiboDeleted: boolean }>('DELETE', `/logs/${enc(id)}`),

  kakeiboCategories: () => call<{ enabled: boolean; categories: KakeiboCategory[] }>('/kakeibo/categories'),

  tokens: () => call<ApiToken[]>('/tokens'),
  createToken: (name: string) => send<CreatedToken>('POST', '/tokens', { name }),
  deleteToken: (id: string) => send<{ ok: true }>('DELETE', `/tokens/${enc(id)}`),

  /** 日記の集計 (タスク名・メモなし) を AI に送って、ふりかえりをもらう */
  aiReflect: async (summary: string, question: string) =>
    waitJob<{ text: string }>(await send<AiJobView>('POST', '/ai/reflect', { summary, question })),
};
