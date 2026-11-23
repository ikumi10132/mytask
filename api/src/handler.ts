import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyEventV2WithJWTAuthorizer,
  APIGatewayProxyStructuredResultV2,
} from 'aws-lambda';
import * as db from './db.js';
import {
  daysBetween,
  diarySummary,
  dueTodayCount,
  groupsFromClaim,
  hourJst,
  isDate,
  isMonth,
  isOpen,
  isStale,
  parseAmount,
  pickForEnergy,
  sortedIntervals,
  summaryText,
  todayJst,
} from './logic.js';
import { isSubscription, pushStore } from './push.js';
import {
  ENERGIES,
  type CompleteResult,
  type DoneLog,
  type Energy,
  type KakeiboLink,
  type Task,
  type TaskKind,
  type WidgetData,
} from './types.js';

/** W-SSO のグループ。このグループの人 (と管理者) だけが使える */
const APP_GROUP = 'app-mytask';
const MAX_TASKS = 500;
const push = pushStore(process.env.TABLE_NAME ?? 'mytask');

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

const json = (statusCode: number, body: unknown): APIGatewayProxyStructuredResultV2 => ({
  statusCode,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  body: JSON.stringify(body),
});

function parseBody(event: APIGatewayProxyEventV2): Record<string, unknown> {
  if (!event.body) return {};
  const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
  try {
    const v = JSON.parse(raw) as unknown;
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    /* 下でエラーにする */
  }
  throw new HttpError(400, '本文は JSON オブジェクトで送ってください');
}

const str = (v: unknown, max = 100): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const energy = (v: unknown): Energy => (ENERGIES.includes(v as Energy) ? (v as Energy) : 'normal');
const kind = (v: unknown): TaskKind => (v === 'interval' ? 'interval' : 'once');

function intOrNull(v: unknown, min: number, max: number, label: string): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).normalize('NFKC'));
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${label}は ${min}〜${max} の整数で入力してください`);
  return n;
}

function isoOrNull(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  const t = typeof v === 'string' ? Date.parse(v) : NaN;
  if (Number.isNaN(t)) throw new HttpError(400, 'リマインドの日時が不正です');
  return new Date(t).toISOString();
}

function kakeiboLink(v: unknown): KakeiboLink | null {
  if (!v || typeof v !== 'object') return null;
  const b = v as Record<string, unknown>;
  let amount: number | null = null;
  if (b.amount !== null && b.amount !== undefined && b.amount !== '') {
    try {
      amount = parseAmount(b.amount);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
  }
  return { categoryId: str(b.categoryId, 40) || null, merchant: str(b.merchant, 100), amount };
}

/** 画面から届いたタスクを確かめる。old があれば編集 */
function validateTask(b: Record<string, unknown>, now: Date, old?: Task): Task {
  const title = str(b.title, 100);
  if (!title) throw new HttpError(400, 'タスク名を入力してください');
  const k = old?.kind ?? kind(b.kind); // 種類はあとから変えない (記録の意味が変わるため)
  const today = todayJst(now);
  const base = {
    id: old?.id ?? db.shortId(),
    title,
    memo: str(b.memo, 1000),
    kind: k,
    energy: energy(b.energy),
    minutes: intOrNull(b.minutes, 1, 24 * 60, '目安の時間'),
    someday: b.someday === true,
    touchedAt: now.toISOString(),
    kakeibo: kakeiboLink(b.kakeibo),
    createdAt: old?.createdAt ?? now.toISOString(),
  };
  if (k === 'interval') {
    const intervalDays = intOrNull(b.intervalDays, 1, 3650, '目安の日数');
    if (!intervalDays) throw new HttpError(400, '目安の日数を入力してください');
    let lastDoneOn = old?.lastDoneOn ?? null;
    if (b.lastDoneOn !== undefined) {
      lastDoneOn = b.lastDoneOn === null || b.lastDoneOn === '' ? null : isDate(b.lastDoneOn) ? b.lastDoneOn : lastDoneOn;
      if (lastDoneOn && lastDoneOn > today) throw new HttpError(400, '前回やった日に未来の日付は入れられません');
    }
    return { ...base, due: null, remindAt: null, doneAt: null, intervalDays, lastDoneOn };
  }
  const remindAt = isoOrNull(b.remindAt);
  // 過去の時刻のリマインドは送らない (編集で同じ時刻のままなら、そのまま残す)
  const keepRemind = remindAt && (remindAt > now.toISOString() || remindAt === old?.remindAt);
  return {
    ...base,
    due: isDate(b.due) ? b.due : null,
    remindAt: keepRemind ? remindAt : null,
    doneAt: old?.doneAt ?? null,
    intervalDays: null,
    lastDoneOn: null,
  };
}

/** タスクを完了する。once は完了済みに、interval は「前回やった日」を更新する。家計簿の連携があれば支出を記録 */
async function complete(uid: string, task: Task, b: Record<string, unknown>, now: Date): Promise<CompleteResult> {
  const today = todayJst(now);
  const date = isDate(b.date) && b.date <= today ? b.date : today;
  if (task.kind === 'once' && task.doneAt) throw new HttpError(400, 'このタスクはもう完了しています');

  let amount: number | null = null;
  let kakeiboTxId: string | null = null;
  let kakeiboError: string | undefined;
  if (task.kakeibo && b.amount !== null && b.amount !== undefined && b.amount !== '') {
    try {
      amount = parseAmount(b.amount);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    if (!db.kakeiboEnabled()) {
      kakeiboError = '家計簿と連携していないため、金額は記録しませんでした';
      amount = null;
    } else {
      try {
        kakeiboTxId = await db.createKakeiboExpense(uid, {
          date,
          amount,
          categoryId: task.kakeibo.categoryId,
          merchant: task.kakeibo.merchant || task.title,
          memo: 'MyTask! から記録',
        });
      } catch (e) {
        console.error('kakeibo: failed', (e as Error).message);
        kakeiboError = '家計簿に記録できませんでした。家計簿で手入力してください';
        amount = null;
      }
    }
  }

  const daysSince = task.kind === 'interval' && task.lastDoneOn ? Math.max(0, daysBetween(task.lastDoneOn, date)) : null;
  const log: DoneLog = {
    id: db.newLogId(date),
    date,
    taskId: task.id,
    title: task.title,
    kind: task.kind,
    energy: task.energy,
    minutes: task.minutes,
    daysSince,
    amount,
    kakeiboTxId,
    ...(task.kind === 'interval' && { prevLastDoneOn: task.lastDoneOn }),
    createdAt: now.toISOString(),
  };
  await db.putLog(uid, log);

  const next: Task =
    task.kind === 'interval'
      ? // 過去の日付で記録したときに、もっと新しい「前回」を巻き戻さない
        { ...task, lastDoneOn: task.lastDoneOn && task.lastDoneOn > date ? task.lastDoneOn : date, touchedAt: now.toISOString() }
      : { ...task, doneAt: now.toISOString(), remindAt: null, touchedAt: now.toISOString() };
  await db.putTask(uid, next, task);
  return { task: next, log, ...(kakeiboError && { kakeiboError }) };
}

/** やったこと日記から 1 件取り消す。タスクを完了前に戻し、家計簿に作った明細も消す */
async function undo(uid: string, log: DoneLog, now: Date): Promise<{ task: Task | null; kakeiboDeleted: boolean }> {
  const kakeiboDeleted = log.kakeiboTxId ? await db.deleteKakeiboExpense(uid, log.kakeiboTxId) : false;
  await db.deleteLog(uid, log.id);
  const task = await db.getTask(uid, log.taskId);
  if (!task) return { task: null, kakeiboDeleted };
  let next: Task | null = null;
  if (task.kind === 'once' && task.doneAt) next = { ...task, doneAt: null, touchedAt: now.toISOString() };
  if (task.kind === 'interval' && task.lastDoneOn === log.date) {
    // ほかに同じ日の記録が残っていれば、その日のまま
    const others = (await db.listLogs(uid)).filter((l) => l.taskId === task.id);
    const latest = others.map((l) => l.date).sort().at(-1) ?? null;
    next = { ...task, lastDoneOn: latest ?? log.prevLastDoneOn ?? null };
  }
  if (next) await db.putTask(uid, next, task);
  return { task: next ?? task, kakeiboDeleted };
}

// ---------- 画面から使う API (W-SSO のログイン必須) ----------

async function appRoute(event: APIGatewayProxyEventV2WithJWTAuthorizer, uid: string): Promise<APIGatewayProxyStructuredResultV2> {
  const id = event.pathParameters?.id ? decodeURIComponent(event.pathParameters.id) : '';
  const q = event.queryStringParameters ?? {};
  const now = new Date();
  await db.ensureUser(uid);

  const mustTask = async () => {
    const t = await db.getTask(uid, id);
    if (!t) throw new HttpError(404, 'タスクがありません');
    return t;
  };

  switch (event.routeKey) {
    // タスク
    case 'GET /tasks':
      return json(200, await db.listTasks(uid));
    case 'POST /tasks': {
      if ((await db.listTasks(uid)).length >= MAX_TASKS) throw new HttpError(400, `タスクは ${MAX_TASKS} 個までです。完了したものを消してください`);
      return json(201, await db.putTask(uid, validateTask(parseBody(event), now)));
    }
    case 'PUT /tasks/{id}': {
      const old = await mustTask();
      return json(200, await db.putTask(uid, validateTask(parseBody(event), now, old), old));
    }
    case 'DELETE /tasks/{id}':
      await db.deleteTask(uid, await mustTask());
      return json(200, { ok: true });
    case 'POST /tasks/{id}/complete':
      return json(200, await complete(uid, await mustTask(), parseBody(event), now));
    // 放置しているタスクの確認: 「まだやる」(放置のカウントを戻す) /「いつか」
    case 'POST /tasks/{id}/keep': {
      const old = await mustTask();
      const someday = parseBody(event).someday === true;
      return json(200, await db.putTask(uid, { ...old, someday: someday || old.someday, touchedAt: now.toISOString() }, old));
    }

    // 今の元気度に合うタスク
    case 'GET /pick': {
      const minutes = q.minutes ? Number(q.minutes) : null;
      return json(200, pickForEnergy(await db.listTasks(uid), energy(q.energy), Number.isFinite(minutes) ? minutes : null, todayJst(now)));
    }

    // やったこと日記
    case 'GET /logs': {
      if (!isMonth(q.month)) throw new HttpError(400, 'month=YYYY-MM を指定してください');
      return json(200, await db.listLogs(uid, q.month));
    }
    case 'DELETE /logs/{id}': {
      const log = await db.getLog(uid, id);
      if (!log) throw new HttpError(404, '記録がありません');
      return json(200, await undo(uid, log, now));
    }
    case 'GET /summary': {
      if (!isMonth(q.month)) throw new HttpError(400, 'month=YYYY-MM を指定してください');
      const summary = diarySummary(q.month, await db.listLogs(uid, q.month), await db.listTasks(uid));
      return json(200, { summary, text: summaryText(summary) });
    }

    // 家計簿のカテゴリー (完了したときに記録する先を選ぶ)
    case 'GET /kakeibo/categories':
      return json(200, { enabled: db.kakeiboEnabled(), categories: await db.listKakeiboCategories(uid) });

    // ショートカット・ウィジェット用トークン
    case 'GET /tokens':
      return json(200, await db.listTokens(uid));
    case 'POST /tokens': {
      if ((await db.listTokens(uid)).length >= 10) throw new HttpError(400, 'トークンは 10 個までです');
      return json(201, await db.createToken(uid, str(parseBody(event).name, 40) || 'iPhone'));
    }
    case 'DELETE /tokens/{id}':
      await db.deleteToken(uid, id);
      return json(200, { ok: true });

    // 通知 (Web プッシュ)
    case 'GET /push':
      return json(200, { publicKey: await push.publicKey(), settings: await push.settings(uid), devices: await push.deviceCount(uid) });
    case 'POST /push/subscriptions': {
      const b = parseBody(event);
      if (!isSubscription(b.subscription)) throw new HttpError(400, '通知の登録情報が不正です');
      if ((await push.deviceCount(uid)) >= 10) throw new HttpError(400, '通知を受け取る端末は 10 台までです');
      await push.subscribe(uid, b.subscription, str(b.device, 200));
      return json(201, { ok: true });
    }
    case 'POST /push/unsubscribe': {
      const endpoint = str(parseBody(event).endpoint, 2000);
      if (endpoint) await push.unsubscribe(uid, endpoint);
      return json(200, { ok: true });
    }
    case 'PUT /push/settings': {
      const b = parseBody(event);
      return json(200, await push.saveSettings(uid, { remind: b.remind === true, morning: b.morning === true }));
    }
    case 'POST /push/test':
      return json(200, { sent: await push.notify(uid, null, { title: 'MyTask!', body: 'テスト通知です。リマインドはこのように届きます', url: '/', tag: 'test' }) });

    default:
      throw new HttpError(404, 'Not Found');
  }
}

// ---------- iPhone のショートカット・ウィジェットから使う API (トークン認証) ----------

const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, '');

export function widgetData(tasks: Task[], now: Date): WidgetData {
  const today = todayJst(now);
  return { intervals: sortedIntervals(tasks, today), dueToday: dueTodayCount(tasks, today), updatedAt: now.toISOString() };
}

async function shortcutRoute(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  // トークンは Authorization ヘッダ、本文の token 項目、URL の ?token= のどれでもよい (kakeibo と同じ)
  const auth = (event.headers.authorization ?? '').replace(/^Bearer[\s　]+/i, '').trim();
  let body: Record<string, unknown> = {};
  try {
    body = parseBody(event);
  } catch {
    /* 本文が JSON でないときはヘッダか URL のトークンを使う */
  }
  const bodyToken = typeof body.token === 'string' ? body.token.trim() : '';
  const token = auth || bodyToken || (event.queryStringParameters?.token ?? '').trim();
  const uid = token ? await db.userIdFromToken(token) : undefined;
  if (!uid) throw new HttpError(401, 'トークンが無効です。MyTask! の設定画面で発行し直してください');
  await db.ensureUser(uid);
  const now = new Date();

  switch (event.routeKey) {
    // ホーム画面のウィジェット (Scriptable) が読む
    case 'GET /shortcut/widget':
      return json(200, widgetData(await db.listTasks(uid), now));

    // Siri / ショートカットからタスクを追加 (「MyTask に追加」)
    case 'POST /shortcut/tasks': {
      const title = str(body.title, 100);
      if (!title) throw new HttpError(400, 'タスク名がありません');
      if ((await db.listTasks(uid)).length >= MAX_TASKS) throw new HttpError(400, `タスクは ${MAX_TASKS} 個までです`);
      const task = validateTask({ title, memo: str(body.memo, 1000), due: body.due, energy: body.energy, minutes: body.minutes }, now);
      await db.putTask(uid, task);
      return json(201, { id: task.id, message: `「${title}」を追加しました` });
    }

    // Siri / ショートカットから完了 (「排水口掃除やった」)。名前が同じ (空白・全角半角は無視) タスクを探す
    case 'POST /shortcut/done': {
      const title = normalize(str(body.title, 100));
      if (!title) throw new HttpError(400, 'タスク名がありません');
      const tasks = (await db.listTasks(uid)).filter((t) => t.kind === 'interval' || isOpen(t));
      const hit = tasks.find((t) => normalize(t.title) === title) ?? tasks.find((t) => normalize(t.title).includes(title));
      if (!hit) return json(200, { ok: false, message: `「${str(body.title, 100)}」というタスクが見つかりませんでした` });
      const r = await complete(uid, hit, { amount: body.amount }, now);
      const extra = r.log.amount ? ` (家計簿に ${r.log.amount.toLocaleString('ja-JP')} 円)` : '';
      return json(200, { ok: true, message: `「${hit.title}」を完了しました${extra}${r.kakeiboError ? `。${r.kakeiboError}` : ''}` });
    }

    default:
      throw new HttpError(404, 'Not Found');
  }
}

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  try {
    if (event.routeKey.includes(' /shortcut/')) return await shortcutRoute(event);
    const claims = (event as APIGatewayProxyEventV2WithJWTAuthorizer).requestContext.authorizer?.jwt?.claims;
    const uid = typeof claims?.sub === 'string' ? claims.sub : undefined;
    if (!uid) throw new HttpError(401, 'ログインが必要です');
    const groups = groupsFromClaim(claims?.['cognito:groups']);
    if (!groups.includes('admin') && !groups.includes(APP_GROUP)) {
      throw new HttpError(403, 'MyTask! を使う権限がありません。ダッシュボード (apps.wakalabo.net) の管理者に追加してもらってください');
    }
    return await appRoute(event as APIGatewayProxyEventV2WithJWTAuthorizer, uid);
  } catch (e) {
    if (e instanceof HttpError) return json(e.status, { message: e.message });
    console.error(e);
    return json(500, { message: e instanceof Error ? e.message : 'エラーが発生しました' });
  }
}

// ---------- 5 分ごとに動く処理 (EventBridge) ----------

/** 朝のまとめの文。何もなければ null */
export function morningMessage(tasks: Task[], today: string): string | null {
  const due = dueTodayCount(tasks, today);
  const over = sortedIntervals(tasks, today).filter((s) => s.level === 'over');
  const stale = tasks.filter((t) => isStale(t, today)).length;
  const parts: string[] = [];
  if (due) parts.push(`期限が今日まで ${due} 件`);
  if (over.length) parts.push(`目安を過ぎた家事 ${over.length} 件 (${over.slice(0, 2).map((s) => s.title).join('、')}${over.length > 2 ? ' など' : ''})`);
  if (stale) parts.push(`しばらく手を付けていないタスク ${stale} 件`);
  return parts.length ? parts.join(' / ') : null;
}

export async function tick(now = new Date()): Promise<{ reminded: number; morning: number }> {
  let reminded = 0;
  for (const r of await db.dueReminders(now)) {
    const task = await db.getTask(r.uid, r.taskId);
    // 完了済み・削除済み・時刻が変わったものは送らない
    if (task && isOpen(task) && task.remindAt === r.remindAt) {
      reminded += await push.notify(r.uid, 'remind', {
        title: `⏰ ${task.title}`,
        body: task.due ? `期限: ${task.due.slice(5).replace('-', '/')}` : 'リマインドの時間です',
        url: '/',
        tag: `remind-${task.id}`,
      });
      await db.clearRemindAt(r.uid, task.id, r.remindAt);
    }
    await db.deleteReminder(r.sk);
  }

  // 朝 8 時 (日本時間) の最初の 1 回だけ、まとめを送る
  let morning = 0;
  const minute = now.getUTCMinutes();
  if (hourJst(now) === 8 && minute < 5) {
    const today = todayJst(now);
    for (const uid of await db.listUserIds()) {
      const body = morningMessage(await db.listTasks(uid), today);
      if (body) morning += await push.notify(uid, 'morning', { title: 'MyTask! 今日のタスク', body, url: '/', tag: `morning-${today}` });
    }
  }
  return { reminded, morning };
}
