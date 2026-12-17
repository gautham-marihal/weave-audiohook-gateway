# Changelog

## 0.1.0 (unreleased)

First version: the receiving part.

- AudioHook WebSocket endpoint with signature check, optional Genesys organization pinning, media choice and one
  record per session.
- Connections (one per Genesys integration) from AWS Secrets Manager or a local file; `new-connection` and
  `test-client` scripts.
- Health check, graceful stop, Docker image, CI.
- No Weave agent or Agent Builder involvement: the calls are between a customer and a human agent.
- Live transcription with OpenAI `gpt-live-transcribe`, on when `OPENAI_API_KEY` is set: one stream per speaker,
  8 kHz audio converted to 24 kHz, turn detection in the gateway, reconnects, transcript events (never logged) with an
  optional `TRANSCRIPTS_FILE`, and a transcription summary in each session record. `ws` is now a runtime dependency.
- The agent's page (`/agent/`), on when `AGENT_PAGE_KEY` is set: the live transcript over server-sent events, and
  when the call ends the notes (headline, summary, next steps, promises, why they called) written by OpenAI's
  Responses API (`NOTES_MODEL`, default `gpt-6-luna`, `store: false`), each pointing at its transcript line. Calls are
  kept in memory for `CALL_RETENTION_MINUTES`. One shared access key until Genesys sign-in is confirmed.
- `test-client --conversation <id>`, and it prints the conversation id.
- Docker images on the private Docker Hub repository `gtm25/weave-agent-builder`: `audiohook-gateway` (Linux) and
  `audiohook-gateway-windows` (`Dockerfile.windows`, Nano Server), with `docker-compose.hub.yml` for a server that
  only pulls. `new-connection` is built into the images.
