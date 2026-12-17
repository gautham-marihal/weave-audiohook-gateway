# Testing live transcription and the agent's page with a real OpenAI key

Live transcription, the notes and the agent's page are built and pass all automated tests, but those tests use local
stand-ins for OpenAI. None of it has run against OpenAI itself. This guide runs it on your machine with a real key and
tells you what to look for. It takes about 20 minutes.

## What this test can and cannot show

| It shows                                                                 | It does not show                                                                   |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| The key works and the account can use `gpt-live-transcribe`              | Transcription quality: the test client sends a 1 kHz beep, not speech              |
| OpenAI accepts the session settings the gateway sends                    | A real Genesys call (that needs a public `wss://` address with a real certificate) |
| Audio flows, turns are committed, results come back, the call ends clean | Notes from a real conversation: a beep may give no words, and then no notes        |
| The agent's page following the call live in your browser                 | The page inside Genesys (Interaction Widget, Genesys sign-in: not set up yet)      |
| The record's transcription summary, and that no words or key are logged  | Genesys's own protocol test suite, or the Docker image (neither has been run yet)  |

Because the input is a beep, OpenAI may return empty text or a few invented words. Either is fine for this test. What
matters is that turns go in and come back with no errors.

## Before you start

- Node.js 22 or later.
- An OpenAI API key whose project can use `gpt-live-transcribe` (transcription) and `gpt-6-luna` (notes). Keep it in
  `.env` only: git ignores `.env`, and the gateway never logs the key.
- A browser (Chrome, Edge or Firefox) for the agent's page.
- Commands below are for a bash shell. **On Windows Git Bash**, put `MSYS_NO_PATHCONV=1` in front of the
  `test-client` command. Otherwise Git Bash rewrites a client secret that starts with `/` and the call is refused with
  "Signatures do not match".

## Steps

1. Install and run the checks. Everything should pass.

   ```bash
   npm ci
   npm run check
   ```

2. Make a local connection. This prints an API key and client secret once (Genesys's values, not OpenAI's). Keep
   that output for step 6. The connection is saved to `connections.json`, which git ignores.

   ```bash
   npm run new-connection -- --name "Local test" --add-to ./connections.json
   ```

3. Create `.env` from the example and fill in these lines (leave the rest as they are):

   ```bash
   cp .env.example .env
   ```

   ```ini
   CONNECTIONS_FILE=./connections.json
   OPENAI_API_KEY=<your OpenAI key>
   TRANSCRIPTION_LANGUAGES=en
   RECORDS_FILE=./out/records.jsonl
   TRANSCRIPTS_FILE=./out/transcripts.jsonl
   AGENT_PAGE_KEY=<a new key: run openssl rand -hex 32>
   ```

   On Windows without `openssl`, `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
   makes one too.

4. Build and start the gateway. Leave it running.

   ```bash
   npm run build
   node --env-file=.env dist/src/index.js
   ```

   The log must include `"msg":"transcription on"` with `"model":"gpt-live-transcribe"` and `"languages":["en"]`, and
   `"msg":"agent page on at /agent/"`. If it says `transcription off: neither STT_STREAM_URL nor OPENAI_API_KEY is set`, the key did not
   load. If it says `"engine":"stream"`, `STT_STREAM_URL` is set and is used instead of OpenAI: remove it for this test.

5. Make a conversation id for the test call, and open the agent's page for it **before** the call starts:

   ```bash
   node -e "console.log(crypto.randomUUID())"
   ```

   ```text
   http://localhost:8080/agent/?conversation=<that id>#key=<AGENT_PAGE_KEY from .env>
   ```

   The page says **Waiting for this call**.

6. In a second terminal, stream a 20-second test call with that conversation id. 20 seconds makes two turns per
   speaker, because a turn is cut at 15 seconds.

   ```bash
   npm run test-client -- --uri ws://localhost:8080/api/v1/audiohook/ws --api-key <key from step 2> --client-secret <secret from step 2> --seconds 20 --conversation <that id>
   ```

   Its first line shows the conversation id. It should end with `opened and ended`. The gateway then waits up to 10
   seconds for the last results before it writes the record.

7. Watch the page during the call, then stop the gateway with Ctrl+C when the record is written.

## What a good result looks like

**The record.** The last line of `out/records.jsonl` has `"closeReason":"end"` and a `transcription` part like this:

```json
{ "status": "ok", "speakers": ["customer", "agent"], "languages": ["en"], "turns": 4, "lines": 0, "lostTurns": 0, "problems": [] }
```

- `turns` should be 4: two per speaker.
- `lines` counts turns that came back with words. It can be anything from 0 to 4 with a beep.
- `lostTurns` must be 0, and `problems` must be empty.

**The transcripts file.** `out/transcripts.jsonl` gets one JSON line per final line that has words, and always ends
with `"kind":"ended"`. With a beep it may hold only that `ended` line. If it has lines, each shows `speaker`, `at`
(seconds into the call: 0 or 15 here) and `text`. Per speaker, the line at 0 should come before the line at 15.

**The page.** During the call: a red **LIVE** badge with a running clock, the Customer and You chips, and any lines that
come back (forming lines have a blinking caret). When the call ends the badge turns to **ENDED** and the page switches
to Notes:

- If no line had words (likely with a beep): **No notes for this call**. This is correct, but it means the notes were
  not tested.
- If some lines had words: **Writing the notes from this call**, then the notes. With a beep they may say little;
  what matters is that they arrive. Time chips jump to their line in the transcript.
- **The summary and next steps didn't come through** with a reason means the notes request failed: see the table
  below.

**The log.** No `"level":40` (warning) or `"level":50` (error) lines from transcription or notes. Neither the OpenAI
key nor the page key appears anywhere in it.

## If something goes wrong

All of these are in the gateway's log. None of them affects the call itself.

| Log message                                                           | What it means                                                        | What to do                                                                                                                 |
| --------------------------------------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `transcription off: neither STT_STREAM_URL nor OPENAI_API_KEY is set` | The key was not read                                                 | Start with `node --env-file=.env …` and check the `OPENAI_API_KEY=` line                                                   |
| `speech-to-text refused the stream` (with `reason`)                   | The streaming service (`STT_STREAM_URL`) turned the call down        | Check `STT_MODEL`; the service lists its models at `/stt/api/v1/transcriptions/models`                                     |
| `speech-to-text connection lost; reconnecting` / `giving up`          | The streaming service could not be reached or dropped the connection | Check the gateway can reach the service's host                                                                             |
| `OpenAI refused the API key` (status 401 or 403)                      | Wrong, revoked or restricted key                                     | Check the key and its project's permissions                                                                                |
| `OpenAI refused the transcription session` (with `code`, `param`)     | OpenAI rejected the settings the gateway sent                        | Send us the whole line. Usually the model is not enabled for the project, or the session format differs from OpenAI's docs |
| `OpenAI refused the connection` (with `status`)                       | OpenAI refused the WebSocket upgrade for another reason              | Send us the status                                                                                                         |
| `transcription connection lost; reconnecting`                         | The connection to OpenAI dropped; it retries after 0.5, 1, 2, 4, 8 s | Fine once. Repeated: check network, proxy or firewall rules for `wss://api.openai.com`                                     |
| `OpenAI could not be reached; transcription stopped for this call`    | All retries failed                                                   | Same as above                                                                                                              |
| `OpenAI reported an error` (with `code`)                              | OpenAI rejected one message, usually one turn                        | Send us the line; that turn is counted in `lostTurns`                                                                      |
| `a turn could not be transcribed`                                     | OpenAI said it failed on one turn                                    | Send us the line                                                                                                           |
| `connection refused` with `Signatures do not match`                   | The Genesys test client's secret was changed on the way              | On Git Bash, add `MSYS_NO_PATHCONV=1` (see above); otherwise re-copy the secret                                            |
| `notes could not be written` (with `problem`, `detail`)               | OpenAI did not return notes; `detail` has the HTTP status and code   | Send us the line. Often `gpt-6-luna` is not enabled for the project; `NOTES_MODEL` picks another model                     |
| `agent page off: AGENT_PAGE_KEY is not set`                           | The page key was not read                                            | Check the `AGENT_PAGE_KEY=` line in `.env`                                                                                 |

On the page itself: **You can't see this call's notes** means the key after `#key=` does not match `AGENT_PAGE_KEY`;
**Open this page from a call** means the `conversation=` value is missing or not a UUID; **Reconnecting** means the
page lost the gateway (it retries on its own).

In the record, `lostTurns` above 0 with no error in the log means results did not come back within 10 seconds of the
call ending.

## Details only a real run can confirm

1. **Commits are answered in order.** The gateway matches each turn to OpenAI's reply by the order of the commits.
   OpenAI's guide says results can arrive out of order (the gateway handles that), but not whether the commit
   acknowledgements can. If they can, lines would get the wrong time. Check: per speaker, the lines in the transcripts
   file are in time order.
2. **A session with no language set.** Your test sets `TRANSCRIPTION_LANGUAGES=en`. Without it, the gateway uses the
   language Genesys sends with the call, and sends none only if Genesys sends none. That last case is untested; it
   should not come up with Genesys.
3. **The notes request.** That `gpt-6-luna` accepts the request as sent (strict JSON schema, `reasoning.effort: low`,
   `store: false`). Only tested if some lines come back with words.

## What to send back

- The `transcription` part of the record, and `closeReason`.
- Which state the page's Notes tab ended in, and a screenshot of the page if anything looked wrong.
- Any warning or error lines from the gateway's log. The log holds no key and no transcript words, so it is safe to
  share.
- Do not send `.env` or `connections.json`, and do not send a transcripts file from a real customer call.

When you are done, delete `connections.json` and `out/`, and remove the key from `.env` if this machine is shared.

## After this test

- **Real speech** needs either a real Genesys call (after the front door is set up: domain, certificate, and
  Caddy or an AWS load balancer; see the build guide) or a test client option to stream a recorded audio file, which
  is not built yet.
- **Before a real customer:** run Genesys's protocol test suite against the deployed gateway (build guide,
  section 7.1) and build the Docker image once.
