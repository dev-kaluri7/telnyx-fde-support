# Dynamic Variables webhook configuration

Planned Assistant field: `dynamic_variables_webhook_url` -> `https://<host>/webhooks/telnyx/dynamic-variables` (implemented in `src/dynamic-variables.ts`, routed by both `src/local.ts` and `src/edge.ts`).

Verification: Ed25519 signature over `telnyx-timestamp + "|" + exact raw body bytes`, header `telnyx-signature-ed25519` (base64), account public key supplied via `TELNYX_PUBLIC_KEY`. Rejects >300 s skew, duplicate `data.id` values (bounded process-local replay cache; replace with durable storage before public exposure), non-JSON bodies over 16 KiB, and unsigned requests.

Expected event: `record_type: "event"`, `event_type: "assistant.initialization"`, `payload.assistant_id`. Response: `{ "dynamic_variables": { ... } }` within the documented 1.5 s default timeout (configurable to 10 s).

Current limitation: only two synthetic fixtures (`synthetic-alice`, `synthetic-bob`) via `TELNYX_WEBHOOK_TEST_CONTEXTS`; unmapped assistants return `test_customer_context_available: false` with no identity. Real per-caller identity requires the documented `encrypted_dynamic_variables` / `api_key_ref: "{{mcp_token | mcp_enc_key}}"` flow plus trusted caller verification — caller ID alone is never customer authentication. Not yet implemented or verified.
