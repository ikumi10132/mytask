import { useEffect, useMemo, useState } from 'react';
import { diarySummary, summaryText } from '../../../api/src/logic';
import { ENERGY_LABELS, type DoneLog } from '../../../api/src/types';
import { api } from '../api';
import type { Shared } from '../App';
import { KAKEIBO_URL } from '../config';
import { addMonths, dateLabel, monthLabel, thisMonth, yen, copyToClipboard } from '../util';
import { IconCopy, IconSparkle } from './Icons';

/** やったこと日記: 完了の記録を日ごとに見る。集計値だけを AI (Bedrock の Claude) に送ってふりかえりをもらえる。書き出して自分で Claude に貼ることもできる */
export function Diary({ tasks, reload, toast, handleError, version }: Shared & { version: number }) {
  const [month, setMonth] = useState(thisMonth);
  const [logs, setLogs] = useState<DoneLog[] | null>(null);
  const [showExport, setShowExport] = useState(false);
  const [question, setQuestion] = useState('');
  const [asking, setAsking] = useState(false);
  const [answer, setAnswer] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setLogs(null);
    setAnswer(null);
    api
      .logs(month)
      .then((l) => alive && setLogs(l))
      .catch(handleError);
    return () => {
      alive = false;
    };
  }, [month, version, handleError]);

  const undo = async (l: DoneLog) => {
    const extra = l.kakeiboTxId ? '\n家計簿に記録した明細も削除します。' : '';
    if (!confirm(`「${l.title}」の完了を取り消しますか?${extra}`)) return;
    try {
      const r = await api.undo(l.id);
      toast(l.kakeiboTxId && !r.kakeiboDeleted ? '取り消しました (家計簿の明細はすでに削除されていました)' : '取り消しました');
      await reload();
    } catch (e) {
      handleError(e);
    }
  };

  const copy = async () => {
    if (!summary) return;
    try {
      await copyToClipboard(summary.text);
      toast('コピーしました。Claude に貼り付けて、ふりかえりを頼めます');
    } catch {
      toast('コピーできませんでした。文字を長押ししてコピーしてください', true);
    }
  };

  const askAi = async () => {
    if (!summary || asking) return;
    setAsking(true);
    setAnswer(null);
    try {
      const res = await api.aiReflect(summary.text, question.trim());
      setAnswer(res.text);
    } catch (e) {
      handleError(e);
    } finally {
      setAsking(false);
    }
  };

  // 集計は画面の中で計算する (API を呼ぶ回数を増やさない)
  const summary = useMemo(() => {
    if (!logs) return null;
    const s = diarySummary(month, logs, tasks);
    return { summary: s, text: summaryText(s) };
  }, [logs, month, tasks]);
  const days = logs ? groupByDay(logs) : [];
  const s = summary?.summary;
  const isCurrent = month >= thisMonth();

  return (
    <>
      <div className="page-head">
        <div className="month-nav">
          <button className="btn-icon" aria-label="前の月" onClick={() => setMonth((m) => addMonths(m, -1))}>‹</button>
          <h1 className="month-label">{monthLabel(month)}</h1>
          <button className="btn-icon" aria-label="次の月" disabled={isCurrent} onClick={() => setMonth((m) => addMonths(m, 1))}>›</button>
        </div>
        <button className="btn btn-outline" disabled={!summary} onClick={() => setShowExport((v) => !v)}>AI でふりかえり</button>
      </div>

      {s && (
        <div className="kpis">
          <div className="kpi">
            <span className="kpi-label">やったこと</span>
            <span className="kpi-value">{s.total} 件</span>
            <span className="kpi-sub">{s.activeDays} 日間</span>
          </div>
          <div className="kpi">
            <span className="kpi-label">重さ別</span>
            <span className="kpi-value small-kpi">軽 {s.byEnergy.light} / 普 {s.byEnergy.normal} / 重 {s.byEnergy.heavy}</span>
          </div>
          <div className="kpi">
            <span className="kpi-label">定期の家事の間隔</span>
            <span className="kpi-value">{s.intervalRatio === null ? '—' : `× ${s.intervalRatio}`}</span>
            <span className="kpi-sub">目安どおり = × 1.0</span>
          </div>
          <div className="kpi">
            <span className="kpi-label">家計簿に記録</span>
            <span className="kpi-value">{yen(s.kakeiboTotal)}</span>
          </div>
        </div>
      )}

      {showExport && summary && (
        <section className="card">
          <div className="card-head">
            <h2 className="card-title">ふりかえり (集計)</h2>
            <button className="btn btn-small btn-outline" onClick={() => void copy()}><IconCopy size={16} /> コピー</button>
          </div>
          <p className="muted small">集計値だけです (タスク名・メモは含みません)。AI にはこの文章を送ります。コピーして自分で Claude に貼ることもできます。</p>
          <textarea className="input export-text" readOnly value={summary.text} rows={9} />
          <label className="field">
            <span>AI に聞きたいこと (空なら「ふりかえりと来月へのアドバイス」)</span>
            <input className="input" value={question} maxLength={300} placeholder="例: 週末に偏らないようにするには？" onChange={(e) => setQuestion(e.target.value)} />
          </label>
          <button className="btn btn-primary" disabled={asking || s?.total === 0} onClick={() => void askAi()}>
            <IconSparkle size={18} /> {asking ? 'AI が考えています…' : 'AI に聞く'}
          </button>
          <p className="muted small">Amazon Bedrock の Claude を使います。1 日 10 回までです。</p>
          {asking && <div className="ai-progress" role="progressbar" aria-label="AI が考えています" />}
        </section>
      )}

      {showExport && answer && (
        <section className="card" aria-live="polite">
          <h2 className="card-title">AI のふりかえり</h2>
          <div className="ai-answer">{answer}</div>
          <p className="muted small">AI の答えは間違うことがあります。</p>
        </section>
      )}

      <section className="card">
        <h2 className="card-title">記録</h2>
        {!logs && <p className="muted small">読み込み中…</p>}
        {logs && logs.length === 0 && <p className="muted small">この月に完了したタスクはありません。</p>}
        {days.map(([date, items]) => (
          <div key={date} className="day">
            <div className="day-head">
              <span>{dateLabel(date)}</span>
              <span>{items.length} 件</span>
            </div>
            <ul className="log-list">
              {items.map((l) => (
                <li key={l.id} className="log-row">
                  <span className="log-icon" aria-hidden="true">{l.kind === 'interval' ? '🔁' : '✅'}</span>
                  <span className="tx-main">
                    <span className="tx-title">{l.title}</span>
                    <span className="tx-meta">
                      {ENERGY_LABELS[l.energy]}
                      {l.minutes ? ` ・ ${l.minutes} 分` : ''}
                      {l.daysSince !== null ? ` ・ 前回から ${l.daysSince} 日` : ''}
                      {l.amount ? (
                        <>
                          {' ・ '}
                          <a href={KAKEIBO_URL} target="_blank" rel="noreferrer">家計簿 {yen(l.amount)}</a>
                        </>
                      ) : null}
                    </span>
                  </span>
                  <button className="btn btn-ghost btn-small" onClick={() => void undo(l)}>取り消す</button>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </section>
    </>
  );
}

function groupByDay(logs: DoneLog[]): [string, DoneLog[]][] {
  const map = new Map<string, DoneLog[]>();
  for (const l of logs) map.set(l.date, [...(map.get(l.date) ?? []), l]);
  return [...map.entries()];
}
