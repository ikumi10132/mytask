// API と画面で共有する型

/** タスクの重さ。「今の元気度」で絞り込むときに使う */
export type Energy = 'light' | 'normal' | 'heavy';
export const ENERGIES: readonly Energy[] = ['light', 'normal', 'heavy'];
export const ENERGY_LABELS: Record<Energy, string> = { light: '軽い', normal: 'ふつう', heavy: '重い' };

/**
 * once: 1 回やれば終わるタスク (期限・リマインドあり)
 * interval: 「前回から何日」で管理する家事 (完了するとカウントが 0 に戻る)
 */
export type TaskKind = 'once' | 'interval';

/** 完了したときに家計簿 (MyKakeibo!) に支出として記録する設定 */
export interface KakeiboLink {
  /** 家計簿のカテゴリー id。null なら未分類 (家計簿の「未確認」に入る) */
  categoryId: string | null;
  /** 家計簿の店名に入れる (空ならタスク名) */
  merchant: string;
  /** よく使う金額 (完了するときの入力欄の初期値)。null なら毎回入れる */
  amount: number | null;
}

export interface Task {
  id: string;
  title: string;
  memo: string;
  kind: TaskKind;
  energy: Energy;
  /** 目安の時間 (分)。null は未設定 */
  minutes: number | null;

  // ---- once ----
  /** 期限 YYYY-MM-DD */
  due: string | null;
  /** 知らせてほしい日 YYYY-MM-DD。その日の朝 9 時のまとめ (iPhone のオートメーション) に出る */
  remindOn: string | null;
  /** 完了した日時 (ISO 8601)。未完了は null */
  doneAt: string | null;

  // ---- interval ----
  /** 目安の日数 (この日数がたったらやる) */
  intervalDays: number | null;
  /** 最後にやった日 YYYY-MM-DD。まだ一度もやっていなければ null */
  lastDoneOn: string | null;

  /** 「いつかやる」に入れたタスク。放置の確認や元気度の候補から外す */
  someday: boolean;
  /** 最後に手を入れた日時 (作成・編集・「まだやる」)。放置しているかの判断に使う */
  touchedAt: string;
  /** 家計簿と連携するタスク。未設定なら連携しない */
  kakeibo: KakeiboLink | null;
  /** ほかのアプリが自動で作ったタスク (おうちダッシュボードの電池切れなど)。同じものを二重に作らないために使う */
  auto?: AutoSource | null;
  createdAt: string;
}

export interface AutoSource {
  type: 'battery';
  /** 機器の id (例 switchbot:XXXX) */
  deviceId: string;
}

export type TaskInput = Pick<Task, 'title' | 'memo' | 'kind' | 'energy' | 'minutes' | 'due' | 'remindOn' | 'intervalDays' | 'someday' | 'kakeibo'> & {
  /** interval のときだけ。初めて登録するときに「前回やった日」を入れられる */
  lastDoneOn?: string | null;
};

/** やったこと日記の 1 件 (タスクを完了するたびに残る) */
export interface DoneLog {
  /** "YYYY-MM-DD_xxxx" の形 */
  id: string;
  date: string;
  taskId: string;
  title: string;
  kind: TaskKind;
  energy: Energy;
  minutes: number | null;
  /** interval のとき: 前回から何日たってやったか */
  daysSince: number | null;
  /** 家計簿に記録した金額と明細の id */
  amount: number | null;
  kakeiboTxId: string | null;
  /** interval のとき: 完了する前の「最後にやった日」(取り消したときに戻すため) */
  prevLastDoneOn?: string | null;
  createdAt: string;
}

/** 完了するときに送る内容 */
export interface CompleteInput {
  /** 完了した日 (省略時は今日)。interval で「昨日やった」を記録するときなど */
  date?: string;
  /** 家計簿に記録する金額。連携していないタスクでは無視 */
  amount?: number | null;
}

export interface CompleteResult {
  task: Task | null;
  log: DoneLog;
  /** 家計簿に記録できなかったときの理由 (タスクの完了自体は成功している) */
  kakeiboError?: string;
}

/** 家計簿のカテゴリー (選択肢に出すため。kakeibo の Category の一部) */
export interface KakeiboCategory {
  id: string;
  name: string;
  parentId: string | null;
  icon: string;
  label: string;
}

/** 「前回から何日」の状態 (画面とウィジェットで共通) */
export interface IntervalStatus {
  id: string;
  title: string;
  intervalDays: number;
  /** 前回から何日。一度もやっていなければ null */
  daysSince: number | null;
  /** あと何日 (マイナスは超過)。一度もやっていなければ null */
  daysLeft: number | null;
  /** ok: 余裕あり / soon: 8 割を過ぎた / over: 目安を過ぎた・まだやっていない */
  level: 'ok' | 'soon' | 'over';
}

export interface WidgetData {
  intervals: IntervalStatus[];
  /** 今日が期限・期限切れの once タスクの数 */
  dueToday: number;
  updatedAt: string;
}

/** 朝のまとめ (iPhone のオートメーションが通知に出す)・おうちダッシュボードの表示に使う */
export interface TodayData {
  /** 通知にそのまま出せる文。何もなければ空文字 */
  message: string;
  /** 今日が期限・期限切れのタスク */
  due: { id: string; title: string; due: string }[];
  /** 今日知らせる日にしたタスク */
  remind: { id: string; title: string }[];
  /** 目安を過ぎた家事 */
  over: IntervalStatus[];
  /** しばらく手を付けていないタスクの数 */
  stale: number;
}

/** おうちダッシュボードから送られてくる、電池残量の少ない機器 */
export interface BatteryDevice {
  id: string;
  name: string;
  /** % */
  battery: number;
}

/** この % 以下になったら電池交換のタスクを作る */
export const BATTERY_THRESHOLD = 20;

/** やったこと日記の集計 (書き出して Claude に貼る用。タスク名・メモは含めない) */
export interface DiarySummary {
  month: string;
  total: number;
  activeDays: number;
  byEnergy: Record<Energy, number>;
  byKind: Record<TaskKind, number>;
  totalMinutes: number;
  /** 曜日ごとの件数 (0 = 日曜) */
  byWeekday: number[];
  /** 「前回から何日」タスクの、目安に対する実際の間隔の平均 (1.0 = 目安どおり)。データがなければ null */
  intervalRatio: number | null;
  /** 家計簿に記録した合計額 */
  kakeiboTotal: number;
}

export interface ApiToken {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt?: string;
}

/** 作成直後だけトークン本体を返す (保存しているのはハッシュのみ) */
export interface CreatedToken extends ApiToken {
  token: string;
}

/** 放置しているとみなす日数 */
export const STALE_DAYS = 14;
