// AI のワーカー Lambda。API から非同期で起動され、Bedrock に聞いて結果をジョブに書く
// (kakeibo / mytask / eventor で同じファイル。アプリごとの中身は ai-tasks.ts)
import { AiError, ask, type AskFn } from './ai.js';
import { finishJob, getJob } from './ai-jobs.js';
import { AI_TASKS } from './ai-tasks.js';

export const handler = (event: { jobId?: string }) => runJob(event.jobId ?? '', ask);

/** テストでは ask を差し替える */
export async function runJob(jobId: string, askFn: AskFn): Promise<void> {
  const job = await getJob(jobId);
  if (!job || job.status !== 'pending') return;
  const task = AI_TASKS[job.kind];
  try {
    if (!task) throw new AiError('この AI の機能はありません');
    const result = await task(job.input, askFn);
    await finishJob(job.id, { status: 'done', result });
  } catch (e) {
    console.error(e);
    const message = e instanceof AiError ? e.message : 'AI でエラーが発生しました。時間をおいてもう一度お試しください';
    await finishJob(job.id, { status: 'error', message });
  }
}
