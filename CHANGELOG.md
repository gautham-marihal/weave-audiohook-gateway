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
- Transcription with a streaming speech-to-text service (`STT_STREAM_URL`, `STT_MODEL`), used ahead of OpenAI when
  set: each speaker's 8 kHz audio over a WebSocket, whole sentences back, reconnects. Run with IntelliCall STT, model
  `whisper` (runs on its own servers). The start-up log names the engine. Without an OpenAI key the page has no Notes
  tab or wrap-up button, only the transcript.
- `test-client --wav <file>` plays a recording (8 kHz 16-bit; stereo = customer left, agent right).
- Fixes from a review:
  - A request with a malformed signature (wrong length) made the signature check throw, and the unhandled error
    stopped the process; it is now refused like any bad signature.
  - A refused client that ignored the "disconnect" kept its connection open; the gateway now closes it after 5 s.
  - A connection cut without Genesys's "close" was recorded as `end`; it is now `dropped`.
  - On stop, records of connections closed last were lost; the gateway now waits for them before exiting
    (`docker-compose.hub.yml` gives it 60 s).
  - A turn given up while OpenAI was unreachable could leave its audio queued, to be transcribed into the next line.
  - The page: a call with a second session now continues one timeline (its lines no longer sort before the first
    session's), is paused only while a session is paused, and older notes can no longer replace newer ones; ticked
    steps and feedback reset for new notes; conversation ids match in any case; a malformed id says "Open this page
    from a call"; a notes answer that times out while arriving says so; stopping no longer writes to closed streams.
  - `new-connection` no longer makes API keys starting with `-`.
- The page reads the key after `#key=` as written, so a base64 key with `+` is no longer refused; the docs now make
  keys with `openssl rand -hex 32`. README: turning the page on, and showing it in Genesys.
- Docker images on the private Docker Hub repository `gtm25/weave-agent-builder`: `audiohook-gateway` (Linux) and
  `audiohook-gateway-windows` (`Dockerfile.windows`, Nano Server), with `docker-compose.hub.yml` for a server that
  only pulls. `new-connection` is built into the images.
