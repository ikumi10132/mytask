// AI (Amazon Bedrock の Claude)。kakeibo / mytask / eventor で同じファイルを使う
// - 呼ぶのはワーカー Lambda (ai-worker.ts) だけ。API の Lambda は待たない (API Gateway は 30 秒で切れるため)
// - リージョンは Lambda と同じ (selected Region)。モデルは AI_MODEL で変えられる
import { AnthropicBedrockMantle } from '@anthropic-ai/bedrock-sdk';
import type Anthropic from '@anthropic-ai/sdk';

export const AI_MODEL = process.env.AI_MODEL || 'anthropic.claude-sonnet-5-5';
/** AI_MODEL が答えを断ったときに 1 回だけ試すモデル */
export const AI_FALLBACK_MODEL = process.env.AI_FALLBACK_MODEL || 'anthropic.claude-sonnet-5';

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

async function call(model: string, input: AskInput, first: boolean): Promise<Anthropic.Message> {
  return getClient().messages.create(params(model, input, first), { timeout: 80_000 });
}

export const ask: AskFn = async (input) => {
  let model = AI_MODEL;
  let msg = await call(model, input, true);
  if (msg.stop_reason === 'refusal') {
    // 安全のための判定で断られたら、ひとつ前のモデルで 1 回だけやり直す
    console.warn('AI refusal', { model, category: msg.stop_details?.category ?? null });
    model = AI_FALLBACK_MODEL;
    msg = await call(model, input, false);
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
