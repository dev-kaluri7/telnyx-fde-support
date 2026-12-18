import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import { tracedRequest, observe, responseOutcome, type Telemetry } from './observability.js';

export const dynamicVariablesPath = '/webhooks/telnyx/dynamic-variables';
const maxSkewMs = 300_000;
const maxBodyBytes = 16_384;
const maxReplayEntries = 10_000;
const contextsSchema = z.record(z.string().min(1).max(128), z.enum(['synthetic-alice', 'synthetic-bob']));
const eventSchema = z.object({
  data: z.object({
    record_type: z.literal('event'),
    id: z.string().min(1).max(128),
    event_type: z.literal('assistant.initialization'),
    occurred_at: z.string().datetime(),
    payload: z.object({ assistant_id: z.string().min(1).max(128) })
  })
});
const syntheticNames = { 'synthetic-alice': 'Synthetic Alice', 'synthetic-bob': 'Synthetic Bob' } as const;

function decodeBase64(value: string, size: number): Buffer | undefined {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return;
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length === size && bytes.toString('base64').replace(/=+$/, '') === value.replace(/=+$/, '')) return bytes;
}

async function readBody(request: Request): Promise<Buffer> {
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (!reader) return Buffer.alloc(0);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks);
      size += value.byteLength;
      if (size > maxBodyBytes) {
        void reader.cancel().catch(() => undefined);
        throw new RangeError('Request too large.');
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
}

export function createDynamicVariablesHandler(options: {
  publicKey?: string | undefined;
  testContexts?: string | undefined;
  now?: (() => number) | undefined;
  telemetry?: Telemetry | undefined;
}) {
  let key: KeyObject | undefined;
  let contexts: z.infer<typeof contextsSchema> = {};
  try {
    const raw = decodeBase64(options.publicKey?.trim() ?? '', 32);
    if (!raw) throw new Error('Invalid public key.');
    key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') }, format: 'jwk' });
    contexts = contextsSchema.parse(JSON.parse(options.testContexts || '{}'));
  } catch { key = undefined; }
  const replayed = new Map<string, number>();
  const now = options.now ?? Date.now;
  function response(body: unknown, status = 200, headers?: Record<string, string>) {
    return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
  }
  return {
    async fetch(request: Request): Promise<Response> {
      return tracedRequest(request, () => observe('webhook', 'request', async () => {
      const url = new URL(request.url);
      if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return response({ error: 'Forbidden' }, 403);
      const origin = request.headers.get('origin');
      if (origin) {
        try { if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname)) return response({ error: 'Forbidden' }, 403); }
        catch { return response({ error: 'Forbidden' }, 403); }
      }
      if (url.pathname !== dynamicVariablesPath) return response({ error: 'Not found' }, 404);
      if (request.method !== 'POST') return response({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
      if (!key) return response({ error: 'Webhook configuration unavailable' }, 503);
      if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json' ||
          ![null, 'identity'].includes(request.headers.get('content-encoding'))) return response({ error: 'Unsupported media type' }, 415);
      const timestamp = request.headers.get('telnyx-timestamp') ?? '';
      const signature = decodeBase64(request.headers.get('telnyx-signature-ed25519') ?? '', 64);
      const signedTime = Number(timestamp) * 1000;
      if (!/^(0|[1-9][0-9]{0,11})$/.test(timestamp) || !signature || Math.abs(now() - signedTime) > maxSkewMs) {
        return response({ error: 'Invalid webhook authentication' }, 401);
      }
      let body: Buffer;
      try { body = await readBody(request); }
      catch (error) { return response({ error: 'Invalid request body' }, error instanceof RangeError ? 413 : 400); }
      const currentTime = now();
      if (Math.abs(currentTime - signedTime) > maxSkewMs || !verify(null, Buffer.concat([Buffer.from(`${timestamp}|`), body]), key, signature)) return response({ error: 'Invalid webhook authentication' }, 401);
      let event: z.infer<typeof eventSchema>;
      try { event = eventSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))); }
      catch { return response({ error: 'Invalid initialization event' }, 400); }
      for (const [id, expires] of replayed) if (expires < currentTime) replayed.delete(id);
      if (replayed.has(event.data.id)) return response({ error: 'Replayed webhook' }, 409);
      if (replayed.size >= maxReplayEntries) return response({ error: 'Webhook temporarily unavailable' }, 503);
      replayed.set(event.data.id, currentTime + 2 * maxSkewMs);
      const customer = Object.hasOwn(contexts, event.data.payload.assistant_id) ? contexts[event.data.payload.assistant_id] : undefined;
      return response({ dynamic_variables: customer ? {
        support_test_mode: true, test_customer_context_available: true,
        test_customer_id: customer, customer_name: syntheticNames[customer]
      } : { support_test_mode: true, test_customer_context_available: false } });
      }, responseOutcome), options.telemetry);
    }
  };
}
