import test from 'node:test';
import assert from 'node:assert/strict';
import { isAiAssistantEnabled, isAiAssistantFeatureEnabled } from '../lib/ai/feature';
import { POST as postAiCommand } from '../app/api/ai/command/route';
import { DEFAULT_OUTLET_ID, DEFAULT_TENANT_ID } from '../lib/tenant';

function makeOwnerAiRequest(): Request {
  return new Request('http://localhost/api/ai/command', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-user-id': '00000000-0000-4000-8000-000000000001',
      'x-user-role': 'owner',
      'x-tenant-id': DEFAULT_TENANT_ID,
      'x-outlet-id': DEFAULT_OUTLET_ID,
    },
    body: JSON.stringify({ prompt: 'Halo' }),
  });
}

test('isAiAssistantFeatureEnabled and isAiAssistantEnabled require explicit ENABLE_AI_ASSISTANT=true', () => {
  assert.equal(isAiAssistantFeatureEnabled({}), false);
  assert.equal(isAiAssistantFeatureEnabled({ ENABLE_AI_ASSISTANT: 'false' }), false);
  assert.equal(isAiAssistantFeatureEnabled({ ENABLE_AI_ASSISTANT: 'true' }), true);

  assert.equal(isAiAssistantEnabled({}), false);
  assert.equal(isAiAssistantEnabled({ GEMINI_API_KEY: 'test-gemini-key' }), false);
  assert.equal(isAiAssistantEnabled({ AI_API_KEY: 'test-ai-key' }), false);
  assert.equal(
    isAiAssistantEnabled({ ENABLE_AI_ASSISTANT: 'false', GEMINI_API_KEY: 'test-gemini-key' }),
    false
  );
  assert.equal(isAiAssistantEnabled({ ENABLE_AI_ASSISTANT: 'true' }), false);
  assert.equal(
    isAiAssistantEnabled({ ENABLE_AI_ASSISTANT: 'true', GEMINI_API_KEY: '   ' }),
    false
  );
  assert.equal(
    isAiAssistantEnabled({ ENABLE_AI_ASSISTANT: 'true', GEMINI_API_KEY: 'test-gemini-key' }),
    true
  );
  assert.equal(
    isAiAssistantEnabled({ ENABLE_AI_ASSISTANT: 'true', AI_API_KEY: 'test-ai-key' }),
    true
  );
});

test('POST /api/ai/command returns 403 feature_disabled for owner when ENABLE_AI_ASSISTANT is unset or false', async () => {
  const prevFlag = process.env.ENABLE_AI_ASSISTANT;
  try {
    delete process.env.ENABLE_AI_ASSISTANT;
    const unsetRes = await postAiCommand(makeOwnerAiRequest());
    assert.equal(unsetRes.status, 403);
    const unsetBody = await unsetRes.json();
    assert.equal(unsetBody?.error?.code, 'feature_disabled');

    process.env.ENABLE_AI_ASSISTANT = 'false';
    const falseRes = await postAiCommand(makeOwnerAiRequest());
    assert.equal(falseRes.status, 403);
    const falseBody = await falseRes.json();
    assert.equal(falseBody?.error?.code, 'feature_disabled');
  } finally {
    if (prevFlag === undefined) delete process.env.ENABLE_AI_ASSISTANT;
    else process.env.ENABLE_AI_ASSISTANT = prevFlag;
  }
});
