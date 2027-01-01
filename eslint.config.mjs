import js from '@eslint/js';
import tsParser from '@typescript-eslint/parser';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import gfpA11y from './eslint-rules/gfp-a11y.mjs';

export default [
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.expo/**',
      '**/.next/**',
      '**/build/**',
      '**/*.config.js',
      '**/*.config.mjs',
      '**/babel.config.js',
    ],
  },
  {
    ...js.configs.recommended,
    files: ['**/*.{ts,tsx,js,jsx,mjs,cjs}'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.node,
        ...globals.browser,
      },
    },
  },
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 2020,
        sourceType: 'module',
        ecmaFeatures: { jsx: true },
      },
      globals: {
        ...globals.es2020,
        ...globals.node,
        ...globals.browser,
      },
    },
    plugins: {
      '@typescript-eslint': tsPlugin,
      'react-hooks':        reactHooks,
    },
    rules: {
      'no-undef':       'off',
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': ['warn', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
      }],
      'no-console': 'off',

      // React's hook order is positional: every render has to reach the same
      // hooks in the same order. A hook below an early return breaks that, and
      // neither tsc nor the test suite can see it — this rule is what catches
      // it. See #56, where a hook under the scorecard's loading guard crashed
      // the scorer with "Rendered more hooks than during the previous render".
      'react-hooks/rules-of-hooks': 'error',

      // A component declared inside another is a new type on every render, so
      // React remounts it: on the organizer sign-up form each field lost focus
      // after one letter (problemList EA1).
      'react-hooks/static-components': 'error',

      // A stale closure. Effects that narrow their deps on purpose say why on
      // an eslint-disable line.
      'react-hooks/exhaustive-deps': 'error',

      // The rest of the React rules with nothing left to report (EA13): refs
      // read or written during render, values changed after React has them,
      // and clocks or random numbers read while rendering.
      'react-hooks/refs':                'error',
      'react-hooks/immutability':        'error',
      'react-hooks/purity':              'error',
      'react-hooks/set-state-in-render': 'error',
      'react-hooks/globals':             'error',
      'react-hooks/use-memo':            'error',
      'react-hooks/void-use-memo':       'error',
      'react-hooks/error-boundaries':    'error',

      // Left off: set-state-in-effect. Its 46 reports were read one by one: forms
      // filled when they open, first loads and subscriptions. Review a new one by
      // asking what re-runs the effect: a form that refills on a refetched object
      // wipes what was typed (EA13 fixed two).
      // preserve-manual-memoization only matters to React Compiler, unused here.
    },
  },
  {
    // The React Native apps: every tappable says what it is, every image is
    // either described or marked decorative, and selectable controls expose
    // their state through aria-* props. Screen readers announce the
    // role ("button", "tab", "checkbox"), and on web react-native-web turns it
    // into real semantics; without it a Pressable is an anonymous div.
    // Local rules (eslint-rules/gfp-a11y.mjs) — see problemList.txt AX2.
    // apps/web is Next.js and writes real HTML elements, so it is not covered.
    files: [
      'apps/mobile/**/*.tsx',
      'apps/admin/**/*.tsx',
      'packages/ui/**/*.tsx',
    ],
    plugins: { 'gfp-a11y': gfpA11y },
    rules: {
      'gfp-a11y/pressable-has-role': 'error',
      'gfp-a11y/image-has-alt':      'error',
      'gfp-a11y/switch-has-label':   'error',
      // accessibilityState never reaches the DOM on web; aria-* works everywhere.
      'gfp-a11y/no-accessibility-state': 'error',
      'gfp-a11y/state-matches-role':     'error',
      // Titles are headings (<Heading> from @gfp/ui) so the rotor can find them. AX3.
      'gfp-a11y/title-is-heading':       'error',
    },
  },
  {
    // Text contrast covers apps/web too: its inline style objects set text
    // colours the same way (`color: '#888'`). AX4.
    files: [
      'apps/mobile/**/*.{ts,tsx}',
      'apps/admin/**/*.{ts,tsx}',
      'apps/web/src/**/*.{ts,tsx}',
      'packages/ui/**/*.{ts,tsx}',
    ],
    ignores: ['**/__tests__/**'],
    plugins: { 'gfp-a11y': gfpA11y },
    rules: {
      'gfp-a11y/no-low-contrast-text': 'error',
      // Short-lived messages stay 6 s and are announced. AX5.
      'gfp-a11y/no-short-message-timer': 'error',
    },
  },
  {
    // Text fields name themselves: a <Text> label above a field is not read
    // with it (react-native-web exposes the placeholder instead). AX6.
    files: ['apps/mobile/**/*.tsx', 'apps/admin/**/*.tsx', 'packages/ui/**/*.tsx'],
    ignores: ['**/__tests__/**'],
    plugins: { 'gfp-a11y': gfpA11y },
    rules: { 'gfp-a11y/input-has-label': 'error' },
  },
  {
    // The scorer runs on phones: TalkBack ignores a field's accessibilityLabel,
    // so each field must also point at its visible label (accessibilityLabelledBy).
    files: ['apps/mobile/**/*.tsx'],
    ignores: ['**/__tests__/**'],
    plugins: { 'gfp-a11y': gfpA11y },
    rules: { 'gfp-a11y/input-has-label': ['error', { android: true }] },
  },
  {
    // Everything EXCEPT packages/shared-types, which owns the direct zod import.
    files: [
      'apps/**/*.{ts,tsx}',
      'packages/ui/**/*.{ts,tsx}',
      'packages/theme/**/*.{ts,tsx}',
    ],
    rules: {
      // One zod for the whole repo: npm can nest a second copy at any time (and
      // legacy-peer-deps means nothing warns), and two instances break
      // `instanceof ZodError`, `.extend()` and `.merge()` even at the same
      // version. It is also about 500 KB, so it stays out of the shared-types
      // main entry and is imported only where a schema is used (EA12).
      //
      // The icon package's main entry pulls in all 19 of its fonts (4 MB).
      'no-restricted-imports': ['error', {
        paths: [
          {
            name: 'zod',
            message: "Import { z } from '@gfp/shared-types/src/schemas' instead: the same zod the shared schemas are built with.",
          },
          {
            name: '@expo/vector-icons',
            message: "Import one set, e.g. import Ionicons from '@expo/vector-icons/Ionicons'. This entry bundles all 19 icon fonts.",
          },
        ],
      }],
    },
  },
];
