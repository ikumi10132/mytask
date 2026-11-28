import { useEffect, useState } from 'react';
import type { ApiToken, CreatedToken } from '../../../api/src/types';
import { api } from '../api';
import type { Shared } from '../App';
import { logout } from '../auth';
import { getConfig } from '../config';
import { widgetScript } from '../widget-script';
import { IconCopy } from './Icons';
import { copyToClipboard } from '../util';

export function Settings(props: Shared) {
  return (
    <>
      <div className="page-head">
        <h1 className="page-title">設定</h1>
      </div>
      <Tokens {...props} />
      <section className="card phone-only">
        <button className="btn btn-ghost" onClick={() => logout()}>ログアウト</button>
      </section>
    </>
  );
}

async function copyText(text: string, toast: Shared['toast']) {
  try {
    await copyToClipboard(text);
    toast('コピーしました');
  } catch {
    toast('コピーできませんでした。長押ししてコピーしてください', true);
  }
}

/** ウィジェットとショートカット用のトークン。作成直後だけ本体を見せる (保存はハッシュのみ) */
function Tokens({ toast, handleError }: Shared) {
  const [tokens, setTokens] = useState<ApiToken[] | null>(null);
  const [created, setCreated] = useState<CreatedToken | null>(null);
  const [name, setName] = useState('iPhone');
  const [busy, setBusy] = useState(false);
  const apiUrl = getConfig().apiUrl;

  const load = () => api.tokens().then(setTokens).catch(handleError);
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const create = async () => {
    setBusy(true);
    try {
      setCreated(await api.createToken(name.trim() || 'iPhone'));
      await load();
    } catch (e) {
      handleError(e);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (t: ApiToken) => {
    if (!confirm(`「${t.name}」のトークンを削除しますか? このトークンを使っているウィジェットとショートカットは動かなくなります`)) return;
    try {
      await api.deleteToken(t.id);
      if (created?.id === t.id) setCreated(null);
      await load();
    } catch (e) {
      handleError(e);
    }
  };

  return (
    <>
      <section className="card">
        <h2 className="card-title">ウィジェット・ショートカット用のトークン</h2>
        <p className="small">
          iPhone のホーム画面のウィジェット・朝のお知らせと、Siri・ショートカットからタスクを追加・完了するときに使います。
          MyTask! のログインとは別の合言葉で、MyTask! のこれらの操作にしか使えません。
        </p>
        <div className="token-create">
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={40} aria-label="トークンの名前" />
          <button className="btn btn-primary" disabled={busy} onClick={() => void create()}>発行する</button>
        </div>
        {created && (
          <div className="info-box">
            <strong>トークンを発行しました (この画面を閉じると二度と表示されません)</strong>
            <code className="token-value">{created.token}</code>
            <div className="btn-row">
              <button className="btn btn-small btn-outline" onClick={() => void copyText(created.token, toast)}><IconCopy size={16} /> トークンをコピー</button>
              <button className="btn btn-small btn-primary" onClick={() => void copyText(widgetScript(apiUrl, created.token, location.origin), toast)}>
                <IconCopy size={16} /> ウィジェットのスクリプトをコピー
              </button>
            </div>
          </div>
        )}
        {tokens && tokens.length > 0 && (
          <ul className="list">
            {tokens.map((t) => (
              <li key={t.id} className="cat-row">
                <span className="grow">
                  {t.name}
                  <span className="muted small"> 最後に使った日: {t.lastUsedAt ? new Date(t.lastUsedAt).toLocaleDateString('ja-JP') : 'まだ'}</span>
                </span>
                <button className="btn btn-ghost btn-small" onClick={() => void remove(t)}>削除</button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card">
        <h2 className="card-title">朝 9 時のお知らせ (iPhone のオートメーション)</h2>
        <p className="small">
          今日が期限のタスク・「知らせる日」にしたタスク・目安を過ぎた家事・しばらく手を付けていないタスクを、毎朝 iPhone に通知します。
          通知は iPhone のショートカット App が出すので、AWS 側には通知の仕組みを置いていません。
        </p>
        <ol className="steps small">
          <li>上でトークンを発行してコピーする</li>
          <li>ショートカット App →「オートメーション」→「+」→「時刻」→ 午前 9:00・毎日・「すぐに実行」</li>
          <li>アクション「URL の内容を取得」: URL に <code>{apiUrl}/shortcut/today</code>、ヘッダに <code>Authorization</code> = <code>Bearer トークン</code></li>
          <li>アクション「辞書の値を取得」: キー <code>message</code></li>
          <li>アクション「もし」: 「辞書の値」が「値がある」なら →「通知を表示」(本文は「辞書の値」)</li>
        </ol>
        <p className="muted small">何もない日は通知しません。時刻は好きな時間に変えられます。</p>
        <button className="btn btn-small btn-outline" onClick={() => void copyText(`${apiUrl}/shortcut/today`, toast)}><IconCopy size={16} /> お知らせ用の URL をコピー</button>
      </section>

      <section className="card">
        <h2 className="card-title">ホーム画面のウィジェット (前回から何日)</h2>
        <ol className="steps small">
          <li>App Store で無料アプリ <strong>Scriptable</strong> を入れる</li>
          <li>上でトークンを発行し、「ウィジェットのスクリプトをコピー」を押す</li>
          <li>Scriptable で右上の「+」→ 貼り付け → 上の名前を「MyTask」にして「Done」</li>
          <li>ホーム画面を長押し →「編集」→「ウィジェットを追加」→ Scriptable を選ぶ (小・中・大、ロック画面の長方形に対応)</li>
          <li>置いたウィジェットを長押し →「ウィジェットを編集」→ Script で「MyTask」を選ぶ</li>
        </ol>
        <p className="muted small">更新の間隔は iOS が決めます (おおむね 15〜60 分ごと)。電波がないときは前回の内容を出します。</p>
      </section>

      <section className="card">
        <h2 className="card-title">Siri・ショートカットから使う</h2>
        <p className="small">ショートカット App で次のように作ると、「Hey Siri, MyTask に追加」のように話しかけて使えます。</p>
        <div className="info-box small">
          <strong>タスクを追加する</strong>
          <span>1.「入力を要求」(テキスト、質問: 何をやる?)</span>
          <span>2.「URL の内容を取得」URL: <code>{apiUrl}/shortcut/tasks</code></span>
          <span>　方法: POST / ヘッダ: <code>Authorization</code> = <code>Bearer トークン</code></span>
          <span>　本文を要求: JSON、<code>title</code> = 指定された入力</span>
          <span>3.「通知を表示」で結果の <code>message</code> を出す</span>
        </div>
        <div className="info-box small">
          <strong>定期の家事を「やった」にする</strong>
          <span>URL を <code>{apiUrl}/shortcut/done</code> に、<code>title</code> を家事の名前 (「排水口掃除」など) にします。</span>
          <span>家計簿と連携しているタスクは、<code>amount</code> に金額を入れると家計簿にも記録されます。</span>
        </div>
        <button className="btn btn-small btn-outline" onClick={() => void copyText(`${apiUrl}/shortcut/tasks`, toast)}><IconCopy size={16} /> 追加用の URL をコピー</button>
      </section>
    </>
  );
}
