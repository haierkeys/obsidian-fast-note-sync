import obsidianmd from "eslint-plugin-obsidianmd";
import tsparser from "@typescript-eslint/parser";
import { defineConfig } from "eslint/config";


export default defineConfig([
  {
    ignores: [
      "src/pb/**",
      "main.js",
      "styles.css",
      "dist/**",
      "tests/**",
      "scripts/**",
      "esbuild.config.mjs",
      "update-version.js",
      "src/lib/helpers_obsidian_bypass.js"
    ],
  },
  ...obsidianmd.configs.recommended,
  {
    files: ["**/*.ts", "**/*.tsx"],
    ignores: ["src/pb/**"],
    languageOptions: {
      parser: tsparser,
      parserOptions: { project: "./tsconfig.json" },
      globals: {
        process: "readonly",
      },
    },

    // You can add your own configuration to override or add rules
    rules: {
      // example: turn off a rule from the recommended set
      "obsidianmd/sample-names": "off",
      // example: add a rule not in the recommended set and set its severity
      "obsidianmd/prefer-file-manager-trash-file": "error",
      // Obsidian 1.16.0 deprecated .instanceOf() in favor of standard instanceof
      // Obsidian 1.16.0 已弃用 .instanceOf()，官方推荐直接使用标准 instanceof
      "obsidianmd/prefer-instanceof": "off",
    },
  },
]);
