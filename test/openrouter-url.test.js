import assert from 'node:assert/strict';
import test from 'node:test';
import { openRouterBaseUrl } from '../dist/integrations/openrouter-url.js';

test('OpenRouter base URL allowlist rejects every noncanonical destination', t => {
  const previousBase = process.env.OPENROUTER_BASE_URL;
  t.after(() => {
    if (previousBase === undefined) delete process.env.OPENROUTER_BASE_URL;
    else process.env.OPENROUTER_BASE_URL = previousBase;
  });
  delete process.env.OPENROUTER_BASE_URL;
  const allowed = 'https://openrouter.ai/api/v1';
  assert.equal(openRouterBaseUrl(), allowed);
  process.env.OPENROUTER_BASE_URL = allowed;
  assert.equal(openRouterBaseUrl(), allowed);
  for (const url of [
    '', 'http://openrouter.ai/api/v1', 'https://example.test/api/v1',
    'https://openrouter.ai.example.test/api/v1', 'https://openrouter.ai@evil.test/api/v1',
    'https://user:password@openrouter.ai/api/v1', 'https://openrouter.ai:443/api/v1',
    `${allowed}/`, `${allowed}?target=evil`, `${allowed}#fragment`,
    'https://openrouter.ai/api/v2', ` ${allowed}`, `${allowed}\n`,
  ]) {
    process.env.OPENROUTER_BASE_URL = url;
    assert.throws(openRouterBaseUrl, /OpenRouter base URL is not allowed/);
  }
});
