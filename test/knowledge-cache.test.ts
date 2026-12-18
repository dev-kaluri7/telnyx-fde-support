import { Telemetry, withTrace } from '../src/observability.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { KvNamespace } from '@telnyx/edge-runtime';
import { KvKnowledgeCache } from '../src/knowledge-cache.js';
import { SupportService, type TicketRepository } from '../src/support.js';

const unused: TicketRepository = { async create() { throw new Error('not used'); }, async find() { throw new Error('not used'); } };

test('simulated KV: normalized versioned keys, cache hit, TTL and validated JSON', async () => {
  const values = new Map<string, string>();
  let reads = 0;
  let writes = 0;
  const namespace = {
    async get(key: string) { reads++; return values.get(key) ?? null; },
    async put(key: string, value: string, options?: { expirationTtl?: number }) {
      writes++;
      assert.equal(options?.expirationTtl, 300);
      assert.match(key, /^knowledge\/v2\/[0-9a-f]{64}$/);
      values.set(key, value);
    }
  } as Pick<KvNamespace, 'get' | 'put'>;
  const cache = new KvKnowledgeCache(namespace);
  const service = new SupportService(unused, cache);
  const result = await service.search({ query: 'Audio' });
  assert.ok(result.articles.length > 0);
  assert.deepEqual(await service.search({ query: ' audio ' }), result);
  assert.equal(reads, 2);
  assert.equal(writes, 1);
  assert.equal(await cache.get('audio', 1), null);
  values.set([...values.keys()][0]!, '{bad json');
  assert.deepEqual(await service.search({ query: 'audio' }), result);
  assert.equal(writes, 2);
  assert.throws(() => new KvKnowledgeCache(namespace, 0));
});

test('simulated KV: read/write failures fall back to KB; tickets never use cache', async () => {
  const cache = new KvKnowledgeCache({
    async get() { throw new Error('unavailable'); },
    async put() { throw new Error('unavailable'); }
  } as Pick<KvNamespace, 'get' | 'put'>);
  assert.deepEqual(await new SupportService(unused, cache).search({ query: 'audio' }), await new SupportService(unused).search({ query: 'audio' }));
  let calls = 0;
  const ticketService = new SupportService({
    async find() { return undefined; }, async create() { throw new Error('not used'); }
  }, { async get() { calls++; return null; }, async put() { calls++; } });
  await assert.rejects(ticketService.status({ ticketId: '00000000-0000-4000-8000-000000000000' }, { customerId: 'alice' }), /not found/);
  assert.equal(calls, 0);
});

test('cache signals distinguish hits, misses and failed operations without query text', async () => {
  const meter = new Telemetry(() => undefined);
  let attempt = 0;
  const service = new SupportService(unused, {
    async get() {
      if (++attempt === 1) return null;
      if (attempt === 2) return { articles: [] };
      throw new Error('private');
    },
    async put() { if (attempt === 3) throw new Error('private'); }
  });
  await withTrace(undefined, async () => {
    for (let i = 0; i < 3; i++) await service.search({ query: 'private' });
  }, meter);
  const metrics = meter.snapshot().series;
  assert.deepEqual(metrics.map(m => [m.operation, m.outcome, m.count]), [
    ['read', 'miss', 1], ['write', 'success', 1], ['read', 'hit', 1],
    ['read', 'INTERNAL_ERROR', 1], ['write', 'INTERNAL_ERROR', 1]
  ]);
  assert.ok(!JSON.stringify(metrics).includes('private'));
});
