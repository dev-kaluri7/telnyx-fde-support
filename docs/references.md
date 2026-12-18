# References

## Project files

| Question | Where to look |
| --- | --- |
| Which tools can the assistant call? | [MCP tools](../src/mcp.ts) and [assistant configuration](../config/README.md) |
| How is a customer selected? | [Authentication](../src/auth.ts) and [webhook contract](../config/dynamic-variables.md) |
| What keeps retries from creating duplicates? | [Transaction](../src/support-session.ts) and [ticket storage](../src/actor-tickets.ts) |
| How was the failure reproduced? | [Docker test harness](../scripts/actor-smoke.ts) and [results](README.md#why-the-ticket-writes-need-a-transaction) |
| Which API calls were denied? | [Recorded API checks](../.devin/opencode-evidence.json) |

## Telnyx documentation

- [Actor storage and transactions](https://developers.telnyx.com/docs/edge-compute/stateful-actors/api-reference/storage)
- [Signed webhook handling](https://developers.telnyx.com/docs/edge-compute/guides/ai-assistant-backend)
- [Dynamic variables](https://developers.telnyx.com/docs/inference/ai-assistants/dynamic-variables)
- [OpenCode plugin setup](https://github.com/team-telnyx/ai/blob/main/plugins/opencode/README.md)

[Project home](../README.md)
