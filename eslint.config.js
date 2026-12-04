// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';

/**
 * Reglas anti-inyección SQL: prohibido construir SQL concatenando strings.
 * Solo se permite SQL con tagged templates (sql`...`) de drizzle/postgres.js,
 * que parametrizan los valores automáticamente.
 */
const sqlInjectionRules = [
  {
    selector: "CallExpression[callee.property.name='unsafe']",
    message: 'sql.unsafe() está prohibido: usa tagged templates parametrizados.',
  },
  {
    selector: "CallExpression[callee.object.name='sql'][callee.property.name='raw']",
    message: 'sql.raw() está prohibido: usa sql`...` con parámetros.',
  },
  {
    selector:
      "BinaryExpression[operator='+'] > Literal[value=/\\b(select|insert|update|delete)\\b[\\s\\S]*\\b(from|into|set|where)\\b/i]",
    message: 'Concatenación de SQL detectada: usa consultas parametrizadas.',
  },
  {
    selector:
      ':not(TaggedTemplateExpression) > TemplateLiteral[expressions.length>0] > TemplateElement[value.raw=/\\b(select|insert|update|delete)\\s[\\s\\S]*\\b(from|into|set|where)\\b/i]',
    message: 'SQL en template literal sin tag: usa sql`...` para parametrizar.',
  },
];

export default tseslint.config(
  { ignores: ['dist/', 'coverage/', 'drizzle/', 'node_modules/', 'schemas/', 'scratch/'] },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      'no-restricted-syntax': ['error', ...sqlInjectionRules],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-console': ['error', { allow: ['warn', 'error'] }],
    },
  },
  {
    files: ['tests/**/*.ts', 'scripts/**/*.ts'],
    rules: {
      'no-console': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/require-await': 'off',
    },
  },
  {
    files: ['**/*.js', '**/*.mjs'],
    ...tseslint.configs.disableTypeChecked,
    languageOptions: {
      parserOptions: { projectService: false, project: false },
      globals: { process: 'readonly', console: 'readonly' },
    },
  },
  prettier,
);
