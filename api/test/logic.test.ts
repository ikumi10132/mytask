import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  daysBetween,
  diarySummary,
  dueTodayCount,
  groupsFromClaim,
  hourJst,
  intervalStatus,
  isStale,
  parseAmount,
  pickForEnergy,
  sortedIntervals,
  summaryText,
  todayJst,
} from '../src/logic.js';
import type { DoneLog, Task } from '../src/types.js';

const task = (p: Partial<Task>): Task => ({
  id: p.id ?? 't',
  title: 'タスク',
  memo: '',
  kind: 'once',
  energy: 'normal',
  minutes: null,
  due: null,
  remindAt: null,
  doneAt: null,
  intervalDays: null,
  lastDoneOn: null,
  someday: false,
  touchedAt: '2026-11-20T00:00:00.000Z',
  kakeibo: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  ...p,
});

test('日本時間の日付と時刻', () => {
  // 2026-11-22 15:30 UTC = 2026-11-23 00:30 JST
  const d = new Date('2026-11-22T15:30:00Z');
  assert.equal(todayJst(d), '2026-11-23');
  assert.equal(hourJst(d), 0);
  assert.equal(hourJst(new Date('2026-11-22T23:00:00Z')), 8);
});

test('日数の計算', () => {
  assert.equal(daysBetween('2026-11-01', '2026-11-23'), 22);
  assert.equal(daysBetween('2026-02-28', '2026-03-01'), 1);
  assert.equal(daysBetween('2026-11-23', '2026-11-20'), -3);
});

test('金額の読み取り', () => {
  assert.equal(parseAmount('¥1,280'), 1280);
  assert.equal(parseAmount('１２３円'), 123);
  assert.equal(parseAmount(98.6), 99);
  assert.throws(() => parseAmount('0'));
  assert.throws(() => parseAmount(undefined));
});

test('グループの claim', () => {
  assert.deepEqual(groupsFromClaim('[admin app-mytask]'), ['admin', 'app-mytask']);
  assert.deepEqual(groupsFromClaim(['app-mytask']), ['app-mytask']);
  assert.deepEqual(groupsFromClaim(undefined), []);
});

test('前回から何日: 余裕あり・そろそろ・超過・未実施', () => {
  const t = (lastDoneOn: string | null) => task({ kind: 'interval', intervalDays: 30, lastDoneOn });
  assert.deepEqual(intervalStatus(t('2026-11-20'), '2026-11-23'), {
    id: 't', title: 'タスク', intervalDays: 30, daysSince: 3, daysLeft: 27, level: 'ok',
  });
  assert.equal(intervalStatus(t('2026-10-30'), '2026-11-23').level, 'soon'); // 24 日 = 8 割
  assert.equal(intervalStatus(t('2026-10-24'), '2026-11-23').level, 'over'); // 30 日
  assert.equal(intervalStatus(t('2026-10-20'), '2026-11-23').daysLeft, -4);
  assert.equal(intervalStatus(t(null), '2026-11-23').level, 'over');
});

test('前回から何日: 急ぐ順に並び、「いつか」と once は入らない', () => {
  const list = sortedIntervals(
    [
      task({ id: 'a', title: 'シーツ', kind: 'interval', intervalDays: 7, lastDoneOn: '2026-11-20' }), // 3/7
      task({ id: 'b', title: '排水口', kind: 'interval', intervalDays: 30, lastDoneOn: '2026-10-20' }), // 34/30
      task({ id: 'c', title: '新しい', kind: 'interval', intervalDays: 10, lastDoneOn: null }),
      task({ id: 'd', title: 'いつか', kind: 'interval', intervalDays: 1, lastDoneOn: '2026-01-01', someday: true }),
      task({ id: 'e', title: '1 回きり' }),
    ],
    '2026-11-23',
  );
  assert.deepEqual(list.map((s) => s.id), ['c', 'b', 'a']);
});

test('今日が期限のタスクの数', () => {
  const tasks = [
    task({ id: 'a', due: '2026-11-23' }),
    task({ id: 'b', due: '2026-11-01' }),
    task({ id: 'c', due: '2026-11-24' }),
    task({ id: 'd', due: '2026-11-23', doneAt: '2026-11-23T01:00:00Z' }),
    task({ id: 'e', due: '2026-11-23', someday: true }),
  ];
  assert.equal(dueTodayCount(tasks, '2026-11-23'), 2);
});

test('放置しているタスク: 14 日手を入れていない未完了のもの', () => {
  const today = '2026-11-23';
  assert.equal(isStale(task({ touchedAt: '2026-11-09T00:00:00Z' }), today), true);
  assert.equal(isStale(task({ touchedAt: '2026-11-10T00:00:00Z' }), today), false); // 13 日
  assert.equal(isStale(task({ touchedAt: '2026-11-01T00:00:00Z', someday: true }), today), false);
  assert.equal(isStale(task({ touchedAt: '2026-11-01T00:00:00Z', due: '2026-12-01' }), today), false); // 期限が先
  assert.equal(isStale(task({ touchedAt: '2026-11-01T00:00:00Z', due: '2026-11-20' }), today), true); // 期限切れ
  assert.equal(isStale(task({ touchedAt: '2026-11-01T00:00:00Z', doneAt: '2026-11-02T00:00:00Z' }), today), false);
  assert.equal(isStale(task({ touchedAt: '2026-11-01T00:00:00Z', kind: 'interval', intervalDays: 3 }), today), false);
});

test('今の元気度: 重すぎるもの・長すぎるものを除き、期限が近い順', () => {
  const today = '2026-11-23';
  const tasks = [
    task({ id: 'heavy', energy: 'heavy', due: '2026-11-23' }),
    task({ id: 'long', energy: 'light', minutes: 60 }),
    task({ id: 'due', energy: 'light', minutes: 10, due: '2026-11-23' }),
    task({ id: 'nodue', energy: 'light', minutes: 5 }),
    task({ id: 'unknown', energy: 'normal' }), // 時間が未設定なら時間では除かない
    task({ id: 'chore', kind: 'interval', energy: 'light', minutes: 10, intervalDays: 7, lastDoneOn: '2026-11-10' }),
    task({ id: 'fresh', kind: 'interval', energy: 'light', minutes: 10, intervalDays: 7, lastDoneOn: '2026-11-22' }),
    task({ id: 'done', energy: 'light', doneAt: '2026-11-22T00:00:00Z' }),
  ];
  assert.deepEqual(pickForEnergy(tasks, 'normal', 15, today).map((t) => t.id), ['due', 'chore', 'unknown', 'nodue']);
  assert.deepEqual(pickForEnergy(tasks, 'light', null, today).map((t) => t.id), ['due', 'chore', 'nodue', 'long']);
  assert.ok(pickForEnergy(tasks, 'heavy', null, today).some((t) => t.id === 'heavy'));
});

test('今の元気度: 候補が少ないときは、余裕のある家事も出す', () => {
  const tasks = [task({ id: 'fresh', kind: 'interval', energy: 'light', intervalDays: 7, lastDoneOn: '2026-11-22' })];
  assert.deepEqual(pickForEnergy(tasks, 'light', null, '2026-11-23').map((t) => t.id), ['fresh']);
});

test('やったこと日記の集計は名前を含めない', () => {
  const log = (p: Partial<DoneLog>): DoneLog => ({
    id: 'x', date: '2026-11-02', taskId: 'a', title: '秘密の用事', kind: 'once', energy: 'light', minutes: 10,
    daysSince: null, amount: null, kakeiboTxId: null, createdAt: '', ...p,
  });
  const s = diarySummary(
    '2026-11',
    [
      log({ date: '2026-11-02' }), // 月曜
      log({ date: '2026-11-02', energy: 'heavy', minutes: 30, amount: 1200 }),
      log({ date: '2026-11-08', kind: 'interval', taskId: 'iv', daysSince: 45, minutes: null }), // 日曜
      log({ date: '2026-10-31' }),
    ],
    [{ id: 'iv', intervalDays: 30 }],
  );
  assert.equal(s.total, 3);
  assert.equal(s.activeDays, 2);
  assert.deepEqual(s.byEnergy, { light: 2, normal: 0, heavy: 1 });
  assert.deepEqual(s.byKind, { once: 2, interval: 1 });
  assert.equal(s.totalMinutes, 40);
  assert.deepEqual(s.byWeekday, [1, 2, 0, 0, 0, 0, 0]);
  assert.equal(s.intervalRatio, 1.5);
  assert.equal(s.kakeiboTotal, 1200);
  const text = summaryText(s);
  assert.ok(!text.includes('秘密の用事'));
  assert.match(text, /完了したタスク: 3 件/);
});
