import type {
  ApiToken,
  CompleteInput,
  CompleteResult,
  CreatedToken,
  DiarySummary,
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
  summary: (month: string) => call<{ summary: DiarySummary; text: string }>(`/summary?month=${month}`),

  kakeiboCategories: () => call<{ enabled: boolean; categories: KakeiboCategory[] }>('/kakeibo/categories'),

  tokens: () => call<ApiToken[]>('/tokens'),
  createToken: (name: string) => send<CreatedToken>('POST', '/tokens', { name }),
  deleteToken: (id: string) => send<{ ok: true }>('DELETE', `/tokens/${enc(id)}`),

  push: () => call<PushInfo>('/push'),
  subscribePush: (subscription: PushSubscriptionJSON, device: string) => send<{ ok: true }>('POST', '/push/subscriptions', { subscription, device }),
  unsubscribePush: (endpoint: string) => send<{ ok: true }>('POST', '/push/unsubscribe', { endpoint }),
  savePushSettings: (s: NotifySettings) => send<NotifySettings>('PUT', '/push/settings', s),
  testPush: () => send<{ sent: number }>('POST', '/push/test'),
};

export interface NotifySettings {
  remind: boolean;
  morning: boolean;
}
export interface PushInfo {
  publicKey: string;
  settings: NotifySettings;
  devices: number;
}
