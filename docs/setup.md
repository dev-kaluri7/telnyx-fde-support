# Setup and testing

Run all commands from the repository root with Node.js 22+ and npm. For the fastest check, follow the [quick start](../README.md#try-it-locally).

## Run locally

Supply a separate random bearer token of at least 32 characters in the process environment before starting. For a temporary PowerShell session you can generate one without printing it.

```powershell
$env:MCP_SERVICE_TOKEN = node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))"
npm ci
npm start
```

Supply `MCP_SERVICE_TOKEN` through the process environment using your local secret manager. Do not put credentials in commands, prompts, transcripts, or logs. `.env` is ignored and is **not automatically loaded**. No Telnyx API key is needed by this local server.

For webhook verification, supply `TELNYX_PUBLIC_KEY` (the account's base64 raw 32-byte Ed25519 public key). `TELNYX_WEBHOOK_TEST_CONTEXTS` optionally maps assistant IDs to `synthetic-alice` or `synthetic-bob`. Missing/invalid verification configuration fails closed with 503. The webhook verifies `telnyx-signature-ed25519` over `telnyx-timestamp + "|" + exact raw body bytes`, accepts at most 300 seconds of past/future skew, limits bodies to 16 KiB, and rejects duplicate event IDs. Its 10-minute, 10,000-entry replay cache is process-local, resets on restart, and must be replaced before public exposure.

The file repository supports one process/repository instance per data file. Neither HTTP entrypoint nor metrics is intended for public exposure; do not tunnel these ports or remove the Host/Origin guards without a separate security review.

## Verification

```sh
npm test
npm run typecheck
npm run smoke
npm audit
```

- `npm test`: unit/integration tests, genuine Ed25519 crypto with generated test keys, real localhost HTTP, and explicitly **simulated** Actor storage tests. No live Telnyx webhook delivery is implied.
- `npm run smoke`: ephemeral local file-adapter MCP HTTP checks; it does not probe an already running server.
- `npm run smoke:transactions`: actual Docker Actor runtime, pinned image sha-d9144b8, SDK 0.16.2. Exercises the production method and cross-process trace propagation, concurrency, isolation, injected CodecError rollback, restart durability, and log redaction. Services stop in finally; test volumes and timestamped sanitized evidence are retained.
- `npm run smoke:actors`: preserved **direct-write negative baseline**, deliberately exits 1 for the known orphan-ticket defect (2/1 after failure/restart; 3/2 after retry). It does not exercise the fixed production transaction path. Do not disguise this comparator as a passing production test.

The Docker checks require Docker Compose and the Telnyx Edge CLI. The direct-write baseline is an optional diagnostic and is excluded from the passing checks.

## Architecture

```text
Local HTTP server (127.0.0.1:3000; Host and Origin guards)
and the Edge function entrypoint (src/edge.ts, loopback-only guards)
  POST /webhooks/telnyx/dynamic-variables
    Ed25519 + timestamp + replay checks -> synthetic prompt variables
  /mcp -> bearer authentication -> trusted customer context -> MCP tools
    search_knowledge_base -> bundled demo articles + optional KV cache
    create_support_ticket / get_ticket_status -> SupportService
      default: FileTicketRepository -> ignored .data/tickets.json
      Edge: ActorTicketRepository -> customer-hashed SupportSession
        create: explicit storage.transaction, lookup + both writes via txn
  GET /health -> process liveness only
  GET /metrics -> bounded, non-sensitive process-local JSON metrics
```

The Edge entrypoint routes the same signed webhook path; it reads `TELNYX_PUBLIC_KEY` and `TELNYX_WEBHOOK_TEST_CONTEXTS` from the function environment and fails closed (503) when unconfigured. The function remains loopback-only pending a public-deployment security review.

The webhook does not authorize a customer or issue MCP credentials. Its assistant-ID mapping selects only synthetic Alice/Bob fixtures. The MCP service credential maps to `local-demo`; production per-caller authentication remains unimplemented. Raw customer IDs never appear in Actor names. KV is optional and is never authoritative ticket or idempotency storage.

`config/` contains review-only Telnyx AI Assistant artifacts: `assistant.json` (create/update body), `conversation-flow.json` (documented `conversation_flow` graph: greeting speak node, intent prompt node, FAQ / ticket-intake / create / lookup / escalation prompt nodes with LLM and default edges), `mcp-server.json` (HTTP MCP registration with the three-tool `allowed_tools` allowlist), and `dynamic-variables.md` (webhook contract notes). They are not applied to the account; the Assistants and MCP-server APIs currently return HTTP 403. No deterministic tool nodes are used because they require an org-level `shared_tool_id`; attached MCP tools are invoked from prompt nodes.

[Project home](../README.md) · [References](references.md)
