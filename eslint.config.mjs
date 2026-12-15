// Genesys's copied code (src/audiohook, test/audiohook and two files in test/support) is not linted, so it stays as published apart
// from the changes listed in THIRD_PARTY_NOTICES.md.
import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
    {
        ignores: [
            'dist/**',
            'node_modules/**',
            'coverage/**',
            'src/audiohook/**',
            'test/audiohook/**',
            'test/support/clientwebsocket.ts',
            'test/support/mediasource-tone.ts',
        ],
    },
    js.configs.recommended,
    ...tseslint.configs.recommended,
    {
        languageOptions: { globals: globals.node },
        rules: {
            '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
            eqeqeq: ['error', 'always'],
            'no-console': 'off',
        },
    },
    // The agent's page runs in the browser
    {
        files: ['web/**/*.js'],
        languageOptions: { globals: globals.browser, sourceType: 'script' },
    },
);
