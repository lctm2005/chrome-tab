import globals from 'globals';

// `node --check` only parses. `no-undef` is the gate that catches a name a
// module uses without importing it: sidepanel.js shipped that way in 12f9429
// and threw on every panel load while the unit suite stayed green.
const extensionGlobals = { ...globals.browser, ...globals.webextensions, ...globals.es2025 };

export default [
  {
    ignores: ['dist/**', 'coverage/**', 'website/**', 'config.local.js'],
  },
  {
    files: ['**/*.js', '**/*.mjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: extensionGlobals,
    },
    rules: {
      'no-undef': 'error',
    },
  },
  {
    files: ['scripts/**/*.mjs', 'tests/**/*.js', 'eslint.config.js'],
    languageOptions: {
      globals: { ...extensionGlobals, ...globals.node },
    },
  },
];
