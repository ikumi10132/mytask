import { useEffect, useState, type FormEvent } from 'react';
import { ENERGIES, ENERGY_LABELS, type Energy, type KakeiboCategory, type Task, type TaskInput } from '../../../api/src/types';
import { api } from '../api';
import { getConfig } from '../config';
import { toLocalInput, todayJst } from '../util';

interface Props {
  task?: Task;
  kind?: Task['kind'];
  onClose: () => void;
  onSaved: (message: string) => Promise<void>;
  handleError: (e: unknown) => void;
}

const MINUTE_CHOICES = [5, 15, 30, 60, 120];
const INTERVAL_CHOICES = [7, 14, 30, 60, 90, 180];

/** タスクの作成・編集 (スマホは下から出るシート、PC は中央のダイアログ) */
export function TaskForm({ task, kind: initialKind, onClose, onSaved, handleError }: Props) {
  const [kind, setKind] = useState<Task['kind']>(task?.kind ?? initialKind ?? 'once');
  const [title, setTitle] = useState(task?.title ?? '');
  const [memo, setMemo] = useState(task?.memo ?? '');
  const [energy, setEnergy] = useState<Energy>(task?.energy ?? 'normal');
  const [minutes, setMinutes] = useState(task?.minutes ? String(task.minutes) : '');
  const [due, setDue] = useState(task?.due ?? '');
  const [remindAt, setRemindAt] = useState(toLocalInput(task?.remindAt ?? null));
  const [intervalDays, setIntervalDays] = useState(task?.intervalDays ? String(task.intervalDays) : '30');
  const [lastDoneOn, setLastDoneOn] = useState(task?.lastDoneOn ?? '');
  const [someday, setSomeday] = useState(task?.someday ?? false);
  const [linkKakeibo, setLinkKakeibo] = useState(!!task?.kakeibo);
  const [categoryId, setCategoryId] = useState(task?.kakeibo?.categoryId ?? '');
  const [merchant, setMerchant] = useState(task?.kakeibo?.merchant ?? '');
  const [amount, setAmount] = useState(task?.kakeibo?.amount ? String(task.kakeibo.amount) : '');
  const [categories, setCategories] = useState<KakeiboCategory[] | null>(null);
  const [busy, setBusy] = useState(false);
  const kakeiboAvailable = getConfig().kakeibo;

  // 家計簿のカテゴリーは、連携をオンにしたときに読む
  useEffect(() => {
    if (!linkKakeibo || categories) return;
    api
      .kakeiboCategories()
      .then((r) => setCategories(r.categories))
      .catch((e) => {
        setCategories([]);
        handleError(e);
      });
  }, [linkKakeibo, categories, handleError]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const input: TaskInput = {
        title,
        memo,
        kind,
        energy,
        minutes: minutes ? Number(minutes) : null,
        due: kind === 'once' && due ? due : null,
        remindAt: kind === 'once' && remindAt ? new Date(remindAt).toISOString() : null,
        intervalDays: kind === 'interval' ? Number(intervalDays) : null,
        ...(kind === 'interval' && { lastDoneOn: lastDoneOn || null }),
        someday,
        kakeibo: linkKakeibo ? { categoryId: categoryId || null, merchant, amount: amount ? Number(amount.replace(/[^\d]/g, '')) : null } : null,
      };
      if (task) await api.updateTask(task.id, input);
      else await api.createTask(input);
      await onSaved(task ? '保存しました' : `「${title.trim()}」を追加しました`);
    } catch (err) {
      handleError(err);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!task || !confirm(`「${task.title}」を削除しますか? (やったこと日記の記録は残ります)`)) return;
    setBusy(true);
    try {
      await api.deleteTask(task.id);
      await onSaved('削除しました');
    } catch (err) {
      handleError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <form className="sheet" onClick={(e) => e.stopPropagation()} onSubmit={submit} aria-label="タスクの入力">
        <div className="sheet-head">
          <button type="button" className="btn btn-ghost btn-small" onClick={onClose}>閉じる</button>
          <h2>{task ? 'タスクの編集' : 'タスクを追加'}</h2>
          <span />
        </div>

        {!task && (
          <div className="segmented" role="group" aria-label="種類">
            <button type="button" className={kind === 'once' ? 'active' : ''} onClick={() => setKind('once')}>1 回やること</button>
            <button type="button" className={kind === 'interval' ? 'active' : ''} onClick={() => setKind('interval')}>定期の家事 (前回から何日)</button>
          </div>
        )}

        <label className="field">
          タスク名
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={100} required autoFocus={!task}
            placeholder={kind === 'interval' ? '例: エアコンのフィルター掃除' : '例: 歯医者の予約'} />
        </label>

        {kind === 'interval' ? (
          <>
            <div className="field">
              目安の日数 (この日数がたったらやる)
              <div className="chip-row">
                {INTERVAL_CHOICES.map((d) => (
                  <button type="button" key={d} className={`chip-button${intervalDays === String(d) ? ' active' : ''}`} onClick={() => setIntervalDays(String(d))}>
                    {d} 日
                  </button>
                ))}
                <input className="input input-inline" inputMode="numeric" value={intervalDays} onChange={(e) => setIntervalDays(e.target.value.replace(/[^\d]/g, ''))} aria-label="日数" />
                <span className="small">日ごと</span>
              </div>
            </div>
            <label className="field">
              前回やった日 {task ? '' : '(分かれば)'}
              <input type="date" className="input" value={lastDoneOn} max={todayJst()} onChange={(e) => setLastDoneOn(e.target.value)} />
            </label>
          </>
        ) : (
          <div className="field-row">
            <label className="field">
              期限
              <input type="date" className="input" value={due} onChange={(e) => setDue(e.target.value)} />
            </label>
            <label className="field">
              リマインド
              <input type="datetime-local" className="input" value={remindAt} onChange={(e) => setRemindAt(e.target.value)} />
            </label>
          </div>
        )}

        <div className="field">
          重さ (今の元気度で選ぶときに使います)
          <div className="segmented">
            {ENERGIES.map((e) => (
              <button type="button" key={e} className={energy === e ? 'active' : ''} onClick={() => setEnergy(e)}>
                {ENERGY_LABELS[e]}
              </button>
            ))}
          </div>
        </div>

        <div className="field">
          目安の時間
          <div className="chip-row">
            <button type="button" className={`chip-button${minutes === '' ? ' active' : ''}`} onClick={() => setMinutes('')}>未設定</button>
            {MINUTE_CHOICES.map((m) => (
              <button type="button" key={m} className={`chip-button${minutes === String(m) ? ' active' : ''}`} onClick={() => setMinutes(String(m))}>
                {m < 60 ? `${m} 分` : `${m / 60} 時間`}
              </button>
            ))}
          </div>
        </div>

        <label className="field">
          メモ
          <textarea className="input" rows={2} value={memo} onChange={(e) => setMemo(e.target.value)} maxLength={1000} />
        </label>

        <label className="switch-row">
          <span>
            <strong>いつかやる</strong>
            <span className="muted small"> 今日の画面や元気度の候補に出さず、放置の確認もしません</span>
          </span>
          <input type="checkbox" role="switch" checked={someday} onChange={(e) => setSomeday(e.target.checked)} />
        </label>

        {kakeiboAvailable && (
          <div className="link-box">
            <label className="switch-row">
              <span>
                <strong>完了したら家計簿に記録</strong>
                <span className="muted small"> 完了するときに金額を入れると、MyKakeibo! に支出として入ります</span>
              </span>
              <input type="checkbox" role="switch" checked={linkKakeibo} onChange={(e) => setLinkKakeibo(e.target.checked)} />
            </label>
            {linkKakeibo && (
              <>
                <label className="field">
                  家計簿のカテゴリー
                  <select className="input" value={categoryId} onChange={(e) => setCategoryId(e.target.value)} disabled={!categories}>
                    <option value="">未分類 (家計簿の「未確認」に入る)</option>
                    {categories?.map((c) => (
                      <option key={c.id} value={c.id}>{c.icon} {c.label}</option>
                    ))}
                  </select>
                </label>
                <div className="field-row">
                  <label className="field">
                    店名
                    <input className="input" value={merchant} onChange={(e) => setMerchant(e.target.value)} placeholder="空ならタスク名" maxLength={100} />
                  </label>
                  <label className="field">
                    いつもの金額
                    <input className="input" inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d]/g, ''))} placeholder="毎回入れる" />
                  </label>
                </div>
              </>
            )}
          </div>
        )}

        {task && (
          <button type="button" className="btn btn-danger" disabled={busy} onClick={() => void remove()}>このタスクを削除</button>
        )}

        <div className="sheet-foot">
          <button type="submit" className="btn btn-primary btn-block btn-large" disabled={busy || !title.trim()}>保存する</button>
        </div>
      </form>
    </div>
  );
}
