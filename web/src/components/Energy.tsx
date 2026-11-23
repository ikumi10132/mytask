import { useMemo, useState } from 'react';
import { intervalStatus, pickForEnergy } from '../../../api/src/logic';
import type { Energy } from '../../../api/src/types';
import type { Shared } from '../App';
import { todayJst } from '../util';
import { IntervalRow, TaskRow } from './TaskRow';

const LEVELS: { id: Energy; emoji: string; label: string; hint: string }[] = [
  { id: 'light', emoji: '🫠', label: 'へとへと', hint: '軽いものだけ' },
  { id: 'normal', emoji: '🙂', label: 'ふつう', hint: '軽い・ふつう' },
  { id: 'heavy', emoji: '💪', label: '元気', hint: '重いものも' },
];
const TIMES: { label: string; minutes: number | null }[] = [
  { label: '5 分', minutes: 5 },
  { label: '15 分', minutes: 15 },
  { label: '30 分', minutes: 30 },
  { label: '1 時間', minutes: 60 },
  { label: 'たっぷり', minutes: null },
];

/** 今の元気度と使える時間を選ぶと、合うタスクだけを出す (計算は画面の中で行う) */
export function EnergyPage(props: Shared) {
  const [energy, setEnergy] = useState<Energy>(() => (localGet('mt.energy') as Energy) || 'normal');
  const [minutes, setMinutes] = useState<number | null>(() => {
    const v = localGet('mt.minutes');
    return v === null || v === '' ? 15 : v === 'null' ? null : Number(v);
  });
  const today = todayJst();
  const picks = useMemo(() => pickForEnergy(props.tasks, energy, minutes, today), [props.tasks, energy, minutes, today]);
  const top = picks.slice(0, 7);

  const chooseEnergy = (e: Energy) => {
    setEnergy(e);
    localSet('mt.energy', e);
  };
  const chooseMinutes = (m: number | null) => {
    setMinutes(m);
    localSet('mt.minutes', String(m));
  };

  return (
    <>
      <div className="page-head">
        <h1 className="page-title">今の元気度で選ぶ</h1>
      </div>

      <section className="card">
        <h2 className="card-title">今の元気は?</h2>
        <div className="energy-grid">
          {LEVELS.map((l) => (
            <button key={l.id} className={`energy-choice${energy === l.id ? ' active' : ''}`} onClick={() => chooseEnergy(l.id)} aria-pressed={energy === l.id}>
              <span className="energy-emoji">{l.emoji}</span>
              <strong>{l.label}</strong>
              <span className="small muted">{l.hint}</span>
            </button>
          ))}
        </div>
        <h2 className="card-title">使える時間は?</h2>
        <div className="chip-row">
          {TIMES.map((t) => (
            <button key={t.label} className={`chip-button${minutes === t.minutes ? ' active' : ''}`} onClick={() => chooseMinutes(t.minutes)}>
              {t.label}
            </button>
          ))}
        </div>
      </section>

      <section className="card">
        <div className="card-head">
          <h2 className="card-title">おすすめ</h2>
          <span className="muted small">{picks.length} 件が当てはまります</span>
        </div>
        {top.length === 0 ? (
          <p className="muted small">
            当てはまるタスクがありません。時間を長くするか、タスクに「重さ」と「目安の時間」を設定してみてください。今日は休むのもありです ☕
          </p>
        ) : (
          <ul className="task-list">
            {top.map((t) =>
              t.kind === 'interval' ? (
                <IntervalRow key={t.id} status={intervalStatus(t, today)} task={t} {...props} />
              ) : (
                <TaskRow key={t.id} task={t} {...props} />
              ),
            )}
          </ul>
        )}
        <p className="muted small">期限が近いもの → 目安を過ぎた家事 → 重いもの (元気なうちに) の順に並べています。時間が未設定のタスクは、時間では絞り込みません。</p>
      </section>
    </>
  );
}

// 前回選んだ元気度を覚えておく (使えないブラウザでは覚えないだけ)
function localGet(k: string): string | null {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
}
function localSet(k: string, v: string) {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* 何もしない */
  }
}
