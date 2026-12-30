// AI (Amazon Bedrock の Claude)。kakeibo / mytask / eventor で同じファイルを使う
// - 呼ぶのはワーカー Lambda (ai-worker.ts) だけ。API の Lambda は待たない (API Gateway は 30 秒で切れるため)
// - 呼び先は Lambda と同じリージョン (selected Region) の bedrock-runtime。
//   このアカウントで使えるのは Claude 4.6 / 4.5 まで (5 系は「not available for this account」)。bedrock-mantle には Claude が出てこない
//   推論の振り分け (ルーティング) を付けて呼ぶ: global. = 世界中の空いているリージョンで動かす / au. = オーストラリア内だけで動かす (約 1 割高)
//   AI_ROUTING (cdk の aiRouting) で先に試す方を決め、使えないモデル ID だったら次を試す。うまくいった ID は覚えておく
// - AI_MODEL にモデル ID を丸ごと書くと、それだけを使う (速いモデルは AI_FAST_MODEL)
import { AnthropicBedrock } from '@anthropic-ai/bedrock-sdk';
import type Anthropic from '@anthropic-ai/sdk';

const MAIN_MODEL = 'anthropic.claude-sonnet-4-6';
/** 分類のような単純な仕事用の、速くて安いモデル (AskInput.model に渡す) */
export const FAST_MODEL = 'anthropic.claude-haiku-4-5-20251001-v1:0';
/** MAIN_MODEL が答えを断ったときに 1 回だけ試すモデル */
const FALLBACK_MODEL = FAST_MODEL;

/** 試すモデル ID の順番 (ルーティングの付け方の違い) */
export function modelCandidates(
  base: string,
  env: { AI_MODEL?: string; AI_FAST_MODEL?: string; AI_ROUTING?: string } = process.env,
): string[] {
  if (env.AI_MODEL && base === MAIN_MODEL) return [env.AI_MODEL];
  if (env.AI_FAST_MODEL && base === FAST_MODEL) return [env.AI_FAST_MODEL];
  const first = env.AI_ROUTING === 'au' ? 'au' : 'global';
  const second = first === 'au' ? 'global' : 'au';
  return [`${first}.${base}`, `${second}.${base}`];
}

/** モデル ID がこのリージョン・このルーティングで使えないときのエラー (400 / 404)。お金はかからない */
const isModelUnavailable = (e: unknown) => {
  const status = (e as { status?: unknown }).status;
  return status === 400 || status === 404;
};

/** うまくいったモデル ID (Lambda が動いている間は覚えておく) */
const working = new Map<string, string>();

/** 画面に出してよい AI のエラー (中身の詳しいことは出さない) */
export class AiError extends Error {}

let client: AnthropicBedrock | undefined;
const getClient = () => (client ??= new AnthropicBedrock({ awsRegion: process.env.AWS_REGION, maxRetries: 2 }));

export interface AskInput {
  system: string;
  prompt: string;
  /** 決まった形の JSON で答えてほしいとき (構造化出力) */
  schema?: Record<string, unknown>;
  maxTokens: number;
  /** 使うモデル (ルーティングなしの ID)。省略時は MAIN_MODEL。分類などは FAST_MODEL */
  model?: string;
}

export interface AskResult {
  text: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
}

/** テストで差し替えるため */
export type AskFn = (input: AskInput) => Promise<AskResult>;

export function params(model: string, input: AskInput): Anthropic.MessageCreateParamsNonStreaming {
  const format = input.schema && { type: 'json_schema' as const, schema: input.schema };
  // Haiku 4.5 は effort を受け付けない
  const fast = model.includes('haiku');
  return {
    model,
    max_tokens: input.maxTokens,
    system: input.system,
    messages: [{ role: 'user', content: input.prompt }],
    // 速さ優先: 深く考えさせない (画面の待ち時間と費用を小さくするため)
    ...(!fast && { thinking: { type: 'disabled' as const } }),
    ...((!fast || format) && { output_config: { ...(!fast && { effort: 'low' as const }), ...(format && { format }) } }),
  };
}

async function callOnce(model: string, input: AskInput): Promise<Anthropic.Message> {
  return getClient().messages.create(params(model, input), { timeout: 80_000 });
}

/** base のモデルを、使えるルーティングが見つかるまで順に試す */
async function call(base: string, input: AskInput, run = callOnce): Promise<{ model: string; msg: Anthropic.Message }> {
  const known = working.get(base);
  const list = known ? [known] : modelCandidates(base);
  let lastError: unknown;
  for (const model of list) {
    try {
      const msg = await run(model, input);
      if (!known) {
        working.set(base, model);
        console.log('AI model', { model });
      }
      return { model, msg };
    } catch (e) {
      if (!isModelUnavailable(e) || known) throw e;
      console.warn('AI model unavailable, trying next', { model, error: (e as Error).message });
      lastError = e;
    }
  }
  throw lastError;
}

/** テスト用 */
export const _test = { call, working };

export const ask: AskFn = async (input) => {
  const base = input.model ?? MAIN_MODEL;
  let { model, msg } = await call(base, input);
  if (msg.stop_reason === 'refusal' && base === MAIN_MODEL) {
    // 安全のための判定で断られたら、別のモデルで 1 回だけやり直す
    console.warn('AI refusal', { model, category: msg.stop_details?.category ?? null });
    ({ model, msg } = await call(FALLBACK_MODEL, input));
    if (msg.stop_reason === 'refusal') throw new AiError('AI がこの内容には答えられませんでした。書き方を変えてお試しください');
  }
  if (msg.stop_reason === 'refusal') throw new AiError('AI がこの内容には答えられませんでした');
  if (msg.stop_reason === 'max_tokens') throw new AiError('AI の答えが長くなりすぎました。短めの内容でお試しください');
  const text = msg.content
    .filter((b): b is Anthropic.TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .trim();
  if (!text) throw new AiError('AI から答えが返ってきませんでした。もう一度お試しください');
  console.log('AI usage', { model, input: msg.usage.input_tokens, output: msg.usage.output_tokens });
  return { text, model, inputTokens: msg.usage.input_tokens, outputTokens: msg.usage.output_tokens };
};
