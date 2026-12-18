# Telnyx FDE support assistant

Local, authenticated support backend with three MCP tools, a synthetic Dynamic Variables Webhook, and an explicitly transactional Telnyx Stateful Actor adapter. No frontend or cloud deployment is included. The last read-only account checks returned HTTP 403 account-level restrictions for Edge Compute and AI Assistants; local tests do not remove those restrictions.

## Quick check for reviewers

With Node.js 22+ and npm, run these commands from the repository root. No Telnyx account, Docker, or local secrets are required for this check.

```sh
npm ci
npm test
npm run typecheck
npm run smoke
```

The smoke test starts a temporary server, checks all three tools over HTTP, and removes its demo data. For the persistent local server, set `MCP_SERVICE_TOKEN` first (see **Run locally**). The optional Docker suites are described under **Verification**.

| Capability | Scope |
| --- | --- |
| Knowledge search | Matches curated topic tags across four bundled articles. Optional KV uses a five-minute default TTL. No live KV namespace is bound. |
| Ticket creation and lookup | Returns ID, subject, status, priority and creation time. Storage keeps ownership and idempotency fields internal. |
| Conversation workflow | Template only. Caller confirmation and stable retry keys rely on assistant instructions. The server checks duplicate keys but cannot verify spoken consent. |
| Voice and escalation | No live calls or transfers. The demo offers ticket intake when a caller asks for a human. |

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

## Observability design

Application logs are JSON lines on stderr with:

- `timestamp`, `correlationId`, `component`, `operation`, `outcome`, `durationMs`.
- `errorCategory` on failures: authentication, validation, domain, replay, configuration, storage, or internal.
- `requestId` and `tool` retained as compatibility aliases; the request ID now equals the correlation ID.

Components include webhook, MCP, service, both repository adapters, Actor, and local HTTP. Creation outcomes distinguish `success` (new ticket) from `duplicate` (successful retry). An idempotency conflict is a domain error, not a storage transaction failure. Errors propagate unchanged through storage layers; only MCP's existing boundary converts them to safe tool errors.

Telemetry accepts only fixed component/operation/outcome labels and explicitly builds every log record. It never serializes request headers, arguments, results, exception messages/stacks, ticket IDs, subjects, descriptions, idempotency keys, signing keys, tokens, or raw customer identifiers. Correlation IDs are opaque pseudonymous identifiers, not authentication. Invalid/free-form correlation headers are replaced. UUID correlation markers are domain-hashed into `trace-<SHA-256>`; returned trace IDs can be forwarded unchanged. Do not encode customer data or credentials into tracing markers.

`AsyncLocalStorage` carries context across in-process asynchronous work. Actor RPC explicitly carries an optional trace context argument separately from the model-facing inputs. Each Actor operation establishes its own async context; no mutable global "current request" is used.

### Joining webhook and MCP requests

A webhook request and a later MCP call are different inbound requests. The webhook returns `X-Correlation-Id`; a trusted local integration/test client can forward this header on subsequent MCP requests. Alternatively it can send the same synthetic UUID marker on both requests. The repository then forwards the internal trace across Actor RPC. Each unrelated request otherwise receives a fresh ID.

**No automatic Telnyx conversation bridge is claimed.** Telnyx has not been configured or verified to forward this header. A future trusted bridge must carry a stable conversation/operation marker without weakening customer authentication; plain dynamic variables are not authorization. Local tests explicitly forward the returned ID and verify the full chain.

### Metrics

Read `GET http://127.0.0.1:3000/metrics`. It requires no bearer token because it is restricted to the existing localhost listener and Host/Origin checks. Only GET is supported; responses are `no-store`. There are no customer, ticket, URL, token, or correlation-ID labels.

The JSON contains `startedAt`, `scope: "process-local"`, and `series`. Each series has component, operation, outcome, optional error category, count, cumulative duration sum/max in milliseconds, and last timestamp. Mean latency is `durationMsSum / count`. Compare snapshots over time for rates; reset baselines when `startedAt` changes. Metrics are bounded in cardinality, retained only in memory, and reset on process restart.

The default `npm start` server searches the bundled articles directly. Its metrics omit cache series. Cache activity appears only when a cache adapter handles a request, as in the simulated tests or an Edge function with a configured `KNOWLEDGE_CACHE` binding.

| Signal | Select series |
| --- | --- |
| Knowledge cache | component=cache, operation=read or write. Reads distinguish hit and miss. Failures appear as INTERNAL_ERROR. |
| Webhook count/latency | component=webhook, operation=request; sum outcomes |
| MCP invocation count/latency | component=mcp, operation=one of the three tool names; includes SDK-rejected validation calls |
| New-ticket successes / retries / failures | component=service, operation=create, outcome=success / duplicate / failure |
| Actor transaction failures | component=actor, operation=transaction, errorCategory=storage |
| Authentication failures | errorCategory=authentication: webhook/request or mcp/authenticate |

Logger sink failures do not change business outcomes. Categories identify the failure boundary, not a proven root cause; for example, an unexpected exception in an Actor transaction is labeled storage even if a policy invariant caused it. HTTP Host/Origin rejections are counted under http/request, before the webhook or MCP handler runs. Durations are inclusive; do not add durations across layers. Each layer emits its own event: do not sum MCP, service, repository and Actor counts as though they were separate tickets.

**Process boundary:** the local server's endpoint includes its webhook/MCP/file-repository metrics. An Edge function and its Actor runtime are separate processes: function metrics do not aggregate Actor counters. Actor transaction-failure metrics remain in the Actor process and are emitted as correlated Actor log events. Inspect those events alongside function logs for exact transaction failures; a function-side repository failure alone could instead be a transport failure. There is no metrics backend or distributed aggregation platform.

## Detect a broken assistant within one minute

This is a **local-backend detection target**, not a guarantee for live Telnyx voice calls, STT/TTS, account entitlement, webhook delivery, or external networks.

1. Build once, start the local server, and set the same service credential in the monitoring process environment.
2. Schedule `npm run probe` every 10 seconds with at most one active probe. The probe connects to the **running server**, checks `/health`, authenticates MCP, discovers exactly three tools, and runs a read-only FAQ search. It has a 45-second deadline and exits nonzero on failure. Alert immediately on a failed probe or missing heartbeat; do not rebuild inside this interval. This targets detection within about 55 seconds from the next eligible check, assuming the scheduler is healthy. A 60-second schedule alone can take up to 105 seconds including the deadline; it is not sufficient for the one-minute target.
3. Inspect `/metrics` deltas: any new authentication, webhook configuration, storage, or MCP internal failure requires investigation. Zero traffic is not evidence of health; the active probe supplies a known signal. Use last timestamps and latency deltas to identify stalled requests. A liveness 200 alone is not tool readiness.
4. The probe defaults to `http://127.0.0.1:3000/mcp`. `SUPPORT_PROBE_URL` can select another loopback-only HTTP MCP endpoint for tests; public URLs and redirects are refused.
5. On failure, check the probe's `stage` field. If the reason is `UNAUTHORIZED`, the MCP endpoint returned HTTP 401. Check that the server and probe use the same `MCP_SERVICE_TOKEN` without printing the token. A `configuration` failure can mean a missing token or an invalid local URL. A `health` failure means the health check did not complete successfully.
6. The probe is read-only: it does not prove ticket writes, Actor durability, or webhook signing are healthy. Run the signed-webhook tests and Docker transaction suite for those paths. Until cloud access and real conversation tests are available, report live Voice AI status as **unverified/account-blocked**, not healthy.

## Investigate a failed ticket creation

1. Obtain `X-Correlation-Id` from the failed MCP HTTP response or the trusted integration's marker. Search the JSON log records for the exact `correlationId`; preserve the time window. Do not collect request bodies or credentials for diagnosis.
2. Follow components: `mcp/create_support_ticket` -> `service/create` -> `file_repository/create` or `actor_repository/create` -> `actor/transaction`. Logs are completion events, so the deepest operation usually appears first. Parallel operations sharing a conversation marker can interleave; use a separate marker per operation when exact one-to-one tracing is required.
3. Classify the failure:
   - `UNAUTHORIZED`: verify secret configuration privately; never paste or print the token. No tool execution should follow.
   - `VALIDATION_ERROR`: inspect the input contract without logging values; required creation fields are idempotencyKey, subject and description.
   - `IDEMPOTENCY_CONFLICT`: do not blindly generate another key; confirm whether this is the same confirmed operation with changed details.
   - Actor transaction `INTERNAL_ERROR` with storage category: verify rollback evidence and runtime health. Do not remove the explicit transaction wrapper.
   - Repository failure with no matching Actor record: investigate dispatch/readiness/transport and missing runtime logs rather than assuming transaction rollback.
4. Compare service success/duplicate/failure counters with Actor events. Retry the same confirmed operation with its original idempotency key. Never declare success without a successful tool response; a lost response may already have committed.
5. For the synthetic Docker fixture, use Compose logs from both function and Actor services and filter their application JSON records by the same ID. The production transaction smoke suite verifies this join, error category, rollback and secret omission. Keep diagnostics test-only and customer-scoped.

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

Official references: [Actor storage](https://developers.telnyx.com/docs/edge-compute/stateful-actors/api-reference/storage), [signed dynamic-variable callbacks](https://developers.telnyx.com/docs/edge-compute/guides/ai-assistant-backend), [dynamic variables](https://developers.telnyx.com/docs/inference/ai-assistants/dynamic-variables).

## Telnyx Inference through the official OpenCode plugin

The FDE challenge requires a real coding task through Telnyx Inference in OpenCode; implementing code in another agent or listing models is not sufficient.

**Measured result on December 17, 2026, rechecked December 18, 2026: this mandatory requirement is still BLOCKED, not fulfilled.** The December 18 recheck confirmed unchanged results: `/v2/messaging_profiles` 200; `/v2/compute/funcs`, `/v2/ai/assistants`, and `/v2/ai/mcp_servers` all 403 "Feature not permitted"; a minimal `/v2/ai/chat/completions` probe returned 403 "This feature is not permitted at this account level." Request IDs and details are recorded in `.devin/opencode-evidence.json` under `accountDiagnosticRecheck`. Model discovery returned HTTP 200 and the official plugin registered the three enabled models. Native Windows coding startup crashed with 0xC0000005. The Docker fallback reached the real Inference service through OpenCode but received HTTP 403, with no model completion, no tool executions, and no change to the target test. An independent minimal chat-completion diagnostic returned the same 403 with: "This feature is not permitted at this account level." There is no successful Inference coding evidence, and no model-generated code was added.

Ask Telnyx Support or the challenge contact to enable **Inference chat completions** for this account. Model-catalog access and an Active API key do not establish generation authorization. No new key or account/billing change was made. After enablement, rerun the Docker task command below and only then claim successful usage if the recorded completion/edit checks and project tests pass.

Project setup is stored under `.devin/`:

- `opencode.json`: OpenCode **V1** configuration, Telnyx-only provider, pinned official server-plugin artifact, sharing disabled, and narrow read/edit permissions. This is headless setup; the optional `/telnyx` TUI manager is not configured or verified.
- `telnyx-models.json`: the three enabled hosted models. The live catalog contains additional hosted models; see `opencode-evidence.json` for the dated list.
- `run-opencode.mjs`: secure launcher and sanitized execution recorder. It loads the current `TELNYX_API_KEY` directly from `.env`, overrides an inherited key, and forwards only that credential to the child. It does not modify `.env` or the existing CLI auth store. Other secrets from `.env` are not forwarded.
- `opencode-evidence.json`: model-catalog HTTP status, model IDs/tasks, CLI/plugin versions, native crash history, tool completion counts, token usage, and before/after hashes of the edited test. No credentials or raw transcripts are saved in this evidence file.

Official instructions: [Telnyx plugin README](https://github.com/team-telnyx/ai/blob/main/plugins/opencode/README.md). They describe `opencode plugin @telnyx/opencode` and either interactive `opencode auth login --provider telnyx --method "API Key"` or `TELNYX_API_KEY` environment authentication. This project uses the documented environment option to avoid copying the credential into another auth store. Do not put a key in a command line or configuration file.

### Windows findings and setup

The installed global OpenCode **2.6.1** binary reports its version, but its npm shim directory is absent from this session's PATH and `plugin list` reports ECONNREFUSED with its background service unavailable. V2's plugin/configuration interface differs from the published Telnyx V1 integration. No global installation or auth settings were replaced.

For a separately pinned V1 runtime, run from the project root:

```sh
npm install --prefix .devin/opencode-runtime --no-audit --no-fund --save-exact opencode-ai@1.19.6 opencode-windows-x64-baseline@1.19.6 @telnyx/opencode@0.1.6
node .devin/run-opencode.mjs models
```

Both normal and CPU-baseline Windows builds initially exited with **0xC0000005** when loading model/plugin functionality. A credential-free `--pure` control exited successfully. The published plugin also registered models successfully when loaded under Node.js. The tested combination of the local published plugin entry, CPU-baseline runtime and `OPENCODE_DISABLE_MODELS_FETCH=1` subsequently listed the three Telnyx models. **Native Windows coding-task startup still crashed**; do not treat model listing as a successful model request. The exact native crash root cause is not established, and no antivirus or security controls were disabled.

The launcher disables only OpenCode's unrelated built-in model-catalog fetch; the official Telnyx plugin still fetches its live catalog from `GET https://api.telnyx.com/v2/ai/models`. It points to Telnyx's own OpenAI-compatible inference endpoint and retains the plugin's tools/output-token compatibility workaround. The selected model is `telnyx/moonshotai/Kimi-K2.6`, variant `no-thinking`; other providers are disabled.

### Disposable Linux Docker fallback

Docker Desktop with Linux containers and host Node.js 22+ are required:

```sh
docker pull node:22.21.1-bookworm-slim
node .devin/run-opencode.mjs models --docker
node .devin/run-opencode.mjs task --docker
npm test
npm run typecheck
```

The container installs pinned OpenCode **1.19.6** and `@telnyx/opencode` **0.1.6** into an ignored tooling cache, loading the unmodified published server module. It receives the key through an environment variable name, not a command argument. `.env` is **not mounted**. Application sources and project instructions are read-only; only the test directory is writable, and tool permissions restrict edits to `test/observability.test.ts`. Shell, subagents, arbitrary reads, and external tools are denied. No ports are published. Containers are removed on completion; a timed-out run is stopped by the launcher. The image and ignored tooling caches are retained for reuse.

`task` intentionally asks OpenCode to append one correlation-ID regression test to the existing project; it is not a health probe and should not be run repeatedly just to check connectivity. Inspect and test any generated change. A completed coding run requires successful model events, a completed edit tool, a changed test-file hash, and subsequent project tests; a zero exit code or model list alone is not proof. The current measured result is recorded in `.devin/opencode-evidence.json`.

The inference model catalog returned **HTTP 200** with the existing key. This is a separate authorization surface from the previously restricted AI Assistants and Edge Compute APIs; catalog access does not imply those products are enabled or that generation has succeeded.
