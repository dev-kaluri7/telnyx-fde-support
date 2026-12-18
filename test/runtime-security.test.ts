import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { test } from 'node:test';
import edge, { type SupportEdgeEnv } from '../src/edge.js';
import { dynamicVariablesPath } from '../src/dynamic-variables.js';

test('unit: test fixture fails closed when its explicit runtime flag is disabled', () => {
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    for (const entry of ['entry', 'transaction-entry']) {
      const { default: fixture, SupportSession } = await import('./dist/test/runtime/' + entry + '.js');
      for (const path of ['/mcp', '/test/state', '/test/failure']) {
        assert.equal((await fixture.fetch(new Request('http://localhost' + path), {})).status, 404);
      }
      await assert.rejects(new SupportSession({}, {}).createTicket({}), /Test runtime is disabled/);
    }
  `], { env: { ...process.env, ACTOR_RUNTIME_TEST_ONLY: '0' }, stdio: 'pipe' });
});

test('unit: normal Edge entrypoint never exposes test diagnostics or fault controls', async () => {
  const env = {} as SupportEdgeEnv;
  for (const path of ['/test/state', '/test/failure']) {
    assert.equal((await edge.fetch(new Request(`http://localhost${path}`), env)).status, 404);
  }
});

test('unit: Edge entrypoint routes the signed dynamic-variables webhook and fails closed without a key', async () => {
  const env = {} as SupportEdgeEnv;
  const previousKey = process.env.TELNYX_PUBLIC_KEY;
  const previousContexts = process.env.TELNYX_WEBHOOK_TEST_CONTEXTS;
  process.env.TELNYX_PUBLIC_KEY = undefined;
  try {
    assert.equal((await edge.fetch(new Request(`http://localhost${dynamicVariablesPath}`, { method: 'POST' }), env)).status, 503);
    assert.equal((await edge.fetch(new Request(`https://public.example${dynamicVariablesPath}`, { method: 'POST' }), env)).status, 403);
    const keyPair = generateKeyPairSync('ed25519');
    process.env.TELNYX_PUBLIC_KEY = Buffer.from(keyPair.publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('base64');
    process.env.TELNYX_WEBHOOK_TEST_CONTEXTS = JSON.stringify({ 'assistant-test-a': 'synthetic-alice' });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({ data: {
      record_type: 'event', id: randomUUID(), event_type: 'assistant.initialization',
      occurred_at: new Date().toISOString(), payload: { assistant_id: 'assistant-test-a' }
    } });
    const signature = sign(null, Buffer.from(`${timestamp}|${body}`), keyPair.privateKey).toString('base64');
    const request = new Request(`http://localhost${dynamicVariablesPath}`, { method: 'POST', headers: {
      'Content-Type': 'application/json', 'telnyx-timestamp': timestamp, 'telnyx-signature-ed25519': signature
    }, body });
    const response = await edge.fetch(request, {} as SupportEdgeEnv);
    assert.equal(response.status, 200);
    assert.equal((await response.json() as { dynamic_variables: { test_customer_id: string } }).dynamic_variables.test_customer_id, 'synthetic-alice');
  } finally {
    process.env.TELNYX_PUBLIC_KEY = previousKey;
    process.env.TELNYX_WEBHOOK_TEST_CONTEXTS = previousContexts;
  }
});
