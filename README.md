# Telnyx FDE Support Assistant

**A working local support backend with a proposed Telnyx voice integration.** An assistant can search four help articles, open a support ticket and check its status through the Model Context Protocol (MCP). The demo uses a local client in place of a live caller. There is no web interface or telephone number to call.

[Run the demo](#run-the-demo-on-windows) · [Walk through the code](#follow-one-request-through-the-code) · [Every file explained](#repository-map) · [One-page PDF](docs/Telnyx-Project-Review.pdf)

## Project checklist

Results through December 18, 2026. The local demo runs without a Telnyx account. The live voice assistant has not been deployed.

### Backend and tests

| Check | Result |
| --- | --- |
| TypeScript build and type checking | Passed |
| Automated tests | 41/41 passed |
| Local HTTP smoke test | Passed |
| Local MCP tool discovery | 3/3 tools found |
| Knowledge search | Passed · 4 bundled articles |
| Create a support ticket | Passed · returned an open ticket |
| Retrieve ticket status | Passed · same ticket ID |
| Retry the same request | Passed · one ticket saved |
| File storage after restart | Passed locally |
| Customer isolation | Passed with two demo customers |
| Actor transactions in Docker | 7/7 checks passed |
| Rollback after a failed write | Passed · no orphan ticket after restart |
| Original direct-write comparison | 3 expected failures · exit code 1 |
| Signed webhook | Passed locally with generated keys |
| Health and metrics endpoints | HTTP 200 |
| Read-only probe | Passed · found the audio article |
| Correlation IDs and log redaction | Passed locally and in Docker |
| KV cache fallback | Passed with simulated storage |

### Telnyx account and OpenCode

| Check | Result |
| --- | --- |
| Messaging profiles | HTTP 200 · key accepted |
| Model catalog | HTTP 200 · 16 hosted models recorded |
| OpenCode 1.19.6 | Installed for the project |
| Telnyx plugin 0.1.6 | Configured · 3 models registered |
| Native Windows coding attempt | Crash · `0xC0000005` · cause unknown |
| Docker coding attempt | Blocked · HTTP 403 from Telnyx Inference |
| Direct chat completion | Blocked · HTTP 403 (account restriction) |
| OpenCode coding task via Telnyx Inference | **Blocked** · HTTP 403 · Escalated by email |
| Edge Compute access | Blocked · HTTP 403 (account restriction) |
| AI Assistants access | Blocked · HTTP 403 (account restriction) |
| Hosted MCP server access | Blocked · HTTP 403 (account restriction) |

I emailed Telnyx Support about the account restriction. OpenCode could not generate a code change. I’ll retry the coding task once access is enabled.

The [saved evidence](.devin/opencode-evidence.json) lists 16 hosted models and 3 registered in OpenCode. A separate diagnostic reported 33 models, but its full list was not saved. The account could list models but could not run a chat completion.

### Remaining integration work

| Check | Result |
| --- | --- |
| Assistant and [workflow](config/conversation-flow.json) | Templates ready · configuration pending |
| Cloud deployment | Blocked · HTTP 403 on Edge access |
| Live KV storage | No namespace bound |
| Real caller authentication | Unimplemented · demo token only |
| Webhook replay protection | Local memory only · resets on restart |
| Live webhook delivery | Untested |
| Live calls and human transfers | Untested |
| Voice latency, interruptions and turn taking | Unmeasured |

### Expected local error responses

These checks passed when the backend rejected the test request. The local HTTP 403 below comes from the server’s Host and Origin checks. The cloud HTTP 403 above came from Telnyx account restrictions.

| Check | Result |
| --- | --- |
| Missing or invalid MCP token | HTTP 401 |
| Untrusted Host or Origin | HTTP 403 |
| Invalid webhook payload | HTTP 400 |
| Invalid signature or expired timestamp | HTTP 401 |
| Repeated webhook event ID | HTTP 409 |
| Webhook body above 16 KiB | HTTP 413 |
| Missing webhook verification configuration | HTTP 503 |
| Retry key reused with different ticket details | `IDEMPOTENCY_CONFLICT` |
| Missing ticket or another customer’s ticket | `NOT_FOUND` |

## Run the demo on Windows

Use **PowerShell 7**, Node.js 22+ with npm, and Git. The local checks need no Docker, Telnyx account or API key. Use synthetic data only.

### Terminal 1 — install and check the project

For a fresh checkout, run these commands from the folder where you keep projects. If you already have the repository, open its root folder and skip the first two lines.

```powershell
git clone https://github.com/dev-kaluri7/telnyx-fde-support.git
Set-Location telnyx-fde-support
node --version
npm ci
npm run typecheck
npm test
npm run smoke
```

Expect clean type checking, 41 passing tests and a final `PASS` from the smoke test. **The smoke test starts its own temporary server and stops it.** Stop here for a quick review, or continue to inspect a running server.

### Terminal 1 — start the persistent server

Run all three lines in the same window. The second line opens **Terminal 2** in the same folder with the same temporary credential. Keep both windows open.

```powershell
$env:MCP_SERVICE_TOKEN = node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))"
Start-Process -FilePath pwsh -WorkingDirectory (Get-Location).Path -ArgumentList '-NoProfile'
npm start
```

Wait for a JSON log with `operation` set to `startup` and `outcome` set to `success`. The server listens on `127.0.0.1:3000`. The credential is for this local demo only. The server does not load `.env` automatically.

### Terminal 2 — check the running server

In the window opened by the previous command, run

```powershell
Invoke-RestMethod 'http://127.0.0.1:3000/health'
npm run probe
(Invoke-RestMethod 'http://127.0.0.1:3000/metrics').series | Format-Table
```

| Check | Expected result | What it proves |
| --- | --- | --- |
| Health | `status` is `ok` | The HTTP server responds. |
| Probe | `outcome` is `success` with a correlation ID | The client authenticated, discovered exactly three tools and retrieved the audio article. |
| Metrics | Rows with operations, outcomes and counts | This process recorded activity. Counters reset on restart. |

**To create and retrieve a ticket**, paste the [ticket demo](docs/setup.md#terminal-2-ticket-demo) into Terminal 2. It calls the real MCP endpoint, retries the same request and checks the returned ticket ID. The probe alone never creates tickets.

If the probe reports `UNAUTHORIZED`, close Terminal 2 and stop the server with Ctrl+C. Repeat the three startup lines together. An unrelated window will not inherit the token. For connection errors, check the startup log and port 3000 first. See [probe diagnostics](docs/operations.md).

**Finish** by closing Terminal 2, pressing Ctrl+C in Terminal 1 and running `Remove-Item Env:MCP_SERVICE_TOKEN`. The local ticket file remains available after a restart.

## Follow one request through the code

A customer reports, “I can’t hear the other person.” The intended voice workflow would ask permission before filing a ticket. The local demo directly exercises the backend steps below.

```mermaid
flowchart TD
  C["Local MCP client"] --> H["HTTP host and origin checks"]
  H --> A["Bearer token and customer lookup"]
  A --> M["MCP tool and input validation"]
  M --> S["SupportService"]
  S -->|Search| K["Four articles and optional KV cache"]
  S -->|Ticket| R["TicketRepository"]
  R -->|npm start| F["Local JSON file"]
  R -->|Edge adapter| T["Customer Actor transaction"]
  W["Signed webhook"] --> V["Synthetic conversation variables"]
```

1. **Authenticate.** [HTTP routing](src/http.ts) checks Host and Origin. [Authentication](src/auth.ts) verifies a bearer token and supplies `local-demo`. Model input cannot choose a customer. The webhook is a separate request and cannot grant ticket access.
2. **Search.** [MCP registration](src/mcp.ts) dispatches `search_knowledge_base` with `query: "audio"`. [SupportService](src/support.ts) matches topic tags and ranks the articles. The first result is `kb-audio`. An unrelated query can return an empty list.
3. **Create.** The client submits a subject, description and retry key to `create_support_ticket`. Priority defaults to `normal`. The service validates the input, adds the trusted customer and saves an open ticket. The response includes its ID, subject, status, priority and creation time. The customer ID, description and retry key stay internal.
4. **Retry.** If the response is lost, reuse the same key and details. The server returns the original ID and `duplicate: true`. Changing the details under that key returns `IDEMPOTENCY_CONFLICT`. A new key represents a new operation.
5. **Look up.** `get_ticket_status` takes a ticket UUID. A missing ticket and one belonging to another customer both return `NOT_FOUND`. There is no tool to edit or resolve tickets.

## Why these design choices matter

| Decision | Reason | Trade-off |
| --- | --- | --- |
| One service with two storage adapters | Reviewers can run the same tool logic without cloud access. | File writes are queued in one process only. Use Docker to test Actor behavior. |
| One Actor per customer | A customer can retrieve tickets across sessions. A hashed Actor name avoids putting raw customer IDs in storage names. | The server still needs to verify the caller before choosing the Actor. |
| Explicit transaction for ticket and retry record | A failed second write once left a ticket behind. Retrying then created another ticket. | The test verifies a specific serialization error on one runtime version. |
| Topic tags and optional KV | Four curated articles have predictable search results. A cache failure still allows a direct search. | The search can miss synonyms. The cache never decides ownership or stores tickets. |
| Local access only | Customer mapping is synthetic and webhook replay history is held in memory. | Public access requires verified identities, shared replay protection and secure HTTPS routing. |

### What the failure tests showed

The Docker test started with one ticket and one retry record. It forced an unsupported value into the second write. Each cell shows **tickets / retry records**.

| Implementation | After failure | After restart | After successful retry |
| --- | --- | --- | --- |
| Original separate writes | 2 / 1 | 2 / 1 | 3 / 2 |
| [Explicit transaction](src/support-session.ts) | 1 / 1 | 1 / 1 | 2 / 2 |

The original ticket survived without its retry record. Moving the lookup and both writes into the same transaction prevented that partial save. [Docker instructions](docs/setup.md#verification) distinguish the passing suite from the deliberately failing comparison.

### How the account issue was diagnosed

The CLI reported an invalid key. On December 18, direct requests with the same key returned **200** for messaging profiles and model discovery, but **403** for Edge, Assistants, MCP registration and chat completion. A replacement key also failed on Edge. The API explicitly reported an account-level feature restriction. [Diagnostic evidence](.devin/opencode-evidence.json) and [remaining work](docs/README.md#what-remains-before-a-live-call) explain what to verify after enablement.

## Repository map

The tables cover all 48 files in this snapshot. Each link opens the file. For the shortest code review, start with `local.ts`, follow `mcp.ts` into `support.ts`, then compare the two storage adapters.


### Request handling and storage

| File | Responsibility |
| --- | --- |
| [`src/local.ts`](src/local.ts) | Starts the Node server, chooses file storage, reads process settings and handles shutdown. |
| [`src/http.ts`](src/http.ts) | Checks Host and Origin, routes MCP and webhook requests, and serves health and metrics. |
| [`src/auth.ts`](src/auth.ts) | Validates the bearer token with a fixed-length hash comparison and returns a trusted customer context. |
| [`src/mcp.ts`](src/mcp.ts) | Registers the three tools and translates service results and failures into MCP responses. |
| [`src/support.ts`](src/support.ts) | Defines the input schemas, four articles, ranking rules, ticket operations and public response fields. |
| [`src/file-tickets.ts`](src/file-tickets.ts) | Queues writes, checks retries per customer and replaces the local JSON file via a temporary file. |
| [`src/edge.ts`](src/edge.ts) | Exposes the Edge fetch handler, connects Actor storage and uses KV only when a binding exists. |
| [`src/actor-tickets.ts`](src/actor-tickets.ts) | Derives a stable Actor name per customer, checks ownership and maintains ticket and retry records. |
| [`src/support-session.ts`](src/support-session.ts) | Runs ticket creation inside one Actor transaction and handles lookups. |
| [`src/knowledge-cache.ts`](src/knowledge-cache.ts) | Builds cache keys, validates stored results and sets the five-minute default expiry. |
| [`src/dynamic-variables.ts`](src/dynamic-variables.ts) | Checks the webhook signature, timestamp, size and replay history before returning synthetic context. |
| [`src/observability.ts`](src/observability.ts) | Carries correlation IDs through requests and records structured events, counts and durations. |

### Verification commands and tests

| File | Responsibility |
| --- | --- |
| [`scripts/smoke.ts`](scripts/smoke.ts) | Starts an isolated temporary server and checks HTTP authentication, access boundaries and all three tools. |
| [`scripts/probe.ts`](scripts/probe.ts) | Checks the running server within 45 seconds and reports the failed stage without printing credentials. |
| [`scripts/actor-smoke.ts`](scripts/actor-smoke.ts) | Builds the Docker fixtures, runs concurrent requests, injects a failure and compares state after restart. |
| [`test/support.test.ts`](test/support.test.ts) | Covers tool contracts, lookup results, file persistence, input rejection and workflow connectivity. |
| [`test/actors.test.ts`](test/actors.test.ts) | Simulates Actor routing, customer separation, retries and reconstructed state. |
| [`test/support-session.test.ts`](test/support-session.test.ts) | Verifies transaction-handle use, ownership checks and propagation of write failures. |
| [`test/knowledge-cache.test.ts`](test/knowledge-cache.test.ts) | Exercises simulated KV reads, writes, validation and fallback behavior. |
| [`test/dynamic-variables.test.ts`](test/dynamic-variables.test.ts) | Signs sample events and checks signature rejection, replay handling and synthetic mappings. |
| [`test/observability.test.ts`](test/observability.test.ts) | Checks trace continuity, redaction, metrics and the running-server probe with valid and invalid tokens. |
| [`test/runtime-security.test.ts`](test/runtime-security.test.ts) | Checks that diagnostic controls stay out of the normal Edge handler and webhook verification fails safely. |
| [`test/runtime/entry.ts`](test/runtime/entry.ts) | Preserves the original two-write failure for comparison in a test-only Docker fixture. |
| [`test/runtime/transaction-entry.ts`](test/runtime/transaction-entry.ts) | Injects the same failure while exercising the actual SupportSession transaction method. |

### Voice configuration and OpenCode

| File | Responsibility |
| --- | --- |
| [`config/README.md`](config/README.md) | Lists deployment prerequisites and explains how the assistant configuration files fit together. |
| [`config/assistant.json`](config/assistant.json) | Defines the assistant instructions, model placeholder and integration settings. |
| [`config/conversation-flow.json`](config/conversation-flow.json) | Routes the greeting, FAQ, ticket intake, confirmation, lookup, escalation and closing steps. |
| [`config/mcp-server.json`](config/mcp-server.json) | Describes the HTTP MCP endpoint, secret reference and three allowed tools. |
| [`config/dynamic-variables.md`](config/dynamic-variables.md) | Explains signed startup context and the remaining work for caller-specific credentials. |
| [`.devin/opencode.json`](.devin/opencode.json) | Limits OpenCode providers and file access for the coding task. |
| [`.devin/telnyx-models.json`](.devin/telnyx-models.json) | Lists the hosted models selected for the plugin. |
| [`.devin/run-opencode.mjs`](.devin/run-opencode.mjs) | Launches OpenCode locally or in Docker and records whether the coding task completed. |
| [`.devin/opencode-evidence.json`](.devin/opencode-evidence.json) | Records dated API results, model discovery and the unsuccessful coding attempt. |

### Build and development files

| File | Responsibility |
| --- | --- |
| [`package.json`](package.json) | Defines the Node version, dependencies and npm commands. |
| [`package-lock.json`](package-lock.json) | Pins the dependency tree used by npm ci. |
| [`tsconfig.json`](tsconfig.json) | Enables strict TypeScript checks and compiles the source, scripts and tests into dist. |
| [`telnyx.toml`](telnyx.toml) | Selects the Edge entrypoint and binds SUPPORT_SESSION to the SupportSession class. |
| [`telnyx-env.d.ts`](telnyx-env.d.ts) | Supplies generated TypeScript types for the Actor binding. |
| [`.env.example`](.env.example) | Lists empty configuration names. The Node server reads its process environment. |
| [`.gitignore`](.gitignore) | Keeps secrets, local tickets, dependencies, compiled output and runtime caches out of Git. |
| [`AGENTS.md`](AGENTS.md) | Gives coding tools project guidance. The Docker OpenCode launcher mounts this file read-only. |

### Documentation

| File | Responsibility |
| --- | --- |
| [`README.md`](README.md) | Provides the two-terminal walkthrough, architecture, status and file index. |
| [`docs/README.md`](docs/README.md) | Explains the customer scenario, diagnosis, test results and remaining work. |
| [`docs/Telnyx-Project-Review.pdf`](docs/Telnyx-Project-Review.pdf) | Summarizes the findings on one page and links to the tested application revision. |
| [`docs/setup.md`](docs/setup.md) | Includes the live local ticket example, webhook configuration and Docker commands. |
| [`docs/operations.md`](docs/operations.md) | Explains how to interpret probe failures and trace one ticket request through logs. |
| [`docs/inference.md`](docs/inference.md) | Describes the Windows issue, Docker workaround and OpenCode retry after authorization. |
| [`docs/references.md`](docs/references.md) | Links the implementation and test evidence to the relevant Telnyx documentation. |
