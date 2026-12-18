import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyEventV2WithJWTAuthorizer,
  APIGatewayProxyStructuredResultV2,
} from 'aws-lambda';
import * as db from './db.js';
import { daysBetween, dueTodayCount, groupsFromClaim, isDate, isMonth, isOpen, parseAmount, sortedIntervals, todayData, todayJst } from './logic.js';
import { stillAllowed } from './access.js';
import { AiLimitError, jobView, startJob, useQuota } from './ai-jobs.js';
import { QUESTION_MAX, SUMMARY_MAX, type ReflectInput } from './ai-tasks.js';
import {
  BATTERY_THRESHOLD,
  ENERGIES,
  type BatteryDevice,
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
    auto: old?.auto ?? null,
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
    return { ...base, due: null, remindOn: null, doneAt: null, intervalDays, lastDoneOn };
  }
  return {
    ...base,
    due: isDate(b.due) ? b.due : null,
    remindOn: isDate(b.remindOn) ? b.remindOn : null,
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
      : { ...task, doneAt: now.toISOString(), touchedAt: now.toISOString() };
  await db.putTask(uid, next);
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
  if (next) await db.putTask(uid, next);
  return { task: next ?? task, kakeiboDeleted };
}

function parseDevices(v: unknown): BatteryDevice[] {
  if (!Array.isArray(v)) throw new HttpError(400, 'devices は配列で送ってください');
  return v.slice(0, 100).flatMap((d) => {
    const x = d as Record<string, unknown>;
    const id = str(x.id, 100);
    const name = str(x.name, 50);
    const battery = typeof x.battery === 'number' && Number.isFinite(x.battery) ? x.battery : NaN;
    return id && name && !Number.isNaN(battery) ? [{ id, name, battery }] : [];
  });
}

/** 電池が BATTERY_THRESHOLD % 以下の機器ごとに「〇〇の電池交換」を作る。作ったタスクを返す */
async function batteryTasks(uid: string, devices: unknown, now: Date): Promise<{ created: Task[] }> {
  const low = parseDevices(devices).filter((d) => d.battery <= BATTERY_THRESHOLD);
  if (!low.length) return { created: [] };
  const tasks = await db.listTasks(uid);
  const pending = new Set(tasks.filter((t) => isOpen(t) && t.auto?.type === 'battery').map((t) => t.auto!.deviceId));
  const created: Task[] = [];
  for (const d of low) {
    if (pending.has(d.id)) continue;
    const task: Task = {
      ...validateTask({ title: `${d.name}の電池交換`, memo: `おうちダッシュボードで電池残量 ${d.battery}% を検知しました`, energy: 'light', minutes: 5 }, now),
      auto: { type: 'battery', deviceId: d.id },
    };
    await db.putTask(uid, task);
    created.push(task);
  }
  return { created };
}

// ---------- 画面から使う API (W-SSO のログイン必須) ----------

/** AI のふりかえりは 1 人 1 日この回数まで (費用の上がりすぎを防ぐ) */
const AI_DAILY_LIMIT = 10;

async function appRoute(event: APIGatewayProxyEventV2WithJWTAuthorizer, uid: string): Promise<APIGatewayProxyStructuredResultV2> {
  const id = event.pathParameters?.id ? decodeURIComponent(event.pathParameters.id) : '';
  const q = event.queryStringParameters ?? {};
  const now = new Date();

  const mustTask = async () => {
    const t = await db.getTask(uid, id);
    if (!t) throw new HttpError(404, 'タスクがありません');
    return t;
  };

  switch (event.routeKey) {
    // AI のふりかえり (集計値だけを Bedrock の Claude に送る。1 人 1 日 10 回まで)
    case 'POST /ai/reflect': {
      const b = parseBody(event);
      const summary = typeof b.summary === 'string' ? b.summary.trim() : '';
      const question = typeof b.question === 'string' ? b.question.trim() : '';
      if (!summary) throw new HttpError(400, '集計がありません');
      if (summary.length > SUMMARY_MAX) throw new HttpError(400, '集計が長すぎます');
      if (question.length > QUESTION_MAX) throw new HttpError(400, `聞きたいことは ${QUESTION_MAX} 文字までにしてください`);
      try {
        await useQuota(uid, AI_DAILY_LIMIT);
      } catch (e) {
        if (e instanceof AiLimitError) throw new HttpError(429, e.message);
        throw e;
      }
      const input: ReflectInput = { summary, question };
      return json(202, await startJob('reflect', uid, input));
    }
    case 'GET /ai/jobs/{id}': {
      const job = await jobView(id, uid);
      if (!job) throw new HttpError(404, 'AI の依頼が見つかりません');
      return json(200, job);
    }
    // タスク
    case 'GET /tasks':
      return json(200, await db.listTasks(uid));
    case 'POST /tasks': {
      if ((await db.listTasks(uid)).length >= MAX_TASKS) throw new HttpError(400, `タスクは ${MAX_TASKS} 個までです。完了したものを消してください`);
      return json(201, await db.putTask(uid, validateTask(parseBody(event), now)));
    }
    case 'PUT /tasks/{id}': {
      const old = await mustTask();
      return json(200, await db.putTask(uid, validateTask(parseBody(event), now, old)));
    }
    case 'DELETE /tasks/{id}':
      await db.deleteTask(uid, (await mustTask()).id);
      return json(200, { ok: true });
    case 'POST /tasks/{id}/complete':
      return json(200, await complete(uid, await mustTask(), parseBody(event), now));
    // 放置しているタスクの確認: 「まだやる」(放置のカウントを戻す) /「いつか」
    case 'POST /tasks/{id}/keep': {
      const old = await mustTask();
      const someday = parseBody(event).someday === true;
      return json(200, await db.putTask(uid, { ...old, someday: someday || old.someday, touchedAt: now.toISOString() }));
    }

    // 今日やること (おうちダッシュボードが表示する)
    case 'GET /today':
      return json(200, todayData(await db.listTasks(uid), todayJst(now)));

    // おうちダッシュボードから: 電池の少ない機器の電池交換タスクを作る (同じ機器の未完了のタスクがあれば作らない)
    case 'POST /auto/battery':
      return json(200, await batteryTasks(uid, parseBody(event).devices, now));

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
  // ダッシュボードで停止・削除・権限を外された人のトークンは使えなくする
  if (!(await stillAllowed(uid))) {
    throw new HttpError(403, 'MyTask! を使う権限がないため、このトークンは使えません。ダッシュボード (apps.wakalabo.net) の管理者に確認してください');
  }
  const now = new Date();

  switch (event.routeKey) {
    // ホーム画面のウィジェット (Scriptable) が読む
    case 'GET /shortcut/widget':
      return json(200, widgetData(await db.listTasks(uid), now));

    // 朝 9 時に iPhone のオートメーションが読んで、message を通知に出す (空なら通知しない)
    case 'GET /shortcut/today':
      return json(200, todayData(await db.listTasks(uid), todayJst(now)));

    // Siri / ショートカットからタスクを追加 (「MyTask に追加」)
    case 'POST /shortcut/tasks': {
      const title = str(body.title, 100);
      if (!title) throw new HttpError(400, 'タスク名がありません');
      if ((await db.listTasks(uid)).length >= MAX_TASKS) throw new HttpError(400, `タスクは ${MAX_TASKS} 個までです`);
      const task = validateTask({ title, memo: str(body.memo, 1000), due: body.due, remindOn: body.remindOn, energy: body.energy, minutes: body.minutes }, now);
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

/**
 * 画面に返してよいエラー文か。アプリが自分で投げた Error (日本語の説明) だけを返し、
 * AWS の SDK のエラー (アカウント ID や ARN が入ることがある) やプログラムの誤り (TypeError など) は返さない
 */
const publicMessage = (e: unknown) =>
  e instanceof Error && e.constructor === Error ? e.message : 'サーバーでエラーが発生しました。時間をおいてもう一度お試しください';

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
    return json(500, { message: publicMessage(e) });
  }
}
