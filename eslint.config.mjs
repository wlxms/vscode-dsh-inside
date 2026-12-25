import js from '@eslint/js'
import tseslint from 'typescript-eslint'

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/lib/**',
      '.dsh-runtime/**',
      '**/*.d.ts',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['packages/**/*.ts', 'packages/**/*.tsx'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'IfStatement[alternate!=null]',
          message: 'phicoding(PROFILE_STYLE_01): Avoid else/else-if. Use early return or polymorphic dispatch.',
        },
        {
          selector: 'SwitchStatement',
          message: 'phicoding(PROFILE_STYLE_04): Avoid switch. Use polymorphic dispatch or a registry table.',
        },
        {
          selector: 'TSEnumDeclaration',
          message: 'phicoding(设4): Avoid TypeScript enum. Use literal unions or types.',
        },
      ],
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    files: ['packages/**/tests/**/*.ts', 'scripts/**/*.mjs'],
    languageOptions: {
      globals: {
        console: 'readonly',
        process: 'readonly',
        fetch: 'readonly',
        WebSocket: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
      },
    },
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'IfStatement[alternate!=null]',
          message: 'phicoding(PROFILE_STYLE_01): Avoid else/else-if. Use early return.',
        },
        {
          selector: 'SwitchStatement',
          message: 'phicoding(PROFILE_STYLE_04): Avoid switch.',
        },
      ],
    },
  },
)
