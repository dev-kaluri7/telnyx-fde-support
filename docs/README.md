# Telnyx support assistant

This project gives a voice assistant three support tools. The backend runs locally. The [assistant and conversation workflow](../config/README.md) are configuration templates. No live call or transfer was tested.

[Architecture and code walkthrough](../README.md#follow-one-request-through-the-code) · [File index](../README.md#repository-map) · [One-page PDF](Telnyx-Project-Review.pdf) · [Local setup](setup.md) · [OpenCode instructions](inference.md)

## What happens when someone asks for help?

Suppose a caller says, “I can’t hear the other person.” Here is the intended conversation and the backend behavior you can test today.

| Step | Tool | What the backend does |
| --- | --- | --- |
| Troubleshoot | `search_knowledge_base` | A search for `audio` returns the audio troubleshooting article from four bundled articles. |
| Open a ticket | `create_support_ticket` | If troubleshooting fails, the assistant should ask for confirmation. The backend saves the ticket and returns its ID. It cannot verify spoken consent. |
| Follow up | `get_ticket_status` | Looks up the ticket by ID. A missing ticket and a ticket owned by another customer both return `NOT_FOUND`. |

The [MCP server](../src/mcp.ts) exposes the tools over HTTP using the Model Context Protocol. The [authentication layer](../src/auth.ts) maps a service token to a demo customer. The model cannot supply a customer ID. The [signed webhook](../src/dynamic-variables.ts) supplies synthetic conversation context. A valid webhook signature alone does not establish a caller’s identity.

The [support service](../src/support.ts) uses a [local file](../src/file-tickets.ts) by default. The [Edge adapter](../src/edge.ts) routes ticket operations to a separate Stateful Actor for each customer. The Docker tests exercise this second path.

## Why cloud integration stopped

The Edge CLI initially reported an invalid key. The December 18, 2026 recheck confirmed the account restriction. I compared direct API responses with the same credential to separate a sign-in problem from a feature restriction. A replacement key also received HTTP 403 for Edge.

| Direct check | Result | Conclusion |
| --- | --- | --- |
| Messaging profiles and model catalog | 200 | The API accepted the credential for these operations. |
| Edge Compute, AI Assistants and MCP servers | 403 | The account could not deploy the function or connect its tools to a hosted assistant. |
| Inference chat completion | 403 | The API reported “This feature is not permitted at this account level.” Listing models did not establish permission to use them. |

OpenCode crashed on Windows. Running it in Docker reached Inference, where the request failed with the same 403 as the direct chat check. The OpenCode coding task is **blocked by HTTP 403**. I escalated the account restriction to Telnyx Support by email. The [diagnostic record](../.devin/opencode-evidence.json) includes the checks and request IDs.

## Why the ticket writes need a transaction

A ticket and its retry record must be saved together. Otherwise, a client retrying after an error can create a second ticket. I started with one ticket and one retry record, then forced a serialization error on the second write. The counts below are **tickets / retry records**.

| Local Docker experiment | After error | After restart | After retry |
| --- | --- | --- | --- |
| Original separate writes | 2 / 1 | 2 / 1 | 3 / 2 |
| Explicit transaction | 1 / 1 | 1 / 1 | 2 / 2 |

The first version left a ticket without a retry record even after restart. [SupportSession.createTicket](../src/support-session.ts) now runs the retry lookup and both writes in one transaction. After the failure, the retry created exactly one new ticket. This test covers the injected serialization error on runtime image `sha-d9144b8` with SDK `0.16.2`. It does not establish recovery from power loss or a cloud outage.

## Reproduce the checks

For an interactive review, [open the two PowerShell terminals](../README.md#run-the-demo-on-windows) and [create a ticket](setup.md#terminal-2-ticket-demo). For a self-contained check, use the commands below.

From the repository root with Node.js 22+ and npm, run the following. No Telnyx key is needed.

```sh
npm ci
npm run smoke
npm test
npm run typecheck
```

| Check | Recorded result |
| --- | --- |
| Local HTTP smoke test | Passed authentication, all three tools, duplicate prevention and customer isolation. The test cleans up its temporary data. |
| Automated tests and type checking | 41 tests passed and TypeScript reported no errors. Webhook tests used generated signing keys. The cache tests used simulated storage. |
| `npm run smoke:transactions` | All seven local Docker checks passed, including rollback, restart recovery and concurrent retries. Requires Docker Compose and the Telnyx Edge CLI. |
| `npm run smoke:actors` | Optional comparison with the original implementation. It deliberately exits with code 1 and reproduces the three incorrect counts above. |

For a running local server, [the probe and investigation guide](operations.md#detect-a-broken-assistant-within-one-minute) explains how to check tool availability and trace a failed ticket. These checks do not measure voice turn timing.

## What remains before a live call

1. After account access is enabled, repeat the API checks and run the OpenCode task. Verify the resulting edit and tests.
2. Verify caller identity, share webhook replay protection across instances and configure secure HTTPS endpoints. The current server accepts local requests only.
3. Bind and test a real Telnyx KV cache if caching is enabled. Deploy the backend and connect the assistant templates to the deployed endpoints.
4. Test a synthetic conversation, confirm all three tool calls in conversation history, then measure call timing and test transfer behavior separately.

[Project home](../README.md) · [References](references.md)
