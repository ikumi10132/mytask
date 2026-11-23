import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type { Task } from '../../api/src/types';
import { api, AuthError } from './api';
import { handleRedirect, isLoggedIn, login, logout } from './auth';
import { CompleteDialog } from './components/CompleteDialog';
import { Diary } from './components/Diary';
import { EnergyPage } from './components/Energy';
import { IconBolt, IconBook, IconGear, IconList, IconLogout, IconPlus, IconSun } from './components/Icons';
import { Settings } from './components/Settings';
import { TaskForm } from './components/TaskForm';
import { TaskList } from './components/TaskList';
import { Today } from './components/Today';
import { loadConfig } from './config';

type Phase = { name: 'loading' } | { name: 'login' } | { name: 'ready' } | { name: 'error'; message: string };

export function App() {
  const [phase, setPhase] = useState<Phase>({ name: 'loading' });

  useEffect(() => {
    (async () => {
      try {
        await loadConfig();
        handleRedirect();
        setPhase(isLoggedIn() ? { name: 'ready' } : { name: 'login' });
      } catch (e) {
        setPhase({ name: 'error', message: e instanceof Error ? e.message : String(e) });
      }
    })();
  }, []);

  if (phase.name === 'loading') return <div className="center muted">読み込み中…</div>;
  if (phase.name === 'error') {
    return (
      <div className="center">
        <p className="error-text">{phase.message}</p>
        <button className="btn" onClick={() => location.reload()}>再読み込み</button>
      </div>
    );
  }
  if (phase.name === 'login') {
    return (
      <div className="center login">
        <img src="/icon.svg" alt="" width={64} height={64} />
        <h1>MyTask!</h1>
        <button className="btn btn-primary btn-wide" onClick={() => login()}>W-SSO でログイン</button>
      </div>
    );
  }
  return <Main onAuthError={() => setPhase({ name: 'login' })} />;
}

export type Tab = 'today' | 'tasks' | 'energy' | 'diary' | 'settings';

const NAV: { id: Tab; label: string; short: string; icon: ReactNode }[] = [
  { id: 'today', label: '今日', short: '今日', icon: <IconSun /> },
  { id: 'tasks', label: 'タスク一覧', short: '一覧', icon: <IconList /> },
  { id: 'energy', label: '今の元気度で選ぶ', short: '元気度', icon: <IconBolt /> },
  { id: 'diary', label: 'やったこと日記', short: '日記', icon: <IconBook /> },
  { id: 'settings', label: '設定', short: '設定', icon: <IconGear /> },
];

export interface Shared {
  tasks: Task[];
  /** タスクを変更したあとに呼ぶ */
  reload: () => Promise<void>;
  /** 作成 (task なし) / 編集の画面を開く。kind を渡すと、その種類で作る */
  edit: (task?: Task, kind?: Task['kind']) => void;
  /** 完了する。家計簿と連携しているタスクは金額を聞く */
  complete: (task: Task) => void;
  toast: (text: string, error?: boolean) => void;
  handleError: (e: unknown) => void;
  go: (tab: Tab) => void;
}

const initialTab = (): Tab => {
  const t = new URLSearchParams(location.search).get('tab');
  return NAV.some((n) => n.id === t) ? (t as Tab) : 'today';
};

function Main({ onAuthError }: { onAuthError: () => void }) {
  const [tab, setTab] = useState<Tab>(initialTab);
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [editing, setEditing] = useState<{ task?: Task; kind?: Task['kind'] } | null>(null);
  const [completing, setCompleting] = useState<Task | null>(null);
  const [toastMsg, setToastMsg] = useState<{ text: string; error?: boolean } | null>(null);
  const [diaryVersion, setDiaryVersion] = useState(0);

  const toast = useCallback((text: string, error = false) => {
    setToastMsg({ text, error });
    window.setTimeout(() => setToastMsg((t) => (t?.text === text ? null : t)), 3500);
  }, []);

  const handleError = useCallback(
    (e: unknown) => {
      if (e instanceof AuthError) return onAuthError();
      toast(e instanceof Error ? e.message : String(e), true);
    },
    [onAuthError, toast],
  );

  const reload = useCallback(async () => {
    try {
      setTasks(await api.tasks());
      setDiaryVersion((v) => v + 1);
    } catch (e) {
      handleError(e);
    }
  }, [handleError]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // 画面に戻ってきたら読み直す (日付が変わると「前回から何日」も変わるため)
  useEffect(() => {
    const onVisible = () => document.visibilityState === 'visible' && void reload();
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [reload]);

  // 通知を押したとき (サービスワーカーから) 画面を切り替える
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const data = e.data as { type?: string; url?: string };
      if (data?.type !== 'open' || !data.url) return;
      const t = new URL(data.url).searchParams.get('tab');
      if (NAV.some((n) => n.id === t)) setTab(t as Tab);
      void reload();
    };
    navigator.serviceWorker?.addEventListener('message', onMessage);
    return () => navigator.serviceWorker?.removeEventListener('message', onMessage);
  }, [reload]);

  const go = (t: Tab) => {
    setTab(t);
    window.scrollTo({ top: 0 });
  };

  if (!tasks) return <div className="center muted">読み込み中…</div>;

  const shared: Shared = {
    tasks,
    reload,
    edit: (task, kind) => setEditing({ task, kind }),
    complete: (task) => setCompleting(task),
    toast,
    handleError,
    go,
  };

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <img src="/icon.svg" alt="" width={36} height={36} />
          <div className="brand-text">
            <strong>MyTask!</strong>
          </div>
        </div>
        <button className="btn btn-primary btn-block" onClick={() => setEditing({})}>
          <IconPlus /> タスクを追加
        </button>
        <nav className="side-nav">
          {NAV.map((n) => (
            <button key={n.id} className={tab === n.id ? 'active' : ''} onClick={() => go(n.id)}>
              {n.icon}
              <span className="grow">{n.label}</span>
            </button>
          ))}
        </nav>
        <div className="side-foot">
          <div className="side-nav">
            <button onClick={() => logout()}>
              <IconLogout />
              <span>ログアウト</span>
            </button>
          </div>
        </div>
      </aside>

      <main className="main">
        {tab === 'today' && <Today {...shared} />}
        {tab === 'tasks' && <TaskList {...shared} />}
        {tab === 'energy' && <EnergyPage {...shared} />}
        {tab === 'diary' && <Diary {...shared} version={diaryVersion} />}
        {tab === 'settings' && <Settings {...shared} />}
      </main>

      {/* スマホ: 追加ボタンは右下に浮かせる */}
      <button className="fab phone-only" aria-label="タスクを追加" onClick={() => setEditing({})}>
        <IconPlus size={26} />
      </button>
      <nav className="tabbar">
        {NAV.map((n) => (
          <button key={n.id} className={tab === n.id ? 'active' : ''} onClick={() => go(n.id)}>
            {n.icon}
            <span>{n.short}</span>
          </button>
        ))}
      </nav>

      {editing && (
        <TaskForm
          task={editing.task}
          kind={editing.kind}
          onClose={() => setEditing(null)}
          onSaved={async (msg) => {
            setEditing(null);
            toast(msg);
            await reload();
          }}
          handleError={handleError}
        />
      )}
      {completing && (
        <CompleteDialog
          key={completing.id}
          task={completing}
          onClose={() => setCompleting(null)}
          onDone={async (msg, error) => {
            setCompleting(null);
            toast(msg, error);
            await reload();
          }}
          handleError={handleError}
        />
      )}
      {toastMsg && (
        <div className={`toast${toastMsg.error ? ' toast-error' : ''}`} role="status">
          {toastMsg.text}
        </div>
      )}
    </div>
  );
}
