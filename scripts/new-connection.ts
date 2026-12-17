// Makes a new connection: a fresh API key and client secret for one AudioHook Monitor integration in Genesys.
//
//   npm run new-connection -- --name "<readable name>" [--speakers both|customer|agent] [--genesys-org <uuid>]
//                             [--gateway-url wss://<your domain>/api/v1/audiohook/ws] [--add-to <connections file>]
//
// Prints, once:
//   1. the values for the customer's Genesys admin (send the key and secret through a secure channel only), and
//   2. the connection entry to add to the gateway's connections (AWS Secrets Manager secret or local file).
// The API key itself is never stored: the entry holds only its SHA-256 hash.

import { randomBytes, randomUUID } from 'crypto';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { parseArgs } from 'util';
import { hashApiKey, isConnectionName, parseConnections, SPEAKERS } from '../src/connections';

const { values } = parseArgs({
    options: {
        name: { type: 'string' },
        speakers: { type: 'string', default: 'both' },
        'genesys-org': { type: 'string' },
        'gateway-url': { type: 'string' },
        'add-to': { type: 'string' },
    },
    strict: true,
});

const fail = (message: string): never => {
    console.error(message);
    process.exit(1);
};

const name = values.name?.trim() ?? fail('--name is required, for example --name "Acme bank, Genesys production"');
if (!isConnectionName(name)) fail('--name must be 1 to 128 characters, without line breaks');
const speakers = values.speakers ?? 'both';
if (!(SPEAKERS as readonly string[]).includes(speakers)) fail(`--speakers must be one of ${SPEAKERS.join(', ')}`);

// Never starting with "-", which command-line tools (test-client included) would read as an option
let apiKey: string;
do apiKey = randomBytes(32).toString('base64url');
while (apiKey.startsWith('-'));
const clientSecret = randomBytes(32).toString('base64');
const entry = {
    id: `conn-${randomUUID()}`,
    name,
    apiKeySha256: hashApiKey(apiKey),
    clientSecret,
    genesysOrganizationId: values['genesys-org']?.toLowerCase() ?? null,
    speakers,
    createdAt: new Date().toISOString(),
};

// Checks the entry exactly as the gateway will
parseConnections({ connections: [entry] });

const file = values['add-to'];
if (file) {
    const doc = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as { connections: unknown[] }) : { connections: [] };
    const next = { connections: [...doc.connections, entry] };
    parseConnections(next);
    writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
}

const channel = speakers === 'both' ? 'Both' : speakers === 'customer' ? 'External' : 'Internal';
console.log(`
Genesys AudioHook Monitor settings for "${name}"
Send the API key and client secret through a secure channel only (never chat or email). They are not shown again.

  Properties > Connection URI : ${values['gateway-url'] ?? 'wss://<your gateway domain>/api/v1/audiohook/ws'}
  Properties > Channel        : ${channel}
  Properties > Reconnections  : Off
  Advanced                    : not needed (leave empty)
  Credentials > API Key       : ${apiKey}
  Credentials > Client Secret : ${clientSecret}
`);
if (file) {
    console.log(`Added connection ${entry.id} to ${file}.`);
} else {
    console.log('Add this entry to the "connections" list in the gateway\'s connections secret:\n');
    console.log(JSON.stringify(entry, null, 2));
}
