# Telnyx AI Assistant configuration

Review artifacts for the planned Voice AI deployment. Nothing here is applied to the account; AI Assistants API access currently returns HTTP 403 "Feature not permitted". Field names follow the official Assistants API and Conversation Workflows documentation.

Files:

- `assistant.json`: Assistant create/update body for `POST /v2/ai/assistants`. Placeholders use the `REPLACE_*` convention. The `conversation_flow` graph is in `conversation-flow.json`; the Portal workflow editor can also build it interactively.
- `conversation-flow.json`: the `conversation_flow` object. Node types are `speak` and `prompt`; edge conditions are `llm`, `expression`, or `default`, per the documented schema. Deterministic tool nodes are not used because they require an org-level `shared_tool_id`; attached MCP tools are invoked from prompt nodes instead.
- `mcp-server.json`: MCP server registration body for `POST /v2/ai/mcp_servers` (`type: "http"`, endpoint URL, Integration Secrets `api_key_ref`, exact `allowed_tools` allowlist). Attach the returned server ID to the assistant's `mcp_servers` array.
- `dynamic-variables.md`: webhook configuration notes for `dynamic_variables_webhook_url`, signature verification, and response contract.

Deployment prerequisites (all blocked today): AI Assistants enabled on the account, a publicly reachable HTTPS MCP endpoint and webhook endpoint, an Integration Secrets entry for the MCP bearer credential, and a real per-caller customer identity design replacing the `local-demo` mapping. Do not apply these configs or provision resources without approval.

For the review template, merge the graph into the assistant's `conversation_flow` field before validation. Only the first speak node delivers the opening greeting. The optional synthetic name in the assistant instructions is for personalization only. Use a neutral response if the name or availability flag is missing. The closing prompt says goodbye without hanging up automatically. Human transfer is unavailable in this demo. No transfer destination is configured.

The local graph test checks references, reachability and selected fallback paths. It cannot validate live model routing or provider acceptance. The Edge and webhook handlers both reject non-loopback hosts. Enabling the account alone will not make these endpoints reachable.
