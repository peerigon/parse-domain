import typescriptPreset from "@peerigon/configs/eslint/presets/typescript";
import vitestRules from "@peerigon/configs/eslint/rules/vitest";
import stylesNoDefaultExport from "@peerigon/configs/eslint/styles/no-default-export";
import { noNull } from "@peerigon/configs/eslint/styles/no-null";
import oracles from "@tanstack/eslint-plugin-oracles";
import globals from "globals";

export default [
  { ignores: ["serialized-tries/"] },
  ...typescriptPreset,
  ...vitestRules,
  ...stylesNoDefaultExport,
  ...noNull,
  {
    files: ["bin/**"],
    languageOptions: {
      globals: globals.node,
    },
  },
  {
    files: ["src/**/*.test.ts"],
    rules: {
      "vitest/expect-expect": [
        "error",
        {
          assertFunctionNames: ["expect", "expectRoot", "expectChild", "expectNode"],
        },
      ],
    },
  },
  oracles.configs.recommended,
  oracles.configs.production,
  {
    // Oracle files cannot disable rules inline, and they pass null on purpose as a non-string input.
    files: ["src/**/*.oracle.test.ts"],
    rules: { "unicorn/no-null": "off" },
  },
];
