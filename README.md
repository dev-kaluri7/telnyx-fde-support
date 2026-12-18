# Telnyx FDE Support Assistant

A TypeScript backend for a voice support assistant. Three authenticated Model Context Protocol (MCP) tools search troubleshooting articles, create tickets and check ticket status.

**Project status** — The backend runs locally. The recorded checks passed 41 automated tests and seven Docker transaction checks. Telnyx account restrictions blocked cloud deployment, live assistant integration and the required OpenCode coding task.

[One-page review (PDF)](docs/Telnyx-Project-Review.pdf) · [Project walkthrough and results](docs/README.md)

## Try it locally

From the repository root with Node.js 22+ and npm, run

```sh
npm ci
npm run smoke
npm test
npm run typecheck
```

The smoke test starts a temporary local server, exercises all three tools and removes its test data. It needs no Telnyx credentials or Docker.

## Documentation

| Guide | What it covers |
| --- | --- |
| [Project walkthrough](docs/README.md) | A support request, API diagnostics, the duplicate-ticket fix and remaining work |
| [Setup and testing](docs/setup.md) | Local startup, webhook settings, storage and Docker checks |
| [Troubleshooting](docs/operations.md) | Metrics, health probes and tracing failed ticket requests |
| [OpenCode and Inference](docs/inference.md) | Account restrictions, evidence and how to retry after access is enabled |
| [References](docs/references.md) | Implementation files, configuration templates and Telnyx documentation |
