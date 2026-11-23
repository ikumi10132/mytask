import { useMemo, useState } from 'react';
import { isOpen, sortedIntervals } from '../../../api/src/logic';
import type { Task } from '../../../api/src/types';
import type { Shared } from '../App';
import { todayJst } from '../util';
import { IntervalRow, TaskRow } from './TaskRow';

type View = 'open' | 'interval' | 'someday' | 'done';

/** 期限があるものは期限順、ないものは新しい順 */
const byDue = (a: Task, b: Task) => {
  if (a.due && b.due) return a.due < b.due ? -1 : a.due > b.due ? 1 : 0;
  if (a.due) return -1;
  if (b.due) return 1;
  return a.createdAt < b.createdAt ? 1 : -1;
};

export function TaskList(props: Shared) {
  const { tasks, edit } = props;
  const [view, setView] = useState<View>('open');
  const today = todayJst();
  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);

  const open = tasks.filter((t) => isOpen(t) && !t.someday).sort(byDue);
  const intervals = sortedIntervals(tasks, today);
  const someday = tasks.filter((t) => t.someday && (isOpen(t) || t.kind === 'interval'));
  const done = tasks
    .filter((t) => t.kind === 'once' && t.doneAt)
    .sort((a, b) => (a.doneAt! < b.doneAt! ? 1 : -1))
    .slice(0, 50);

  const views: [View, string, number][] = [
    ['open', 'やること', open.length],
    ['interval', '定期の家事', intervals.length],
    ['someday', 'いつか', someday.length],
    ['done', '完了', done.length],
  ];

  return (
    <>
      <div className="page-head">
        <h1 className="page-title">タスク一覧</h1>
        <button className="btn btn-primary pc-only" onClick={() => edit(undefined, view === 'interval' ? 'interval' : 'once')}>
          {view === 'interval' ? '定期の家事を登録' : 'タスクを追加'}
        </button>
      </div>
      <div className="segmented seg-grid" role="tablist">
        {views.map(([v, label, n]) => (
          <button key={v} role="tab" aria-selected={view === v} className={view === v ? 'active' : ''} onClick={() => setView(v)}>
            {label} <span className="num">{n}</span>
          </button>
        ))}
      </div>

      <section className="card">
        {view === 'open' && (open.length ? <ul className="task-list">{open.map((t) => <TaskRow key={t.id} task={t} {...props} />)}</ul> : <Empty text="やることはありません 🎉" />)}
        {view === 'interval' &&
          (intervals.length ? (
            <ul className="interval-list">{intervals.map((s) => <IntervalRow key={s.id} status={s} task={byId.get(s.id)!} {...props} />)}</ul>
          ) : (
            <Empty text="定期の家事はまだありません" />
          ))}
        {view === 'someday' &&
          (someday.length ? (
            <ul className="task-list">{someday.map((t) => <TaskRow key={t.id} task={t} {...props} />)}</ul>
          ) : (
            <Empty text="「いつか」に入れたタスクはありません" />
          ))}
        {view === 'done' &&
          (done.length ? (
            <>
              <ul className="task-list">{done.map((t) => <TaskRow key={t.id} task={t} {...props} />)}</ul>
              <p className="muted small">完了を取り消すときは「やったこと日記」から。最近の 50 件を表示しています。</p>
            </>
          ) : (
            <Empty text="完了したタスクはまだありません" />
          ))}
      </section>
    </>
  );
}

const Empty = ({ text }: { text: string }) => <p className="muted center-text">{text}</p>;
