import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createDynamicVariablesHandler, dynamicVariablesPath } from '../src/dynamic-variables.js';
import { createLocalServer } from '../src/http.js';
import { createSupportHandler } from '../src/mcp.js';
import { serviceTokenResolver } from '../src/auth.js';
import { SupportService } from '../src/support.js';

const keys = generateKeyPairSync('ed25519');
const publicKey = Buffer.from(keys.publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('base64');
const fixedTime = 1_800_000_000_000;
const testContexts = JSON.stringify({ 'assistant-test-a': 'synthetic-alice', 'assistant-test-b': 'synthetic-bob' });
function handler() { return createDynamicVariablesHandler({ publicKey, testContexts, now: () => fixedTime }); }
function event(assistant = 'assistant-test-a') {
  return { data: {
    record_type: 'event', id: randomUUID(), event_type: 'assistant.initialization', occurred_at: new Date(fixedTime).toISOString(),
    payload: { assistant_id: assistant, telnyx_conversation_channel: 'phone_call', telnyx_end_user_target: '+15551234567', telnyx_end_user_target_verified: true }
  } };
}
function signed(body = JSON.stringify(event()), timestamp = String(fixedTime / 1000), key = keys.privateKey) {
  return { body, method: 'POST', headers: {
    'Content-Type': 'application/json', 'telnyx-timestamp': timestamp,
    'telnyx-signature-ed25519': sign(null, Buffer.from(`${timestamp}|${body}`), key).toString('base64')
  } };
}
const url = `http://localhost${dynamicVariablesPath}`;

test('webhook: real Ed25519 signature over exact raw bytes returns only configured synthetic variables', async () => {
  const webhook = handler();
  const response = await webhook.fetch(new Request(url, signed(JSON.stringify(event(), null, 2))));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { dynamic_variables: {
    support_test_mode: true, test_customer_context_available: true, test_customer_id: 'synthetic-alice', customer_name: 'Synthetic Alice'
  } });
  const bob = await webhook.fetch(new Request(url, signed(JSON.stringify(event('assistant-test-b')))));
  assert.equal((await bob.json() as { dynamic_variables: { test_customer_id: string } }).dynamic_variables.test_customer_id, 'synthetic-bob');
});

test('webhook: missing, malformed, wrong-key and body-tampered signatures are rejected without reserving an event', async () => {
  const webhook = handler();
  const original = signed();
  const invalid = [
    { ...original, headers: { ...original.headers, 'telnyx-signature-ed25519': '' } },
    { ...original, headers: { ...original.headers, 'telnyx-signature-ed25519': 'not-base64!' } },
    { ...original, body: original.body + ' ' },
    signed(original.body, original.headers['telnyx-timestamp'], generateKeyPairSync('ed25519').privateKey)
  ];
  for (const request of invalid) assert.equal((await webhook.fetch(new Request(url, request))).status, 401);
  assert.equal((await webhook.fetch(new Request(url, original))).status, 200);
});

test('webhook: expired, future and malformed timestamps are rejected even with valid signatures', async () => {
  for (const timestamp of [String(fixedTime / 1000 - 301), String(fixedTime / 1000 + 301), '', '1e9', 'not-a-time']) {
    assert.equal((await handler().fetch(new Request(url, signed(undefined, timestamp)))).status, 401);
  }
  for (const offset of [-300, 300]) {
    assert.equal((await handler().fetch(new Request(url, signed(undefined, String(fixedTime / 1000 + offset))))).status, 200);
  }
});

test('webhook: duplicate event IDs, including freshly signed and concurrent replays, are rejected', async () => {
  const webhook = handler();
  const request = signed();
  const responses = await Promise.all(Array.from({ length: 8 }, () => webhook.fetch(new Request(url, request))));
  assert.equal(responses.filter(response => response.status === 200).length, 1);
  assert.equal(responses.filter(response => response.status === 409).length, 7);
  assert.equal((await webhook.fetch(new Request(url, signed(request.body, String(fixedTime / 1000 + 1))))).status, 409);
});

test('webhook: known caller ID and verified-number flag never substitute for missing synthetic context', async () => {
  for (const webhook of [handler(), createDynamicVariablesHandler({ publicKey, now: () => fixedTime })]) {
    const response = await webhook.fetch(new Request(url, signed(JSON.stringify(event('assistant-unconfigured')))));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { dynamic_variables: { support_test_mode: true, test_customer_context_available: false } });
  }
});

test('webhook: malformed initialization payloads are rejected after signature verification', async () => {
  const missingAssistant = event();
  const payloads = ['{', JSON.stringify({ ...missingAssistant, data: { ...missingAssistant.data, payload: {} } }),
    JSON.stringify({ ...missingAssistant, data: { ...missingAssistant.data, event_type: 'other.event' } }),
    JSON.stringify({ ...missingAssistant, data: { ...missingAssistant.data, id: '' } })];
  for (const body of payloads) assert.equal((await handler().fetch(new Request(url, signed(body)))).status, 400);
});

test('webhook: missing/bad public key and non-synthetic configuration fail closed', async () => {
  for (const options of [{}, { publicKey: 'invalid' }, { publicKey, testContexts: '{' },
    { publicKey, testContexts: JSON.stringify({ 'assistant-test-a': 'real-customer' }) }]) {
    const response = await createDynamicVariablesHandler(options).fetch(new Request(url, signed()));
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: 'Webhook configuration unavailable' });
  }
});

test('webhook: method, content type, body size and standalone host/origin guards', async () => {
  const webhook = handler();
  assert.equal((await webhook.fetch(new Request(url))).status, 405);
  assert.equal((await webhook.fetch(new Request(url, { ...signed(), headers: { 'Content-Type': 'text/plain' } }))).status, 415);
  assert.equal((await webhook.fetch(new Request(url, signed(' '.repeat(16_385))))).status, 413);
  assert.equal((await webhook.fetch(new Request(`http://untrusted.example${dynamicVariablesPath}`, signed()))).status, 403);
  const init = signed();
  assert.equal((await webhook.fetch(new Request(url, { ...init, headers: { ...init.headers, Origin: 'https://untrusted.example' } }))).status, 403);
});

test('webhook: timestamp is checked again after reading the body', async () => {
  let reads = 0;
  const webhook = createDynamicVariablesHandler({ publicKey, now: () => reads++ === 0 ? fixedTime : fixedTime + 301_000 });
  assert.equal((await webhook.fetch(new Request(url, signed()))).status, 401);
});

test('HTTP: real localhost webhook accepts signed requests, rejects replays/Host/Origin, and preserves MCP auth', async () => {
  const mcp = createSupportHandler(new SupportService({
    async create() { throw new Error('Unused test repository.'); }, async find() { return undefined; }
  }), serviceTokenResolver(randomBytes(32).toString('hex'), { customerId: 'local-demo' }), () => undefined);
  const server = createLocalServer(mcp, handler());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  async function status(path: string, init?: RequestInit) {
    const response = await fetch(endpoint + path, init);
    await response.body?.cancel();
    return response.status;
  }
  try {
    const request = signed();
    assert.equal(await status(dynamicVariablesPath, request), 200);
    assert.equal(await status(dynamicVariablesPath, request), 409);
    assert.equal(await status(dynamicVariablesPath, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }), 401);
    const blockedHost = await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(endpoint + dynamicVariablesPath, { method: 'POST', headers: { Host: 'untrusted.example' } }, response => {
        response.resume();
        resolve(response.statusCode);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(blockedHost, 403);
    assert.equal(await status(dynamicVariablesPath, { ...request, headers: { ...request.headers, Origin: 'https://untrusted.example' } }), 403);
    assert.equal(await status('/mcp', { method: 'POST' }), 401);
    assert.equal(await status('/missing'), 404);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await mcp.close();
  }
});
