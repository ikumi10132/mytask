// DynamoDB に依存しない純粋な処理 (テストしやすいように分けている)
import { ENERGIES, STALE_DAYS, type DiarySummary, type DoneLog, type Energy, type IntervalStatus, type Task, type TodayData } from './types.js';

/** 日本時間の今日を YYYY-MM-DD で返す */
export function todayJst(now = new Date()): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(now);
}

export const isDate = (s: unknown): s is string =>
  typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));

export const isMonth = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);

/** a から b まで何日か (日付だけで数える。b が後ならプラス) */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/**
 * ショートカットや画面から届く金額を整数の円にする。
 * 例: "¥1,234" / "1,234円" / "1234.00" / 1234
 */
export function parseAmount(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const n = Math.round(Math.abs(raw));
    if (n <= 0) throw new Error('金額が不正です');
    return n;
  }
  if (typeof raw !== 'string') throw new Error('金額がありません');
  const s = raw.normalize('NFKC').replace(/[,\s]/g, '');
  const m = s.match(/\d+(?:\.\d+)?/);
  if (!m) throw new Error(`金額を読み取れません: ${raw}`);
  const n = Math.round(Number(m[0]));
  if (!Number.isFinite(n) || n <= 0) throw new Error(`金額が不正です: ${raw}`);
  if (n > 10_000_000) throw new Error('金額が大きすぎます');
  return n;
}

/** Cognito のグループの claim ("[admin app-mytask]" のような文字や配列) を配列にする */
export function groupsFromClaim(claim: unknown): string[] {
  if (Array.isArray(claim)) return claim.map(String);
  if (typeof claim !== 'string') return [];
  return claim
    .replace(/^\[|\]$/g, '')
    .split(/[\s,]+/)
    .map((s) => s.replace(/^"|"$/g, ''))
    .filter(Boolean);
}

// ---------- 前回から何日 ----------

/** 目安の 8 割を過ぎたら「そろそろ」 */
const SOON_RATIO = 0.8;

export function intervalStatus(t: Pick<Task, 'id' | 'title' | 'intervalDays' | 'lastDoneOn'>, today: string): IntervalStatus {
  const intervalDays = t.intervalDays ?? 1;
  if (!t.lastDoneOn) return { id: t.id, title: t.title, intervalDays, daysSince: null, daysLeft: null, level: 'over' };
  const daysSince = Math.max(0, daysBetween(t.lastDoneOn, today));
  const daysLeft = intervalDays - daysSince;
  const level = daysSince >= intervalDays ? 'over' : daysSince >= intervalDays * SOON_RATIO ? 'soon' : 'ok';
  return { id: t.id, title: t.title, intervalDays, daysSince, daysLeft, level };
}

/** 目安に対してどれだけたったか (大きいほど急ぐ)。一度もやっていないものは一番上 */
const urgency = (s: IntervalStatus) => (s.daysSince === null ? Number.POSITIVE_INFINITY : s.daysSince / s.intervalDays);

export function sortedIntervals(tasks: Task[], today: string): IntervalStatus[] {
  return tasks
    .filter((t) => t.kind === 'interval' && !t.someday)
    .map((t) => intervalStatus(t, today))
    .sort((a, b) => urgency(b) - urgency(a) || a.title.localeCompare(b.title, 'ja'));
}

// ---------- once タスク ----------

export const isOpen = (t: Task) => t.kind === 'once' && !t.doneAt;

/** 今日が期限か、期限を過ぎている未完了のタスクの数 */
export const dueTodayCount = (tasks: Task[], today: string) =>
  tasks.filter((t) => isOpen(t) && !t.someday && t.due && t.due <= today).length;

/**
 * 放置しているタスク: 未完了・「いつか」ではない・STALE_DAYS 日以上手を入れていない・期限がまだ先ではない。
 * (期限が先のタスクは、寝かせているだけなので聞かない)
 */
export function isStale(t: Task, today: string): boolean {
  if (!isOpen(t) || t.someday) return false;
  if (t.due && t.due > today) return false;
  return daysBetween(todayJst(new Date(t.touchedAt)), today) >= STALE_DAYS;
}

// ---------- 朝のまとめ ----------

/**
 * 今日やること (iPhone のオートメーションが朝 9 時に通知に出す・おうちダッシュボードに出す)。
 * message は通知の本文にそのまま使える。何もなければ空文字 (オートメーション側で通知しない)
 */
export function todayData(tasks: Task[], today: string): TodayData {
  const open = tasks.filter((t) => isOpen(t) && !t.someday);
  const due = open
    .filter((t) => t.due && t.due <= today)
    .sort((a, b) => (a.due! < b.due! ? -1 : 1))
    .map((t) => ({ id: t.id, title: t.title, due: t.due! }));
  const remind = open.filter((t) => t.remindOn && t.remindOn <= today && !due.some((d) => d.id === t.id)).map((t) => ({ id: t.id, title: t.title }));
  const over = sortedIntervals(tasks, today).filter((s) => s.level === 'over');
  const stale = tasks.filter((t) => isStale(t, today)).length;

  const names = (xs: { title: string }[]) => xs.slice(0, 3).map((x) => x.title).join('、') + (xs.length > 3 ? ` ほか ${xs.length - 3} 件` : '');
  const lines: string[] = [];
  if (due.length) lines.push(`期限: ${names(due)}`);
  if (remind.length) lines.push(`今日やる: ${names(remind)}`);
  if (over.length) lines.push(`目安を過ぎた家事: ${names(over)}`);
  if (stale) lines.push(`しばらく手を付けていないタスク ${stale} 件`);
  return { message: lines.join('\n'), due, remind, over, stale };
}

// ---------- 今の元気度 ----------

const energyRank = (e: Energy) => ENERGIES.indexOf(e);

/**
 * 今の元気度と使える時間に合うタスク。
 * 元気度より重いもの、時間が分かっていて使える時間を超えるものは除く。
 * 並び順: 期限が近い → 「前回から何日」で急ぐもの → 重いもの (元気なうちに) → 短いもの
 */
export function pickForEnergy(tasks: Task[], energy: Energy, minutes: number | null, today: string): Task[] {
  const max = energyRank(energy);
  const fits = (t: Task) => energyRank(t.energy) <= max && (minutes === null || t.minutes === null || t.minutes <= minutes);
  const candidates = tasks.filter((t) => !t.someday && fits(t) && (isOpen(t) || t.kind === 'interval'));
  const score = (t: Task): number => {
    if (t.kind === 'once') {
      if (!t.due) return 0;
      const d = daysBetween(today, t.due);
      return d <= 0 ? 100 : Math.max(0, 50 - d);
    }
    const s = intervalStatus(t, today);
    if (s.level === 'ok') return -1; // まだ余裕がある家事は、ほかに何もないときだけ
    return s.daysSince === null ? 60 : 40 + Math.min(40, (s.daysSince / s.intervalDays) * 20);
  };
  return candidates
    .filter((t) => score(t) >= 0 || candidates.length <= 3)
    .sort(
      (a, b) =>
        score(b) - score(a) ||
        energyRank(b.energy) - energyRank(a.energy) ||
        (a.minutes ?? 999) - (b.minutes ?? 999) ||
        a.title.localeCompare(b.title, 'ja'),
    );
}

// ---------- やったこと日記 ----------

/** 集計だけを返す (タスク名・メモ・金額の内訳は含めない) */
export function diarySummary(month: string, logs: DoneLog[], tasks: Pick<Task, 'id' | 'intervalDays'>[]): DiarySummary {
  const inMonth = logs.filter((l) => l.date.startsWith(month));
  const byEnergy: Record<Energy, number> = { light: 0, normal: 0, heavy: 0 };
  const byKind = { once: 0, interval: 0 };
  const byWeekday = [0, 0, 0, 0, 0, 0, 0];
  const ratios: number[] = [];
  const intervalOf = new Map(tasks.map((t) => [t.id, t.intervalDays]));
  for (const l of inMonth) {
    byEnergy[l.energy]++;
    byKind[l.kind]++;
    const wd = new Date(`${l.date}T00:00:00Z`).getUTCDay();
    byWeekday[wd] = (byWeekday[wd] ?? 0) + 1;
    const iv = intervalOf.get(l.taskId);
    if (l.kind === 'interval' && l.daysSince !== null && iv) ratios.push(l.daysSince / iv);
  }
  return {
    month,
    total: inMonth.length,
    activeDays: new Set(inMonth.map((l) => l.date)).size,
    byEnergy,
    byKind,
    totalMinutes: inMonth.reduce((s, l) => s + (l.minutes ?? 0), 0),
    byWeekday,
    intervalRatio: ratios.length ? Math.round((ratios.reduce((a, b) => a + b, 0) / ratios.length) * 100) / 100 : null,
    kakeiboTotal: inMonth.reduce((s, l) => s + (l.amount ?? 0), 0),
  };
}

/** Claude に貼る用の文章。集計値だけ */
export function summaryText(s: DiarySummary): string {
  const wd = ['日', '月', '火', '水', '木', '金', '土'];
  return [
    `# MyTask! ${s.month} のふりかえり (集計値のみ)`,
    `- 完了したタスク: ${s.total} 件 (1 回きり ${s.byKind.once} / 定期の家事 ${s.byKind.interval})`,
    `- タスクをこなした日: ${s.activeDays} 日`,
    `- 重さ別: 軽い ${s.byEnergy.light} / ふつう ${s.byEnergy.normal} / 重い ${s.byEnergy.heavy}`,
    `- 目安の時間の合計: ${s.totalMinutes} 分`,
    `- 曜日別: ${s.byWeekday.map((n, i) => `${wd[i]} ${n}`).join(' / ')}`,
    `- 定期の家事の実際の間隔 (目安 = 1.0): ${s.intervalRatio ?? 'データなし'}`,
    `- 家計簿に記録した金額の合計: ${s.kakeiboTotal.toLocaleString('ja-JP')} 円`,
  ].join('\n');
}
