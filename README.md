# Weave AudioHook gateway

Receives live call audio from **Genesys Cloud AudioHook Monitor**, for calls between a customer and a human agent.
Genesys opens one WebSocket per call; the gateway checks the call is signed with a known key, transcribes the call
live with OpenAI, and writes one record per call. No Weave agent, Agent Builder or mxbot is involved.

**Status:** receiving, live transcription, the notes and the agent's page are built. They are tested against local
stand-ins for OpenAI; they have not yet been run against OpenAI itself or shown inside Genesys. Not built yet:

1. Showing the page in a tab beside the call in Genesys (Interaction Widget). The page is ready for it; the Genesys
   set-up, and how the page learns who the agent is (Genesys sign-in), are still to be confirmed. Until then the page
   uses one shared access key (see [The agent's page](#the-agents-page)).

Documents:

- Design: [Weave as a Genesys AudioHook server](https://claude.ai/artifact/VUdVrQnDV98u1Szm3WpDBJ)
- How to build, deploy and connect: [Build the AudioHook gateway and connect Genesys Cloud to Weave](https://claude.ai/artifact/FhTt5scax37MNh9aNnJGuF)
- Testing that audio arrives from Genesys Cloud: [AUDIO-TEST.md](AUDIO-TEST.md)
- Testing transcription with a real OpenAI key: [TESTING.md](TESTING.md)

## How a call is handled

1. Genesys sends a signed request to `GET /api/v1/audiohook/ws` and upgrades to a WebSocket.
2. The signature is checked (HTTP Message Signatures, HMAC-SHA256, the connection's client secret). It must cover
   `@request-target`, `@authority`, `audiohook-organization-id`, `audiohook-session-id`, `audiohook-correlation-id`
   and `x-api-key`; carry a nonce of at least 22 characters; and be created at most 10 seconds ago and at most 3 seconds
   ahead. When the connection is pinned to a Genesys organization, the request must come from it. A failed check ends
   the session with a protocol `disconnect` (reason `unauthorized`) after at least 500 ms.
3. On `open`: the organization in the message must match the signed header. The integration's Advanced settings
   (`customConfig`) are not needed and not checked.
4. Media: PCMU at 8000 Hz with the connection's channels is chosen first (`both` = customer and agent, stereo).
5. Audio is counted, not kept. Pings, pauses, language updates and the close are handled by Genesys's protocol code.
6. With transcription on, each speaker's audio is transcribed live (see [Transcription](#transcription)).
7. With the agent's page on, the transcript appears on it as it forms, and the notes when the call ends (see
   [The agent's page](#the-agents-page)).
8. When the session ends, however it ends, one record is written to the log (and optionally a file).

## Run it locally

Requires Node.js 22 or later.

```bash
npm ci
npm run new-connection -- --name "Local test" --add-to ./connections.json
```

That prints a new API key and client secret once, and adds the connection (with the key's hash only) to
`./connections.json`, which git ignores. Then:

```bash
export CONNECTIONS_FILE=./connections.json
npm run build && npm start
```

Stream a test call, acting as Genesys:

```bash
npm run test-client -- --uri ws://localhost:8080/api/v1/audiohook/ws --api-key <key> --client-secret <secret> --seconds 5
```

## Settings

All settings are environment variables; see [`.env.example`](.env.example). The gateway refuses to start with any
missing or invalid value and lists every problem.

| Variable                      | Meaning                                                         | Default                                |
| ----------------------------- | --------------------------------------------------------------- | -------------------------------------- |
| `HOST`, `PORT`                | Where to listen                                                 | `127.0.0.1`, `8080` (image: `0.0.0.0`) |
| `LOG_LEVEL`                   | `fatal` … `trace`                                               | `info`                                 |
| `CONNECTIONS_SECRET_ID`       | AWS Secrets Manager secret holding the connections (production) | none                                   |
| `CONNECTIONS_FILE`            | Local JSON file holding the connections (development only)      | none                                   |
| `CONNECTIONS_REFRESH_SECONDS` | How often the secret is read again                              | `60`                                   |
| `RECORDS_FILE`                | Also append session records here, one JSON object per line      | none                                   |
| `SHUTDOWN_GRACE_SECONDS`      | How long a stopping instance waits for open calls               | `25`                                   |
| `OPENAI_API_KEY`              | Turns transcription on. Not set: calls are not transcribed      | none                                   |
| `TRANSCRIPTION_LANGUAGES`     | Language codes for every call, comma separated (`en,es`)        | the call's language from Genesys       |
| `TRANSCRIPTION_MODEL`         | OpenAI transcription model                                      | `gpt-live-transcribe`                  |
| `OPENAI_REALTIME_URL`         | OpenAI's realtime transcription address (`ws://` only locally)  | OpenAI's documented address            |
| `TRANSCRIPTS_FILE`            | Also append final transcript lines here, one per line           | none                                   |
| `NOTES_MODEL`                 | OpenAI model that writes the notes (same key)                   | `gpt-6-luna`                           |
| `OPENAI_API_URL`              | OpenAI's API address (`http://` only locally)                   | `https://api.openai.com/v1`            |
| `AGENT_PAGE_KEY`              | Turns the agent's page on; the page's access key (32+ chars)    | none (page off)                        |
| `AGENT_PAGE_FRAME_ANCESTORS`  | `https://` origins that may show the page in a frame            | none (no framing)                      |
| `CALL_RETENTION_MINUTES`      | How long an ended call stays on the page (1 to 1440)            | `60`                                   |

## Connections

One connection = one AudioHook Monitor integration in Genesys, for example one customer's Genesys organization. The
connections are one JSON document, read from the secret or file:

```json
{
  "connections": [
    {
      "id": "conn-…",
      "name": "<readable name, unique>",
      "apiKeySha256": "<64 hex characters>",
      "clientSecret": "<base64, at least 32 bytes>",
      "genesysOrganizationId": null,
      "speakers": "both",
      "createdAt": "<ISO time>"
    }
  ]
}
```

- `npm run new-connection -- --name "<name>"` makes an entry and prints the Genesys values once. Add
  `--genesys-org <uuid>` when the customer's organization id is known; sessions from any other organization are then
  refused. `--speakers customer` or `--speakers agent` accepts only that side of the call.
- The whole document is checked; one bad entry stops the gateway from starting (or, on refresh, keeps the last good
  list), so a typo never silently drops a customer.
- To replace a key, make a new entry, remove the old one, and give the customer the new pair. The old key stops working
  on the secret's next refresh (with a file, on the next restart).

## Deploy

The images are in the private Docker Hub repository **`gtm25/weave-agent-builder`**, beside Weave Studio's:

| Tag                         | For                                                                  |
| --------------------------- | -------------------------------------------------------------------- |
| `audiohook-gateway`         | Linux hosts (built from `Dockerfile`)                                |
| `audiohook-gateway-windows` | Windows hosts in Windows-containers mode (from `Dockerfile.windows`) |

A server needs only [`docker-compose.hub.yml`](docker-compose.hub.yml) and the read-only access token; its header
lists the steps (sign in, pull, make a connection, start). No secrets are in the images: connections, keys and settings
are given at run time. The images also hold `new-connection`, run as
`node dist/scripts/new-connection.js` inside the container.

To publish a new version, from this folder (needs a push login to the repository):

```bash
docker build -t gtm25/weave-agent-builder:audiohook-gateway .
docker push gtm25/weave-agent-builder:audiohook-gateway
docker buildx build --builder <a docker-container builder> --platform windows/amd64 --build-arg WINDOWS_VERSION=ltsc2022 \
  -f Dockerfile.windows -t gtm25/weave-agent-builder:audiohook-gateway-windows --push .
```

To build and run it yourself instead (no secrets in the image; pass them as environment at run time):

```bash
docker build -t weave-audiohook-gateway .
docker run -p 8080:8080 -e CONNECTIONS_SECRET_ID=<secret> -e AWS_REGION=<region> weave-audiohook-gateway
```

In front of it, a load balancer or reverse proxy that:

- terminates TLS with a **public-CA certificate for your own domain** (Genesys refuses self-signed certificates and a
  bare IP address);
- passes WebSocket upgrades through, with an idle timeout longer than any quiet stretch in a call;
- health-checks `GET /health/check` (200 while accepting, 503 while stopping);
- for several instances, lets open calls finish on deploy (an AWS ALB's deregistration delay allows up to 3600
  seconds) before the instance gets SIGTERM.

The instance's role needs `secretsmanager:GetSecretValue` on the connections secret. Genesys does not reconnect a
dropped call, so a call open on an instance that stops ends there.

## Transcription

On when `OPENAI_API_KEY` is set. It follows OpenAI's
[realtime transcription guide](https://developers.openai.com/api/docs/guides/realtime-transcription) (read
2026-12-15).

- **One stream per speaker.** The connection's `speakers` setting decides who is transcribed: external is the customer,
  internal the agent. Each gets its own OpenAI session, because a session takes mono audio only.
- **Audio.** Genesys sends 8 kHz; it is converted to 16-bit PCM at 24 kHz, the format OpenAI documents for
  transcription.
- **Turns.** `gpt-live-transcribe` has no turn detection of its own, so the gateway finds where each speaker starts
  and stops (`src/transcribe/turns.ts`). Only audio inside a turn is sent, with 300 ms from just before it; a turn ends
  after 700 ms of quiet, or at 15 seconds, and is then committed.
- **Times.** Every line carries its call time in seconds: audio received plus audio Genesys skipped. After a pause or
  a gap the clock follows Genesys's own position.
- **Languages.** `TRANSCRIPTION_LANGUAGES` if set; otherwise the call's language from Genesys (`en-US` becomes `en`);
  otherwise none, and OpenAI decides.
- **Failures never affect the call.** If OpenAI drops, the stream reconnects after 0.5, 1, 2, 4 and 8 seconds; the
  turns in flight are reported as lost. A refused key or refused settings stop transcription for that call. After the
  call ends, the gateway waits up to 10 seconds for the last words.
- **Privacy.** Transcript text goes to the transcript sink only (and `TRANSCRIPTS_FILE`, if set): never to the log or
  the session record. The API key is never logged.

Transcript events, in order, each with `sessionId` and `conversationId`:

| `kind`    | Fields                                                          | Meaning                                                            |
| --------- | --------------------------------------------------------------- | ------------------------------------------------------------------ |
| `line`    | `lineId`, `speaker` (`customer`/`agent`), `at`, `text`, `final` | Words of a turn. Partial lines grow; the final line replaces them. |
| `lost`    | `lineId`, `speaker`, `at`, `reason`                             | A turn whose words could not be had                                |
| `paused`  | `at`                                                            | Genesys paused the stream (for example for card details)           |
| `resumed` | `at`, `skippedSeconds`                                          | Genesys resumed it                                                 |
| `gap`     | `at`, `seconds`                                                 | Genesys dropped some audio                                         |
| `ended`   | `at`                                                            | The call ended and the last words are in                           |

Not yet confirmed against OpenAI itself: that a session works with no `languages`, and that commits are acknowledged
in the order they were sent (the guide says only that completions may arrive out of order).

## The agent's page

On when `AGENT_PAGE_KEY` is set. The page the human agent sees beside the call: the transcript as it forms, then the
notes when the call ends. It follows the approved design (design doc §7.4).

    https://<gateway>/agent/?conversation=<Genesys conversation id>#key=<AGENT_PAGE_KEY>

- **Live.** The page opens `GET /api/v1/calls/<conversation id>/events` (server-sent events): first the call as it is
  now, then every change. It reconnects on its own and says so while it does. It can be opened before the call starts.
- **Transcript.** Lines with their call time and speaker, the words still forming, a banner while Genesys has the
  stream paused, and a line where words were skipped or lost.
- **Notes.** When the last session of the call ends, one request to OpenAI's Responses API writes a headline, a short
  summary, next steps (with who does them), what the agent promised and why the customer called, as strict JSON
  (`store: false`, so OpenAI does not keep the request). Each item points at the transcript line it came from; the page
  shows its time and jumps to it. A promise is shown in quotes only when those words really are in what the agent
  said. If the notes fail, the page says why and offers Try again; the transcript is still there. "Copy for wrap-up"
  copies the notes as plain text.
- **API.** `GET /api/v1/calls/<id>` (the call now), `GET …/events` (live), `POST …/notes` (write again after a
  failure), `POST …/feedback` with `{ "right": true | false }` (logged as a count, never content). All need
  `Authorization: Bearer <AGENT_PAGE_KEY>`.
- **Security.** The key sits after `#` in the address, which browsers never send to a server, so it stays out of logs.
  The page sets a strict Content Security Policy (its own scripts only; nothing on the call can become markup) and may
  be framed only by `AGENT_PAGE_FRAME_ANCESTORS`.

Limits, for now:

- **One shared key.** Anyone with the key can read any call the gateway still holds. It stands in until the page signs
  the agent in with Genesys and shows each agent only their own calls.
- **One instance.** Calls are kept in the memory of the instance that received the audio, for
  `CALL_RETENTION_MINUTES` after they end. With more than one instance, the page must reach the same one (sticky
  routing) until the store is shared.
- **Six pages per browser over plain HTTP.** Each open page keeps one live connection, and browsers allow six per
  server over HTTP/1.1. Serve the page over HTTPS with HTTP/2 (an AWS load balancer does) so an agent with several
  calls open is not held up.
- **Stopping.** When the gateway stops, open pages are disconnected and reconnect by themselves.

## Session records

Each call produces one record (`"msg":"session record"` in the log): session, correlation, organization, conversation
and participant ids; the connection's id and name; chosen media; languages; start, open and end times; seconds of
audio received and skipped; pauses; how it closed (`end`, `error`, `disconnect`, `reconnect`, `dropped` or `refused`)
and why it was refused; any errors Genesys reported; and a transcription summary (`off`, `ok`, `partial` or `failed`,
the speakers and languages, turns, lines, lost turns and problems). The caller's number and name are not recorded, no
audio is kept, and no transcript words are in the record.

## Checks

```bash
npm run check   # typecheck, lint, format, all tests, build
```

The tests include Genesys's own signature and structured-field tests, unit tests for every module, transcription
against a local stand-in for OpenAI (`test/support/fake-openai.ts`), and end-to-end sessions driven by Genesys's
reference client. Before giving a customer their values, also run Genesys's protocol test
suite against the deployed gateway (build guide, section 7.1).

## Layout

| Path                            | What                                                                                   |
| ------------------------------- | -------------------------------------------------------------------------------------- |
| `src/index.ts`                  | Start-up and graceful stop                                                             |
| `src/server.ts`                 | HTTP server, WebSocket route, health check                                             |
| `src/verify.ts`                 | Signature check and time window                                                        |
| `src/session.ts`                | Per-call wiring: organization check, media, transcription, record                      |
| `src/transcribe/`               | Live transcription: audio conversion, turn detection, OpenAI streams, one call         |
| `src/calls.ts`, `src/notes.ts`  | What the page shows per call; the notes from OpenAI                                    |
| `src/agentpage.ts`, `web/`      | The agent's page and its API                                                           |
| `src/connections.ts`            | Connection list (file or AWS Secrets Manager)                                          |
| `src/media.ts`, `src/record.ts` | Media choice, session record                                                           |
| `src/config.ts`                 | Settings                                                                               |
| `src/audiohook/`                | Genesys's protocol library (MIT, see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)) |
| `scripts/`                      | `new-connection` (also built into the image), `test-client`                            |
| `test/`                         | Tests; `test/audiohook/` and all of `test/support/` but `fake-openai.ts` are Genesys's |
