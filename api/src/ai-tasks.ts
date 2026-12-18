// MyTask! の AI の機能: やったこと日記の集計 (集計値だけ) を読んで、ふりかえりとアドバイスを答える
import type { AskFn } from './ai.js';

export interface ReflectInput {
  /** 画面で作った集計 (api/src/logic.ts の summaryText。タスク名・メモは含まない) */
  summary: string;
  /** 聞きたいこと (空なら、ふりかえりとアドバイス) */
  question: string;
}

export interface ReflectResult {
  text: string;
}

export const SUMMARY_MAX = 4000;
export const QUESTION_MAX = 300;

const SYSTEM = `あなたは家事や身の回りのタスクのふりかえりを手伝うコーチです。使う人のタスク管理アプリの 1 か月分の集計 (件数・曜日別・重さ別など) を読んで答えます。

決まり:
- 日本語で、やさしく、短めに (全部で 500 字くらいまで)。見出しは「■」、箇条書きは「・」を使い、Markdown の記号 (#、**、表) は使わない
- 数字は集計にあるものだけを使う。集計にない数字や、タスクの名前・中身を作らない
- まずよくできたところを認めてから、続けやすくする工夫を 3 つくらいまで (曜日のかたより、重いタスクの分け方、定期の家事の間隔など)
- 責める言い方はしない。医療・健康の診断はしない`;

export async function reflect(input: ReflectInput, ask: AskFn): Promise<ReflectResult> {
  const question = input.question || 'この集計をもとに、この月のふりかえりと、来月に向けたアドバイスをしてください。';
  const res = await ask({
    system: SYSTEM,
    prompt: `${input.summary}\n\n---\n聞きたいこと: ${question}`,
    maxTokens: 3000,
  });
  return { text: res.text };
}

/** ワーカーが kind で選ぶ */
export const AI_TASKS: Record<string, (input: unknown, ask: AskFn) => Promise<unknown>> = {
  reflect: (input, ask) => reflect(input as ReflectInput, ask),
};
