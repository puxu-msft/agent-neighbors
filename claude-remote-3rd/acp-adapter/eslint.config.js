import js from "@eslint/js";
import tseslint from "@typescript-eslint/eslint-plugin";
import tsparser from "@typescript-eslint/parser";
import prettierConfig from "eslint-config-prettier";
import globals from "globals";

export default [
  {
    ignores: ["node_modules/", "dist/", "coverage/", "*.min.js", "*.config.js", "*.config.ts"],
  },
  js.configs.recommended,
  {
    files: ["src/**/*.ts", "test/**/*.ts"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      parser: tsparser,
      parserOptions: {
        project: "./tsconfig.json",
      },
      globals: {
        ...globals.node,
        Bun: "readonly",
      },
    },
    plugins: {
      "@typescript-eslint": tseslint,
    },
    rules: {
      ...tseslint.configs.recommended.rules,
      // TypeScript's own compiler is the source of truth for undefined identifiers, and
      // core `no-undef` (pulled in by js.configs.recommended) false-positives on TYPE-only
      // globals like `NodeJS.Signals` / `NodeJS.ReadableStream` (not runtime globals, so not
      // in `globals.node`) — typescript-eslint recommends turning it off for TS. `typecheck`
      // (tsc --noEmit) catches genuinely-undefined refs.
      "no-undef": "off",
      "@typescript-eslint/explicit-function-return-type": "off",
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
        },
      ],
      "no-console": "off",
      "no-constant-condition": "off",
      "default-case": "error",
      "prefer-const": "error",
      "no-var": "error",
      eqeqeq: ["error", "smart"],
      curly: ["error", "all"],
    },
  },
  {
    // Plain-JS test support helpers (e.g. subprocess crash oracles) — ESM with node
    // globals, but no TypeScript project (they are not in tsconfig's include).
    files: ["test/**/*.mjs"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: {
        ...globals.node,
      },
    },
  },
  prettierConfig,
];
