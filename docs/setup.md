# Setup and testing

Run all commands from the repository root with Node.js 22+ and npm. For the fastest check, follow the [quick start](../README.md#run-the-demo-on-windows).

## Run locally

Follow the [PowerShell instructions for both terminals](../README.md#run-the-demo-on-windows). The server requires a separate bearer token of at least 32 characters. The second terminal inherits that token when opened with the provided command.

## Terminal 2 ticket demo

Complete the [two-terminal startup](../README.md#run-the-demo-on-windows) first. In Terminal 2, paste the entire PowerShell block, including both lines containing `'@` or `@'`. It uses the installed MCP client and creates **one synthetic ticket per run** in `.data/tickets.json`. The retry within each run reuses its key.

```powershell
@'
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const client = new Client({ name: 'review-demo', version: '1.0.0' });
async function call(name, args) {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) throw new Error(name + ' failed. Check the server log.');
  return result.structuredContent;
}
try {
  const url = new URL('http://127.0.0.1:3000/mcp');
  await client.connect(new StreamableHTTPClientTransport(url, {
    requestInit: {
      headers: { Authorization: 'Bearer ' + process.env.MCP_SERVICE_TOKEN },
      redirect: 'error'
    }
  }));
  const faq = await call('search_knowledge_base', { query: 'audio', limit: 1 });
  assert.equal(faq.articles[0].id, 'kb-audio');
  const input = {
    idempotencyKey: randomUUID(),
    subject: 'Missing call audio',
    description: 'No sound after checking the selected audio device.'
  };
  const first = await call('create_support_ticket', input);
  const retry = await call('create_support_ticket', input);
  assert.equal(first.duplicate, false);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.ticket.id, first.ticket.id);
  const lookup = await call('get_ticket_status', { ticketId: first.ticket.id });
  assert.equal(lookup.ticket.id, first.ticket.id);
  assert.equal(lookup.ticket.status, 'open');
  console.log(faq.articles[0].id, lookup.ticket.id, lookup.ticket.status, 'retry matched');
} finally {
  await client.close();
}
'@ | node --input-type=module
```

Expect `kb-audio <ticket UUID> open retry matched`. In Terminal 1, look for a successful creation followed by a duplicate. The script prints only the article ID, ticket ID, status and retry check. Never use the Telnyx API key as the local token.

## Webhook and storage settings

Supply `MCP_SERVICE_TOKEN` through the process environment using your local secret manager. Do not put credentials in commands, prompts, transcripts, or logs. `.env` is ignored and is **not automatically loaded**. No Telnyx API key is needed by this local server.

For webhook verification, supply `TELNYX_PUBLIC_KEY` (the account's base64 raw 32-byte Ed25519 public key). `TELNYX_WEBHOOK_TEST_CONTEXTS` optionally maps assistant IDs to `synthetic-alice` or `synthetic-bob`. Missing/invalid verification configuration fails closed with 503. The webhook verifies `telnyx-signature-ed25519` over `telnyx-timestamp + "|" + exact raw body bytes`, accepts at most 300 seconds of past/future skew, limits bodies to 16 KiB, and rejects duplicate event IDs. Its 10-minute, 10,000-entry replay cache is process-local, resets on restart, and must be replaced before public exposure.

The file repository supports one process/repository instance per data file. Neither HTTP entrypoint nor metrics is intended for public exposure; do not tunnel these ports or remove the Host/Origin guards without a separate security review.

## Verification

### Local checks

Run from the repository root after `npm ci`. The smoke test is independent of the running demo server.

```sh
npm test
npm run typecheck
npm run smoke
npm audit
```

- `npm test`: unit/integration tests, genuine Ed25519 crypto with generated test keys, real localhost HTTP, and explicitly **simulated** Actor storage tests. No live Telnyx webhook delivery is implied.
- `npm run smoke`: ephemeral local file-adapter MCP HTTP checks; it does not probe an already running server.

### Optional Docker checks

Start Docker Desktop with Linux containers. From a PowerShell window in the repository root, check Docker and the Edge CLI, then run the transaction suite. The recorded run used Telnyx Edge CLI v0.8.1.

```powershell
docker info
docker compose version
telnyx-edge --version
npm run smoke:transactions
```

If the CLI is only in Downloads, set `$env:TELNYX_EDGE_CLI = Join-Path $HOME 'Downloads/telnyx-edge.exe'` and verify it with `& $env:TELNYX_EDGE_CLI --version`. The script also checks this Windows location automatically.

Expect seven successful checks. To reproduce the old behavior separately, run the following command. An exit code of 1 is expected only when the reported counts match the known failure.

```powershell
npm run smoke:actors
```

- `npm run smoke:transactions`: actual Docker Actor runtime, pinned image sha-d9144b8, SDK 0.16.2. Exercises the production method and cross-process trace propagation, concurrency, isolation, injected CodecError rollback, restart durability, and log redaction. Services stop in finally; test volumes and timestamped sanitized evidence are retained.
- `npm run smoke:actors`: preserved **direct-write negative baseline**, deliberately exits 1 for the known orphan-ticket defect (2/1 after failure/restart; 3/2 after retry). It does not exercise the fixed production transaction path. Do not disguise this comparator as a passing production test.

The Docker checks require Docker Compose and the Telnyx Edge CLI. The direct-write baseline is an optional diagnostic and is excluded from the passing checks.

## Architecture

See the [request path](../README.md#follow-one-request-through-the-code) and [configuration notes](../config/README.md). The local and Edge entrypoints expose the same routes.

| Route | Purpose |
| --- | --- |
| GET `/health` | Process liveness |
| GET `/metrics` | Current process counters |
| `/mcp` | Authenticated Streamable HTTP tools |
| POST `/webhooks/telnyx/dynamic-variables` | Signed initialization events and synthetic context |

[Project home](../README.md) · [References](references.md)
