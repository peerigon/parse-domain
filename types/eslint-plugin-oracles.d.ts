// @tanstack/eslint-plugin-oracles ships without type declarations.
declare module "@tanstack/eslint-plugin-oracles" {
  import type { Linter } from "eslint";

  const plugin: {
    configs: {
      recommended: Linter.Config;
      production: Linter.Config;
    };
  };
  export default plugin;
}
