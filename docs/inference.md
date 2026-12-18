# OpenCode and Telnyx Inference

The challenge requires a real coding task through Telnyx Inference. The December 18 check returned HTTP 200 for model discovery and HTTP 403 for chat completion. The coding task is **blocked**. I escalated the account restriction to Telnyx Support by email. OpenCode made no edit. See the [API comparison](README.md#why-cloud-integration-stopped) and [recorded results](../.devin/opencode-evidence.json).

After Telnyx enables chat completions, use the Docker instructions below from the repository root. The task can edit a test file. Review the diff and rerun the tests before accepting any edit.

Project setup is stored under `.devin/`:

- `opencode.json`: OpenCode **V1** configuration, Telnyx-only provider, pinned official server-plugin artifact, sharing disabled, and narrow read/edit permissions. This is headless setup; the optional `/telnyx` TUI manager is not configured or verified.
- `telnyx-models.json`: the three enabled hosted models. The live catalog contains additional hosted models; see `opencode-evidence.json` for the dated list.
- `run-opencode.mjs`: secure launcher and sanitized execution recorder. It loads the current `TELNYX_API_KEY` directly from `.env`, overrides an inherited key, and forwards only that credential to the child. It does not modify `.env` or the existing CLI auth store. Other secrets from `.env` are not forwarded.
- `opencode-evidence.json`: model-catalog HTTP status, model IDs/tasks, CLI/plugin versions, native crash history, tool completion counts, token usage, and before/after hashes of the edited test. No credentials or raw transcripts are saved in this evidence file.

Official instructions: [Telnyx plugin README](https://github.com/team-telnyx/ai/blob/main/plugins/opencode/README.md). They describe `opencode plugin @telnyx/opencode` and either interactive `opencode auth login --provider telnyx --method "API Key"` or `TELNYX_API_KEY` environment authentication. This project uses the documented environment option to avoid copying the credential into another auth store. Do not put a key in a command line or configuration file.

## Windows findings and setup

The installed global OpenCode **2.6.1** binary reports its version, but its npm shim directory is absent from this session's PATH and `plugin list` reports ECONNREFUSED with its background service unavailable. V2's plugin/configuration interface differs from the published Telnyx V1 integration. No global installation or auth settings were replaced.

For a separately pinned V1 runtime, run from the project root:

```sh
npm install --prefix .devin/opencode-runtime --no-audit --no-fund --save-exact opencode-ai@1.19.6 opencode-windows-x64-baseline@1.19.6 @telnyx/opencode@0.1.6
node .devin/run-opencode.mjs models
```

Both normal and CPU-baseline Windows builds initially exited with **0xC0000005** when loading model/plugin functionality. A credential-free `--pure` control exited successfully. The published plugin also registered models successfully when loaded under Node.js. The tested combination of the local published plugin entry, CPU-baseline runtime and `OPENCODE_DISABLE_MODELS_FETCH=1` subsequently listed the three Telnyx models. **Native Windows coding-task startup still crashed**; do not treat model listing as a successful model request. The exact native crash root cause is not established, and no antivirus or security controls were disabled.

The launcher disables only OpenCode's unrelated built-in model-catalog fetch; the official Telnyx plugin still fetches its live catalog from `GET https://api.telnyx.com/v2/ai/models`. It points to Telnyx's own OpenAI-compatible inference endpoint and retains the plugin's tools/output-token compatibility workaround. The selected model is `telnyx/moonshotai/Kimi-K2.6`, variant `no-thinking`; other providers are disabled.

## Disposable Linux Docker fallback

Docker Desktop with Linux containers and host Node.js 22+ are required:

```sh
docker pull node:22.21.1-bookworm-slim
node .devin/run-opencode.mjs models --docker
node .devin/run-opencode.mjs task --docker
npm test
npm run typecheck
```

The container installs pinned OpenCode **1.19.6** and `@telnyx/opencode` **0.1.6** into an ignored tooling cache, loading the unmodified published server module. It receives the key through an environment variable name, not a command argument. `.env` is **not mounted**. Application sources and project instructions are read-only; only the test directory is writable, and tool permissions restrict edits to `test/observability.test.ts`. Shell, subagents, arbitrary reads, and external tools are denied. No ports are published. Containers are removed on completion; a timed-out run is stopped by the launcher. The image and ignored tooling caches are retained for reuse.

A successful coding run requires a model response, a completed edit, a changed test file and passing verification. A model listing or a zero exit code alone is insufficient.

[Project home](../README.md) · [References](references.md)
