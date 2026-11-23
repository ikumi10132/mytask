/**
 * iPhone のホーム画面のウィジェット (無料アプリ Scriptable で動かす JavaScript)。
 * 設定画面でトークンを発行したときに、API の URL とトークンを埋め込んだものを作ってコピーしてもらう。
 * 「前回から何日」の家事を、急ぐ順に色分けして出す。押すと MyTask! を開く
 */
export function widgetScript(apiUrl: string, token: string, siteUrl: string): string {
  return `// MyTask! ウィジェット (Scriptable 用)
// このスクリプトには MyTask! のトークンが入っています。人に渡さないでください。
// 使わなくなったら MyTask! の設定画面でトークンを削除してください。
const API = ${JSON.stringify(apiUrl)};
const TOKEN = ${JSON.stringify(token)};
const SITE = ${JSON.stringify(siteUrl)};

const COLORS = {
  over: new Color('#d93f3f'),
  soon: new Color('#d98a00'),
  ok: new Color('#2e9e5b'),
};
const TEXT = Color.dynamic(new Color('#1a1a1c'), new Color('#f2f2f7'));
const MUTED = Color.dynamic(new Color('#6b6b70'), new Color('#a1a1a8'));

async function load() {
  const req = new Request(API + '/shortcut/widget');
  req.headers = { Authorization: 'Bearer ' + TOKEN };
  req.timeoutInterval = 15;
  const data = await req.loadJSON();
  if (!data.intervals) throw new Error(data.message || '読み込めませんでした');
  // 読めたら保存しておき、電波がないときは前回の内容を出す
  FileManager.local().writeString(FileManager.local().joinPath(FileManager.local().documentsDirectory(), 'mytask-widget.json'), JSON.stringify(data));
  return data;
}

function cached() {
  const fm = FileManager.local();
  const p = fm.joinPath(fm.documentsDirectory(), 'mytask-widget.json');
  return fm.fileExists(p) ? JSON.parse(fm.readString(p)) : null;
}

function label(s) {
  if (s.daysSince === null) return 'まだ';
  return s.daysSince + '/' + s.intervalDays + '日';
}

const family = config.widgetFamily || 'medium';
const max = { small: 4, medium: 5, large: 12, accessoryRectangular: 3 }[family] || 5;
const w = new ListWidget();
w.url = SITE;
w.backgroundColor = Color.dynamic(new Color('#ffffff'), new Color('#1c1c1e'));
w.setPadding(12, 14, 12, 14);

let data = null;
let error = null;
try {
  data = await load();
} catch (e) {
  error = e.message;
  data = cached();
}

if (family === 'accessoryRectangular') {
  // ロック画面: 上から 3 件だけ
  for (const s of (data ? data.intervals : []).slice(0, max)) {
    const t = w.addText((s.level === 'over' ? '● ' : '○ ') + s.title + ' ' + label(s));
    t.font = Font.systemFont(12);
    t.lineLimit = 1;
  }
} else {
  const head = w.addStack();
  head.centerAlignContent();
  const title = head.addText('前回から何日');
  title.font = Font.boldSystemFont(12);
  title.textColor = MUTED;
  head.addSpacer();
  if (data && data.dueToday) {
    const due = head.addText('期限 ' + data.dueToday);
    due.font = Font.boldSystemFont(11);
    due.textColor = COLORS.over;
  }
  w.addSpacer(6);

  if (!data) {
    const t = w.addText('読み込めませんでした: ' + error);
    t.font = Font.systemFont(12);
    t.textColor = COLORS.over;
  } else if (data.intervals.length === 0) {
    const t = w.addText('MyTask! で定期の家事を登録すると、ここに出ます');
    t.font = Font.systemFont(12);
    t.textColor = MUTED;
  } else {
    for (const s of data.intervals.slice(0, max)) {
      const row = w.addStack();
      row.centerAlignContent();
      const dot = row.addText('●');
      dot.font = Font.systemFont(9);
      dot.textColor = COLORS[s.level];
      row.addSpacer(5);
      const name = row.addText(s.title);
      name.font = Font.systemFont(family === 'small' ? 12 : 14);
      name.textColor = TEXT;
      name.lineLimit = 1;
      row.addSpacer();
      const n = row.addText(label(s));
      n.font = Font.semiboldMonospacedSystemFont(family === 'small' ? 11 : 13);
      n.textColor = COLORS[s.level];
      w.addSpacer(family === 'small' ? 3 : 5);
    }
  }
  w.addSpacer();
  if (error && data) {
    const t = w.addText('前回の内容を表示中');
    t.font = Font.systemFont(9);
    t.textColor = MUTED;
  }
}

// iPhone が更新する間隔は iOS が決める (おおむね 15〜60 分ごと)。押して開いたときは最新になる
w.refreshAfterDate = new Date(Date.now() + 30 * 60 * 1000);
if (config.runsInWidget) Script.setWidget(w);
else await w.presentMedium();
Script.complete();
`;
}
