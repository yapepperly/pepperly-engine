import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';

export default tseslint.config(
  {
    ignores: [
      'node_modules',
      'data',
      'scratchpad',
      '.jobs',
      '*.tsbuildinfo',
      '*.local.json',
    ],
  },
  {
    files: ['**/*.ts'],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.node },
    },
    rules: {
      // Intentionally-unused args/vars are allowed when prefixed with `_`.
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      // The pipeline crosses untyped boundaries (browser eval results, model
      // JSON, ffmpeg/exec output). `any` is a deliberate tool there, not a
      // mistake — flag it as a warning to keep it visible without failing CI.
      '@typescript-eslint/no-explicit-any': 'warn',
      // Best-effort cleanup that ignores failures (`try { ... } catch {}`) is
      // an intentional idiom in the shoot/recorder paths, where a missing page
      // or a torn-down browser must not crash the render.
      'no-empty': ['error', { allowEmptyCatch: true }],
      // Defensive initialization (`let x = 0` / `let x = []` before a branch or
      // a try that may reassign or early-return) is a deliberate, readable
      // style throughout the pipeline. The rule's findings here are style nits,
      // not bugs, and removing the initializers would only add
      // definite-assignment fragility.
      'no-useless-assignment': 'off',
    },
  },
  prettier,
);
