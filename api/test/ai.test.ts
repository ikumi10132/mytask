// AI のモデル ID の選び方 (ルーティングの付け方)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type Anthropic from '@anthropic-ai/sdk';
import { _test, modelCandidates } from '../src/ai.js';

const input = { system: 's', prompt: 'p', maxTokens: 10 };
const ok = { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } } as unknown as Anthropic.Message;
const httpError = (status: number) => Object.assign(new Error(`status ${status}`), { status });

test('モデル ID: global → au → ルーティングなし の順。aiRouting=au なら au から。AI_MODEL があればそれだけ', () => {
  assert.deepEqual(modelCandidates('anthropic.claude-sonnet-5-5', {}), [
    'global.anthropic.claude-sonnet-5-5',
    'au.anthropic.claude-sonnet-5-5',
    'anthropic.claude-sonnet-5-5',
  ]);
  assert.deepEqual(modelCandidates('anthropic.claude-sonnet-5', { AI_ROUTING: 'au' }), [
    'au.anthropic.claude-sonnet-5',
    'global.anthropic.claude-sonnet-5',
    'anthropic.claude-sonnet-5',
  ]);
  assert.deepEqual(modelCandidates('anthropic.claude-sonnet-5-5', { AI_MODEL: 'x.model' }), ['x.model']);
});

test('使えないモデル ID (400/404) なら次を試し、うまくいった ID を覚える。ほかのエラーはそのまま', async () => {
  _test.working.clear();
  const tried: string[] = [];
  const run = async (model: string) => {
    tried.push(model);
    if (model.startsWith('global.')) throw httpError(400);
    return ok;
  };
  const r = await _test.call('anthropic.claude-sonnet-5-5', input, true, run);
  assert.equal(r.model, 'au.anthropic.claude-sonnet-5-5');
  assert.deepEqual(tried, ['global.anthropic.claude-sonnet-5-5', 'au.anthropic.claude-sonnet-5-5']);

  tried.length = 0;
  await _test.call('anthropic.claude-sonnet-5-5', input, true, run);
  assert.deepEqual(tried, ['au.anthropic.claude-sonnet-5-5']); // 2 回目からは覚えた ID だけ

  _test.working.clear();
  await assert.rejects(
    _test.call('anthropic.claude-sonnet-5-5', input, true, async () => {
      throw httpError(403); // 権限がない・混んでいる などは、別の ID を試さない
    }),
    /status 403/,
  );
  await assert.rejects(_test.call('anthropic.claude-sonnet-5-5', input, true, async () => { throw httpError(404); }), /status 404/);
});
