# Tiny Deep Researcher UI

A separate Next.js + [assistant-ui](https://github.com/assistant-ui/assistant-ui) frontend for the local `tiny-deep-researcher-agent` backend.

The UI streams from the agent's HTTP API at `http://127.0.0.1:8000` (configurable via `NEXT_PUBLIC_AGENT_API_URL`).

## Run

Start the agent backend first (from the `tiny-deep-researcher-agent` repo):

```bash
.venv/bin/python -m research_agent.server
```

The LLM server (`bash scripts/serve.sh`) must also be running.

Then start the UI in this repo:

```bash
npm install
npm run dev
```

Open http://localhost:3000.

## How it works

- `app/page.tsx` creates a `useLocalRuntime(agentAdapter)` and renders the assistant-ui `Thread` component.
- `app/assistant-adapter.ts` converts the conversation to `{role, text}` messages, POSTs them to `${NEXT_PUBLIC_AGENT_API_URL}/api/chat`, and parses the backend's newline-delimited JSON events:
  - `reasoning` / `text` deltas become assistant-ui reasoning and text parts.
  - `tool_start` / `tool_result` become tool-call parts rendered by assistant-ui's tool fallback UI.
  - `final` replaces the streamed text with the final answer (including references).
  - `error` fails the message so the UI shows a retryable error.

## Configuration

Copy `.env.example` to `.env.local` and adjust if the backend runs elsewhere:

```bash
NEXT_PUBLIC_AGENT_API_URL=http://127.0.0.1:8000
```

Backend CORS origins are configured in the agent repo (`API_CORS_ORIGINS`, default `http://localhost:3000,http://127.0.0.1:3000`).
