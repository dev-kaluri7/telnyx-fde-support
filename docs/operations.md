# Troubleshooting the local backend

Start the server using the [setup guide](setup.md#run-locally). Run the probe from the repository root.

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

[Project home](../README.md) · [References](references.md)
