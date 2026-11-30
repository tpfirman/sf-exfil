import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**', '**/coverage/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-console': ['error', { allow: ['warn', 'error'] }],
    },
  },
  {
    // The only module allowed to touch @salesforce/core / jsforce directly is engine/src/auth.
    files: ['packages/**/src/**/*.ts'],
    ignores: ['packages/engine/src/auth/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { group: ['jsforce', 'jsforce/*', '@jsforce/*'], message: 'Use SafeConnection; raw jsforce is forbidden.' },
          ],
          paths: [
            {
              name: '@salesforce/core',
              importNames: ['Connection'],
              message: 'Use SafeConnection; raw Connection is forbidden outside engine/src/auth.',
            },
          ],
        },
      ],
    },
  },
);
