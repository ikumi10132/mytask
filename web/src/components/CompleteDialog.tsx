import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { Task } from '../../../api/src/types';
import { api } from '../api';
import { todayJst, yen } from '../util';

interface Props {
  task: Task;
  onClose: () => void;
  onDone: (message: string, error?: boolean) => Promise<void>;
  handleError: (e: unknown) => void;
}

/**
 * 完了の確認。家計簿と連携しているタスクは金額を、定期の家事はやった日 (今日 / 昨日) を聞く。
 * どちらでもないタスクは、この画面を出さずにすぐ完了する (QuickComplete)
 */
export function CompleteDialog({ task, onClose, onDone, handleError }: Props) {
  const [amount, setAmount] = useState(task.kakeibo?.amount ? String(task.kakeibo.amount) : '');
  const [yesterday, setYesterday] = useState(false);
  const [busy, setBusy] = useState(false);
  const needsDialog = !!task.kakeibo || task.kind === 'interval';

  const run = async (withAmount: boolean) => {
    setBusy(true);
    try {
      const d = new Date();
      if (yesterday) d.setDate(d.getDate() - 1);
      const r = await api.complete(task.id, {
        date: todayJst(d),
        amount: withAmount && amount ? Number(amount) : null,
      });
      if (r.kakeiboError) await onDone(`完了しました。${r.kakeiboError}`, true);
      else await onDone(r.log.amount ? `完了しました。家計簿に ${yen(r.log.amount)} を記録しました` : `「${task.title}」を完了しました`);
    } catch (e) {
      handleError(e);
      setBusy(false);
      if (!needsDialog) onClose();
    }
  };

  // 確認がいらないタスクは、すぐに完了する (取り消しは日記から)。開発時の StrictMode で 2 回送らないよう ref で守る
  const started = useRef(false);
  useEffect(() => {
    if (needsDialog || started.current) return;
    started.current = true;
    void run(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (!needsDialog) return null;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(true);
  };

  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <form className="sheet" onClick={(e) => e.stopPropagation()} onSubmit={submit} aria-label="完了">
        <div className="sheet-head">
          <button type="button" className="btn btn-ghost btn-small" onClick={onClose}>閉じる</button>
          <h2>完了する</h2>
          <span />
        </div>
        <p className="complete-title">{task.title}</p>

        {task.kind === 'interval' && (
          <div className="field">
            やった日
            <div className="segmented">
              <button type="button" className={!yesterday ? 'active' : ''} onClick={() => setYesterday(false)}>今日</button>
              <button type="button" className={yesterday ? 'active' : ''} onClick={() => setYesterday(true)}>昨日</button>
            </div>
          </div>
        )}

        {task.kakeibo && (
          <label className="field">
            家計簿に記録する金額
            <div className="amount-input">
              <span>¥</span>
              <input className="input" inputMode="numeric" value={amount} autoFocus onChange={(e) => setAmount(e.target.value.replace(/[^\d]/g, ''))} placeholder="0" />
            </div>
            <span className="muted small">空のままなら家計簿には記録しません</span>
          </label>
        )}

        <div className="sheet-foot">
          <button type="submit" className="btn btn-primary btn-block btn-large" disabled={busy}>
            {task.kakeibo && amount ? `完了して ${yen(Number(amount))} を記録` : '完了する'}
          </button>
        </div>
      </form>
    </div>
  );
}
