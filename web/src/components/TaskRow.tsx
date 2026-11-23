import { ENERGY_LABELS, type IntervalStatus, type Task } from '../../../api/src/types';
import { daysBetween, todayJst } from '../util';
import { dateLabel } from '../util';
import type { Shared } from '../App';
import { IconCheck } from './Icons';

/** 期限の表示: 今日 / 明日 / 3 日前 / 11/30 (日) */
export function dueLabel(due: string, today = todayJst()): { text: string; over: boolean } {
  const d = daysBetween(today, due);
  if (d === 0) return { text: '今日まで', over: true };
  if (d === 1) return { text: '明日まで', over: false };
  if (d < 0) return { text: `${-d} 日過ぎています`, over: true };
  return { text: `${dateLabel(due)} まで`, over: false };
}

const minutesLabel = (m: number) => (m < 60 ? `${m}分` : `${Math.round((m / 60) * 10) / 10}時間`);

/** 1 回やるタスクの行。左の丸で完了、右側を押すと編集 */
export function TaskRow({ task, edit, complete }: { task: Task } & Pick<Shared, 'edit' | 'complete'>) {
  const due = task.due ? dueLabel(task.due) : null;
  const done = !!task.doneAt;
  return (
    <li className={`task-row${done ? ' done' : ''}`}>
      <button className="check" aria-label={done ? '完了済み' : `「${task.title}」を完了`} disabled={done} onClick={() => complete(task)}>
        {done && <IconCheck size={16} />}
      </button>
      <button className="task-main" onClick={() => edit(task)}>
        <span className="task-title">{task.title}</span>
        <span className="task-meta">
          {due && <span className={due.over && !done ? 'tag tag-over' : 'tag'}>{due.text}</span>}
          {task.remindOn && !done && <span className="tag">🔔 {dateLabel(task.remindOn)}</span>}
          <span className={`energy energy-${task.energy}`}>{ENERGY_LABELS[task.energy]}</span>
          {task.minutes && <span>{minutesLabel(task.minutes)}</span>}
          {task.kakeibo && <span title="完了すると家計簿に記録">💴</span>}
          {task.auto?.type === 'battery' && <span title="おうちダッシュボードが作成">🔋</span>}
        </span>
      </button>
    </li>
  );
}

/** 「前回から何日」の行。目安に対する経過をバーで見せる */
export function IntervalRow({ status, task, edit, complete }: { status: IntervalStatus; task: Task } & Pick<Shared, 'edit' | 'complete'>) {
  const ratio = status.daysSince === null ? 1 : Math.min(1, status.daysSince / status.intervalDays);
  const sub =
    status.daysSince === null
      ? 'まだ記録がありません'
      : status.daysLeft! > 0
        ? `あと ${status.daysLeft} 日`
        : status.daysLeft === 0
          ? '今日が目安'
          : `${-status.daysLeft!} 日過ぎています`;
  return (
    <li className={`interval-row level-${status.level}`}>
      <button className="interval-main" onClick={() => edit(task)}>
        <span className="interval-head">
          <span className="task-title">{status.title}</span>
          <span className="interval-days num">
            {status.daysSince === null ? '—' : <><strong>{status.daysSince}</strong> / {status.intervalDays} 日</>}
          </span>
        </span>
        <span className="interval-track" aria-hidden="true">
          <span className="interval-fill" style={{ width: `${Math.max(4, ratio * 100)}%` }} />
        </span>
        <span className="task-meta">
          <span>{sub}</span>
          {task.kakeibo && <span title="完了すると家計簿に記録">💴</span>}
        </span>
      </button>
      <button className="btn btn-outline btn-small" onClick={() => complete(task)}>やった</button>
    </li>
  );
}
