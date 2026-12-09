export default {
  extends: ["@commitlint/config-conventional"],
  rules: {
    // Dependabot titles start with a capitalized "Bump", which the default
    // rule rejects as sentence-case. Dependabot can't be configured to change it.
    "subject-case": [2, "never", ["start-case", "pascal-case", "upper-case"]],
  },
};
