# Testing that audio arrives from Genesys

This guide puts the gateway on a public address, connects one Genesys Cloud AudioHook Monitor integration to it, and
checks that a real call's audio reaches it. OpenAI is not needed: with no OpenAI key, the gateway only receives audio
and writes one record per call. Transcription and notes come later ([TESTING.md](TESTING.md)).

## What this test can and cannot show

| It shows                                                         | It does not show                                                 |
| ---------------------------------------------------------------- | ---------------------------------------------------------------- |
| Genesys can reach the gateway and passes the signature check     | What was said: the gateway counts the audio, it does not keep it |
| Audio arrives, in which format, for which speakers, for how long | Transcription, notes or the agent's page (all off for this test) |
| Pauses, dropped audio and how each call ended                    | Behaviour under many calls at once                               |

So far the gateway has only been tested against Genesys's reference client code on a local machine, never against
Genesys Cloud itself. This test is the first real check.

## What you need

- A Linux server reachable from the internet, with Node.js 22 or later (or Docker).
- A domain or subdomain whose DNS points at that server, for example `audiohook.example.com`.
- A front door on that domain: Caddy, nginx or an AWS load balancer, your choice. It must:
  - serve HTTPS with a **certificate from a public authority** (for example Let's Encrypt or AWS Certificate
    Manager). Genesys refuses self-signed certificates and bare IP addresses;
  - pass **WebSocket upgrades** on `/api/v1/audiohook/ws` through to the gateway, with **all request headers
    unchanged**. The signature covers `x-api-key`, `signature`, `signature-input` and the `audiohook-*` headers, and
    the host name;
  - allow an **idle timeout** of at least 2 minutes, so quiet stretches in a call are not cut;
  - forward `/health/check` too, for the check in step 4.
- Admin access to the Genesys Cloud organization, to add the integration and turn monitoring on for a test queue or
  flow.
- The server's clock synced (NTP). Signatures older than about 7 seconds are refused.

## Steps

Steps 1 to 3 come in two ways: **with Docker** (the image from Docker Hub; nothing to build) or **with Node.js** (from
the code). Use one.

1. **Get the gateway** on the server.

   With Docker: copy `docker-compose.hub.yml` from the repository into an empty folder, then sign in with the
   read-only Docker Hub token you already use for Weave Studio, and pull:

   ```bash
   docker login --username gtm25
   docker compose -f docker-compose.hub.yml pull
   ```

   With Node.js 22 or later: clone the repository, then

   ```bash
   npm ci
   npm run build
   ```

2. **Make a connection.** This prints the Genesys settings once, including an API key and client secret, and saves
   the connection to `connections.json`, readable only by you. Keep the printed output for step 6, and treat it as a
   password.

   With Docker, in the same folder:

   ```bash
   docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/data" gtm25/weave-agent-builder:audiohook-gateway \
     node dist/scripts/new-connection.js --name "Genesys audio test" \
     --gateway-url wss://<your domain>/api/v1/audiohook/ws --add-to /data/connections.json
   echo "GATEWAY_USER=$(id -u):$(id -g)" >> .env
   ```

   The second line makes the gateway run as you, so it can read `connections.json`.

   With Node.js:

   ```bash
   npm run new-connection -- --name "Genesys audio test" --gateway-url wss://<your domain>/api/v1/audiohook/ws --add-to ./connections.json
   ```

3. **Start the gateway** behind your front door, with no OpenAI key.

   With Docker:

   ```bash
   docker compose -f docker-compose.hub.yml up -d
   docker compose -f docker-compose.hub.yml logs -f gateway
   ```

   It listens on `127.0.0.1:8080` on the server, for a front door on the same server. For a load balancer on another
   machine, change the `ports` line in the compose file to `'8080:8080'`. Records go to the log above.

   With Node.js, create `.env` with only these lines:

   ```ini
   HOST=127.0.0.1
   PORT=8080
   CONNECTIONS_FILE=./connections.json
   RECORDS_FILE=./out/records.jsonl
   ```

   ```bash
   mkdir -p out
   node --env-file=.env dist/src/index.js
   ```

   Use `HOST=0.0.0.0` instead if the front door runs on another machine. Keep it running (tmux, systemd or similar).

   Either way, the log must include `"msg":"connections loaded"` with `"connections":1` and `transcription off:
neither STT_STREAM_URL nor OPENAI_API_KEY is set`.

4. **Check the front door from outside**, for example from your laptop:

   ```bash
   curl https://<your domain>/health/check
   ```

   It must answer `{"status":"ok",…}` with no certificate warning.

5. **Stream a test call over the public address**, from your laptop, with the repository checked out there too. This
   proves TLS, the WebSocket path and the headers before Genesys is involved:

   ```bash
   npm run test-client -- --uri wss://<your domain>/api/v1/audiohook/ws --api-key <key from step 2> --client-secret <secret from step 2> --seconds 5
   ```

   It should end with `opened and ended`. On Windows Git Bash, put `MSYS_NO_PATHCONV=1` in front of the command, or a
   secret starting with `/` is changed on the way.

6. **Add the integration in Genesys Cloud**: Admin > Integrations > add **AudioHook Monitor**, then enter what step 2
   printed:

   | Genesys field               | Value                                     |
   | --------------------------- | ----------------------------------------- |
   | Properties > Connection URI | `wss://<your domain>/api/v1/audiohook/ws` |
   | Properties > Channel        | Both                                      |
   | Properties > Reconnections  | Off                                       |
   | Advanced                    | Leave empty                               |
   | Credentials > API Key       | The API key from step 2                   |
   | Credentials > Client Secret | The client secret from step 2             |

   Activate it. Genesys may connect once to check the address; that shows up as a short record with no audio.

7. **Turn audio monitoring on** for one test queue or Architect flow, as Genesys's AudioHook Monitor documentation
   describes. We have not done this step ourselves.

8. **Make a test call** of about a minute into that queue or flow, with a human agent answering. Talk on both sides,
   and note the time and the Genesys conversation id.

## What a good result looks like

One `"msg":"session record"` line in the log per call (with Node.js, also in `out/records.jsonl`). For the test call:

```json
{
  "closeReason": "end",
  "refusedBecause": null,
  "connectionName": "Genesys audio test",
  "conversationId": "<the Genesys conversation id>",
  "media": { "format": "PCMU", "rate": 8000, "channels": ["external", "internal"] },
  "audioSeconds": 61.2,
  "skippedSeconds": 0,
  "pauses": 0,
  "genesysErrors": []
}
```

- `audioSeconds` should be close to the time the call was monitored. Time Genesys paused the stream is not counted.
- `channels` lists `external` (the customer) and `internal` (the agent). Only one of them means Genesys sent only that
  side; check the integration's Channel setting.
- `skippedSeconds` above 0 means Genesys dropped some audio; `pauses` counts pauses Genesys made (for example for card
  details).
- No `"level":40` (warning) or `"level":50` (error) lines around the call.

## If something goes wrong

| What you see                                              | What it means                                                                                                    | What to do                                                                                                                                  |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Nothing in the log during the call                        | Genesys did not connect                                                                                          | Check the integration is active, monitoring is on for that queue or flow, and step 4 works from outside                                     |
| `connection refused`, `FAILED`, `Signatures do not match` | The API key or client secret in Genesys differs from step 2, or the front door changed a header or the host name | Re-enter both from step 2; pass all headers and the host name through unchanged; restart the gateway after any change to `connections.json` |
| `connection refused`, `EXPIRED`                           | The server clock is off                                                                                          | Turn on NTP time sync                                                                                                                       |
| `connection refused`, `PRECONDITION`                      | Required headers did not arrive                                                                                  | The front door is dropping headers; pass them all through                                                                                   |
| `refusedBecause` mentions the organization                | The connection is pinned to another Genesys org                                                                  | Make a new connection without `--genesys-org`, or with the right id                                                                         |
| `closeReason` is `dropped`                                | The connection was cut without a proper close                                                                    | Usually the front door's idle timeout; raise it                                                                                             |
| `closeReason` is `error`, or `genesysErrors` is not empty | Genesys reported a problem                                                                                       | Send us the record                                                                                                                          |
| `curl` in step 4 shows a certificate error                | The certificate is not from a public authority                                                                   | Use Let's Encrypt or AWS Certificate Manager for that exact domain                                                                          |

## What to send back

- The `session record` lines of the test call and of any refused attempts, and any warning or error lines. They hold
  ids, counts and reasons; no audio, no words and no keys.
- Which front door you used, and whether you ran it with Docker or Node.js.
- Do not send `connections.json` or the output of step 2.

## After this test

- Leave the integration off when you are not testing: it streams every monitored call to the gateway.
- Next is transcription with an OpenAI key ([TESTING.md](TESTING.md)), then the agent's page inside Genesys.
