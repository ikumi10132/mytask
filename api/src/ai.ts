// AI (Amazon Bedrock の Claude)。kakeibo / mytask / eventor で同じファイルを使う
// - 呼ぶのはワーカー Lambda (ai-worker.ts) だけ。API の Lambda は待たない (API Gateway は 30 秒で切れるため)
// - 呼び先は Lambda と同じリージョン (selected Region) の bedrock-mantle。
//   Sydney (ap-southeast-2) では Sonnet 5.5 をリージョン内だけでは動かせないので、推論の振り分け (ルーティング) を付ける:
//   global. = 世界中の空いているリージョンで動かす (割増なし) / au. = オーストラリア内だけで動かす (約 1 割高)
//   AI_ROUTING (cdk の aiRouting) で先に試す方を決め、使えないモデル ID だったら次を試す。うまくいった ID は覚えておく
// - AI_MODEL にモデル ID を丸ごと書くと、それだけを使う
import { AnthropicBedrockMantle } from '@anthropic-ai/bedrock-sdk';
import type Anthropic from '@anthropic-ai/sdk';

const MAIN_MODEL = 'anthropic.claude-sonnet-5-5';
/** MAIN_MODEL が答えを断ったときに 1 回だけ試すモデル */
const FALLBACK_MODEL = 'anthropic.claude-sonnet-5';

/** 試すモデル ID の順番 (ルーティングの付け方の違い) */
export function modelCandidates(base: string, env: { AI_MODEL?: string; AI_ROUTING?: string } = process.env): string[] {
  if (env.AI_MODEL && base === MAIN_MODEL) return [env.AI_MODEL];
  const first = env.AI_ROUTING === 'au' ? 'au' : 'global';
  const second = first === 'au' ? 'global' : 'au';
  return [`${first}.${base}`, `${second}.${base}`, base];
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

let client: AnthropicBedrockMantle | undefined;
const getClient = () => (client ??= new AnthropicBedrockMantle({ awsRegion: process.env.AWS_REGION, apiKey: null, maxRetries: 2 }));

export interface AskInput {
  system: string;
  prompt: string;
  /** 決まった形の JSON で答えてほしいとき (構造化出力) */
  schema?: Record<string, unknown>;
  maxTokens: number;
}

export interface AskResult {
  text: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
}

/** テストで差し替えるため */
export type AskFn = (input: AskInput) => Promise<AskResult>;

function params(model: string, input: AskInput, first: boolean): Anthropic.MessageCreateParamsNonStreaming {
  return {
    model,
    max_tokens: input.maxTokens,
    system: input.system,
    messages: [{ role: 'user', content: input.prompt }],
    // 速さ優先: 深く考えさせない (API Gateway・画面の待ち時間を短くするため)。
    // Sonnet 5.5 は disabled を受け付けないので between_tools、代わりのモデルは disabled にする
    thinking: first ? { type: 'between_tools' } : { type: 'disabled' },
    output_config: { effort: 'low', ...(input.schema && { format: { type: 'json_schema', schema: input.schema } }) },
  };
}

async function callOnce(model: string, input: AskInput, first: boolean): Promise<Anthropic.Message> {
  return getClient().messages.create(params(model, input, first), { timeout: 80_000 });
}

/** base のモデルを、使えるルーティングが見つかるまで順に試す */
async function call(base: string, input: AskInput, first: boolean, run = callOnce): Promise<{ model: string; msg: Anthropic.Message }> {
  const known = working.get(base);
  const list = known ? [known] : modelCandidates(base);
  let lastError: unknown;
  for (const model of list) {
    try {
      const msg = await run(model, input, first);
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
  let { model, msg } = await call(MAIN_MODEL, input, true);
  if (msg.stop_reason === 'refusal') {
    // 安全のための判定で断られたら、ひとつ前のモデルで 1 回だけやり直す
    console.warn('AI refusal', { model, category: msg.stop_details?.category ?? null });
    ({ model, msg } = await call(FALLBACK_MODEL, input, false));
    if (msg.stop_reason === 'refusal') throw new AiError('AI がこの内容には答えられませんでした。書き方を変えてお試しください');
  }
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
