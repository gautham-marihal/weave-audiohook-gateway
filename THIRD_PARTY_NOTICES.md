# Third-party notices

## Genesys AudioHook reference implementation

- Source: <https://github.com/purecloudlabs/audiohook-reference-implementation>, commit `2871b01cb07812de8d1b32f46d8142e282ad6928`
- Licence: MIT, Copyright (c) 2026 Genesys Cloud Services, Inc. Full text: [`src/audiohook/LICENSE`](src/audiohook/LICENSE)

Copied files:

| Here                               | From                                |
| ---------------------------------- | ----------------------------------- |
| `src/audiohook/`                   | `app/audiohook/src/`                |
| `test/audiohook/httpsignature/`    | `app/audiohook/test/httpsignature/` |
| `test/support/clientwebsocket.ts`  | `client/src/clientwebsocket.ts`     |
| `test/support/mediasource-tone.ts` | `client/src/mediasource-tone.ts`    |

Changes made by Weave:

1. All copied files: line endings converted to LF.
2. `src/audiohook/client/clientsessionimpl.ts`: `import { v4 as uuid } from 'uuid'` replaced with `import { randomUUID as uuid } from 'crypto'` (current `uuid` releases are ESM-only).
3. `src/audiohook/protocol/validators.ts`: in `isSequenceNumber` and `isErrorCode`, a `typeof value === 'number'` check replaces non-null assertions so current TypeScript narrows the type. The result is the same.
4. `test/audiohook/httpsignature/*.test.ts`: run with vitest instead of jest (imports from `vitest`, import paths updated, the custom matcher's type declared for vitest).
5. `src/audiohook/audio/wav.ts` removed, with its line in `src/audiohook/audio/index.ts`: it read and wrote WAV files for the sample's recordings, and this gateway keeps no audio.
6. `test/support/*.ts`: import paths updated; `clientwebsocket.ts` no longer logs request headers (they contain the API key and signature) and drops its now-unused `logger` parameter.

## Structured Field Tests

- Source: <https://github.com/httpwg/structured-field-tests>, commit `faed1f92942abd4fb5d61b1f9f0dc359f499f1d7` (2022-03-11)
- Licence: BSD-style, Copyright (c) 2018- IETF Trust. Full text: [`test/audiohook/testdata/structured-field-tests/LICENSE.md`](test/audiohook/testdata/structured-field-tests/LICENSE.md)
- Used by `test/audiohook/httpsignature/structured-fields.test.ts`. Pinned to the last version before the Date and Display String types (RFC 9651) and newer decimal rounding cases were added; Genesys's parser implements RFC 8941, and AudioHook signatures use none of those types.
