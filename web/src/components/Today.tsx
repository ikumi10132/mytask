import { useMemo, useState } from 'react';
import { isOpen, isStale, sortedIntervals } from '../../../api/src/logic';
import { STALE_DAYS, type Task } from '../../../api/src/types';
import { api } from '../api';
import type { Shared } from '../App';
import { dateLabel, daysBetween, todayJst } from '../util';
import { IconBolt } from './Icons';
import { IntervalRow, TaskRow } from './TaskRow';

/** 今日の画面: 期限が近いタスク、「前回から何日」、放置しているタスクの確認 */
export function Today(props: Shared) {
  const { tasks, edit, go } = props;
  const today = todayJst();
  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const intervals = useMemo(() => sortedIntervals(tasks, today), [tasks, today]);
  const open = tasks.filter((t) => isOpen(t) && !t.someday);
  const dueSoon = open
    .filter((t) => t.due && daysBetween(today, t.due) <= 2)
    .sort((a, b) => (a.due! < b.due! ? -1 : 1));
  const stale = tasks.filter((t) => isStale(t, today));
  const attention = intervals.filter((s) => s.level !== 'ok').length;

  return (
    <>
      <div className="page-head">
        <div>
          <h1 className="page-title">今日</h1>
          <p className="muted small">{dateLabel(today)}</p>
        </div>
        <button className="btn btn-outline" onClick={() => go('energy')}>
          <IconBolt /> 今の元気度で選ぶ
        </button>
      </div>

      {stale.length > 0 && <StaleReview {...props} stale={stale} />}

      <section className="card">
        <div className="card-head">
          <h2 className="card-title">期限が近いタスク</h2>
          <button className="link-button" onClick={() => go('tasks')}>すべて ({open.length})</button>
        </div>
        {dueSoon.length === 0 ? (
          <p className="muted small">あさってまでが期限のタスクはありません。</p>
        ) : (
          <ul className="task-list">
            {dueSoon.map((t) => <TaskRow key={t.id} task={t} {...props} />)}
          </ul>
        )}
      </section>

      <section className="card">
        <div className="card-head">
          <h2 className="card-title">前回から何日</h2>
          {attention > 0 && <span className="badge">{attention}</span>}
        </div>
        {intervals.length === 0 ? (
          <div className="empty">
            <p className="small">
              「エアコンのフィルター掃除は 30 日ごと」のように、決まった日ではなく「そろそろ」やる家事を登録すると、前回から何日たったかがここ (とホーム画面のウィジェット) に出ます。
            </p>
            <button className="btn btn-primary" onClick={() => edit(undefined, 'interval')}>定期の家事を登録</button>
          </div>
        ) : (
          <ul className="interval-list">
            {intervals.map((s) => <IntervalRow key={s.id} status={s} task={byId.get(s.id)!} {...props} />)}
          </ul>
        )}
      </section>
    </>
  );
}

/** しばらく手を付けていないタスクを 1 件ずつ聞く */
function StaleReview({ stale, reload, toast, handleError, edit }: Shared & { stale: Task[] }) {
  const [busy, setBusy] = useState(false);
  const t = stale[0]!;
  const days = daysBetween(todayJst(new Date(t.touchedAt)), todayJst());

  const act = async (fn: () => Promise<unknown>, msg: string) => {
    setBusy(true);
    try {
      await fn();
      toast(msg);
      await reload();
    } catch (e) {
      handleError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card stale-card" aria-live="polite">
      <div className="card-head">
        <h2 className="card-title">このタスク、まだやりますか?</h2>
        <span className="muted small">あと {stale.length} 件</span>
      </div>
      <button className="stale-task" onClick={() => edit(t)}>
        <strong>{t.title}</strong>
        <span className="muted small">{days} 日間そのままです{t.due ? ` (期限 ${dateLabel(t.due)})` : ''}</span>
      </button>
      <div className="btn-row">
        <button className="btn btn-primary" disabled={busy} onClick={() => void act(() => api.keep(t.id, false), `「${t.title}」をもう ${STALE_DAYS} 日見守ります`)}>
          まだやる
        </button>
        <button className="btn btn-outline" disabled={busy} onClick={() => void act(() => api.keep(t.id, true), '「いつか」に移しました')}>
          いつか
        </button>
        <button
          className="btn btn-danger"
          disabled={busy}
          onClick={() => confirm(`「${t.title}」を削除しますか?`) && void act(() => api.deleteTask(t.id), '削除しました')}
        >
          やめる (削除)
        </button>
      </div>
    </section>
  );
}
