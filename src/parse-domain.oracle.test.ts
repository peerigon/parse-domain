/*
This oracle owns `parseDomain`'s result for every input: its type, the split
into subdomains, domain and public suffix (whole list and ICANN only), and the
validation errors under both modes, checked on the object `parseDomain(input,
options)` returns. It owns `src/parse-domain.ts#parseDomain` with its call tree,
and `src/sanitize.ts`.

```ts
parseDomain("www.example.co.uk") // → Listed: ["www"], "example", ["co", "uk"]
parseDomain("a.github.io").icann // → ["a"], "github", ["io"]: ICANN rules only
parseDomain("www.ex_ample.com") // → Invalid: invalid character at column 7
parseDomain("x.LOCAL") // → Reserved
parseDomain(42 as any) // → Invalid with NO_HOSTNAME, never throws
```

`co.uk` is a public suffix, so `example.co.uk` splits after `example`. But the
list also has wildcards and exceptions: `*.kawasaki.jp` makes every label under
`kawasaki.jp` a suffix, while `!city.kawasaki.jp` takes `city.kawasaki.jp` back
out, so `www.city.kawasaki.jp` has the domain `city`, not `www`. And a label
that only leads to deeper rules (`salesforce` in `*.platform.salesforce.com`)
is no suffix at all.

Three parts decide a result. The gate sorts the input into non-string, IP,
reserved, invalid or a hostname. The rules validate each label, and report
every broken rule with its column in the hostname. The suffix is the part of
the hostname that the Public Suffix List's prevailing rule covers.

For every hostname that passes validation, is no IP and not reserved, and
whose top-level label appears in the list, `topLevelDomains` is the suffix
the publicsuffix.org algorithm picks from the whole list, and
`icann.topLevelDomains` the one it picks from the ICANN section; `domain` is
the label left of it, `subDomains` the labels before that, and every label
keeps the caller's case (README, "Effective top-level domains" and "`domain`
can also be `undefined`"; the test "accepts uppercase letters and preserves
the case"). A top-level label in the list counts as a suffix even when no rule
matches it, as the algorithm's implicit `*` rule says (`ck` from `*.ck`).
Labels compare with the rules after Unicode lowercasing, so under lax
validation the Kelvin sign (U+212A) matches `k` (decision by Johannes Ewald,
GitHub jhnns, 2026-12-20). The
type follows the README's "Expected output": an input that is no string is
invalid, an IPv4 or IPv6 address is an IP, `""` and the five reserved
top-level domains in any case are reserved (decision by Johannes Ewald, GitHub
jhnns, 2026-12-18), a hostname whose top-level label no rule names is not
listed. Only one pair of brackets around an IPv6 address marks an IP:
`[::1]` is one, while `[::1`, `::1]` and `[1.2.3.4]` are read as hostnames, as
RFC 3986 brackets only IPv6 (decision by Johannes Ewald, GitHub jhnns,
2026-12-19). A hostname over 253 octets without its trailing dot is rejected
at once with that one error, so a huge input costs no label checks (decision
by Johannes Ewald, GitHub jhnns, 2026-12-19); its column is the character that
holds the 254th octet, so `"ä".repeat(127)` reports column 127, not 254
(decision by Johannes Ewald, GitHub jhnns, 2026-12-20). Otherwise strict validation
reports one error per broken rule: a character outside letters, digits and
hyphen (the first one in each label), a hyphen at a label's start or end, an
empty label, a label over 63 characters, and a last label made only of digits
(`LAST_LABEL_INVALID`; `_`, `ä` or an empty last label are not all-numeric).
Each error carries the 1-based column in the whole hostname where the problem
starts, so the column of `_` in `www.ex_ample.com` is 7 (decisions by Johannes
Ewald, GitHub jhnns, 2026-12-18 and 2026-12-19). Lax validation only checks
the lengths, in octets. No input makes
`parseDomain` throw (README, "Does not throw an error, even with invalid
input").

The model reads the PSL fixture on its own, applies the publicsuffix.org
algorithm with plain set lookups, and never touches the trie. The driver
calls the real `parseDomain` with tries that the production build pipeline
made from the same fixture, so a fresh `parse-domain-update` cannot make the
two disagree. Hostnames are built from the list's own rules, with wildcards
filled in, labels in front, mixed case and a trailing dot, beside free
strings, IP addresses and non-strings; every tail of a rule comes up, so labels
that only lead to deeper rules do too. Constructed histories reach the
exception, wildcard, implicit-TLD, path-only, private, reserved, IP, unbalanced
bracket, 253- and 255-octet, all-numeric and later-label error cases, and the
last rule of each list, every run. The split law also bounds the work
`parseDomain` does, so losing a shortcut shows.

Limits: error messages are not part of the contract (decision by Johannes
Ewald, GitHub jhnns, 2026-12-20), so they are not compared. The order of
errors is not part of the contract.
*/
import { readFileSync } from "node:fs";
import { isIP } from "node:net";

import {
  differs,
  oracleProperty,
  pass,
  violation,
  type Observation,
  type Verdict,
} from "@tanstack/oracles";
import fc from "fast-check";
import { vi } from "vitest";

import { NO_HOSTNAME } from "./from-url.js";
import { parseDomain } from "./parse-domain.js";
import { Validation } from "./sanitize.js";
import { hostLower, readSection, suffixLengths, toRuleSet } from "./tests/psl-model.js";

const fixturePath = new URL("tests/fixtures/public-suffix-list.txt", import.meta.url);

// The driver's tries come from the same fixture as the model's rules, built by
// the production pipeline that `parse-domain-update` runs.
vi.mock("./serialized-tries.js", async () => {
  const fs = await import("node:fs");
  const { buildTries } = await import("./psl/build-tries.js");
  const { serializeTrie } = await import("./trie/serialize-trie.js");
  const psl = fs.readFileSync(
    new URL("tests/fixtures/public-suffix-list.txt", import.meta.url),
    "utf8",
  );
  const { icannTrie, privateTrie } = buildTries(psl);

  return { icannTrie: serializeTrie(icannTrie), privateTrie: serializeTrie(privateTrie) };
});

// ---------------------------------------------------------------------------
// The list, read independently of production (punycode by node:url).

const psl = readFileSync(fixturePath, "utf8");
const icannRules = readSection(psl, "ICANN");
const privateRules = readSection(psl, "PRIVATE");
const icannSet = toRuleSet(icannRules);
const wholeSet = toRuleSet([...icannRules, ...privateRules]);

// ---------------------------------------------------------------------------
// Histories

const RESERVED = new Set(["localhost", "local", "example", "invalid", "test"]);
const CASE_MODES = ["as-is", "upper", "mixed", "kelvin"] as const;
const VALIDATIONS = ["default", "STRICT", "LAX"] as const;
const NON_STRINGS = ["NO_HOSTNAME", "undefined", "null", "number", "boolean", "object"] as const;

type LabelsHistory = {
  kind: "labels";
  prefix: Array<string>;
  suffix: string;
  filler: string;
  caseMode: (typeof CASE_MODES)[number];
  trailingDot: boolean;
  validation: (typeof VALIDATIONS)[number];
};
type RawHistory = { kind: "raw"; text: string; validation: (typeof VALIDATIONS)[number] };
type NonStringHistory = { kind: "non-string"; value: (typeof NON_STRINGS)[number] };
type History = LabelsHistory | RawHistory | NonStringHistory;

type Plan = {
  history: History;
  input: unknown;
  options: { validation: Validation } | undefined;
};

// Every rule name of the list (exceptions without "!", wildcards with "*"),
// the reserved names, and names that no rule covers.
// Every tail of every rule name (so labels that only lead to deeper rules,
// like `platform.salesforce.com`, come up as well), the reserved names, and
// names that no rule covers.
const suffixPool = [...new Set([...wholeSet.tails, ...RESERVED, "not-listed", "zz", ""])];
const labelPool = [
  ...new Set([
    ...wholeSet.names.flatMap((name) => name.split(".")).filter((label) => label !== "*"),
    "www",
    "a",
    "x1",
  ]),
];

const ldhUnit = fc.constantFrom(..."abzAZ09-_ä.".split(""));
const label = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom(...labelPool) },
  {
    weight: 3,
    arbitrary: fc.string({ unit: fc.constantFrom(..."abzAZ09-_ä".split("")), maxLength: 6 }),
  },
  {
    weight: 1,
    arbitrary: fc.string({ unit: fc.constantFrom("x", "-"), minLength: 62, maxLength: 65 }),
  },
);

const bracket = (text: string) => `[${text}]`;
const unbracket = (value: unknown) => {
  if (typeof value !== "string" || !value.startsWith("[") || !value.endsWith("]")) {
    throw new Error("not bracketed");
  }
  return value.slice(1, -1);
};

const rawText = fc.oneof(
  fc.ipV4(),
  fc.ipV6(),
  fc.ipV6().map(bracket, unbracket),
  fc.ipV4().map(bracket, unbracket),
  fc.string({ unit: fc.constantFrom(..."ab1-_.[]:%".split("")), maxLength: 16 }),
  fc.string({ unit: ldhUnit, maxLength: 16 }),
  fc.string({ unit: "binary", maxLength: 8 }),
  fc.string({ unit: fc.constantFrom("x", "x", "x", ".", "ä"), minLength: 245, maxLength: 260 }),
);

const validation = fc.constantFrom(...VALIDATIONS);

const arbitrary: fc.Arbitrary<History> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant("labels" as const),
      prefix: fc.array(label, { maxLength: 3 }),
      suffix: fc.constantFrom(...suffixPool),
      filler: fc.constantFrom(...labelPool),
      caseMode: fc.constantFrom(...CASE_MODES),
      trailingDot: fc.boolean(),
      validation,
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({ kind: fc.constant("raw" as const), text: rawText, validation }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("non-string" as const),
      value: fc.constantFrom(...NON_STRINGS),
    }),
  },
);

// "kelvin" writes every k as the Kelvin sign (U+212A), whose lowercase is "k".
const applyCase = (text: string, mode: LabelsHistory["caseMode"]) =>
  mode === "kelvin"
    ? text.replaceAll(/k/gi, "\u{212A}")
    : mode === "upper"
      ? text.toUpperCase()
      : mode === "mixed"
        ? text.replaceAll(/[a-z]/g, (char, offset: number) =>
            offset % 2 === 0 ? char.toUpperCase() : char,
          )
        : text;

const hostnameOf = (history: LabelsHistory) => {
  const suffix =
    history.suffix === ""
      ? []
      : history.suffix.split(".").map((part) => (part === "*" ? history.filler : part));

  return (
    applyCase([...history.prefix, ...suffix].join("."), history.caseMode) +
    (history.trailingDot ? "." : "")
  );
};

const nonStringValue = (value: NonStringHistory["value"]): unknown => {
  switch (value) {
    case "NO_HOSTNAME": {
      return NO_HOSTNAME;
    }
    case "undefined": {
      return undefined;
    }
    case "null": {
      return null;
    }
    case "number": {
      return 42;
    }
    case "boolean": {
      return true;
    }
    case "object": {
      return {};
    }
  }
};

const resolve = (history: History): Plan => {
  if (history.kind === "non-string") {
    return { history, input: nonStringValue(history.value), options: undefined };
  }
  const input = history.kind === "labels" ? hostnameOf(history) : history.text;
  const options =
    history.validation === "default"
      ? undefined
      : { validation: history.validation === "LAX" ? Validation.Lax : Validation.Strict };

  return { history, input, options };
};

// ---------------------------------------------------------------------------
// The model

type ErrorView = { type: string; column: number };
type Split = {
  subDomains: Array<string>;
  domain: string | undefined;
  topLevelDomains: Array<string>;
};
type ResultView =
  | { type: "INVALID"; hostname: unknown; errors: Array<ErrorView> }
  | { type: "IP"; hostname: string; ipVersion: 4 | 6 }
  | { type: "RESERVED" | "NOT_LISTED"; hostname: string; labels: Array<string> }
  | ({ type: "LISTED"; hostname: string; labels: Array<string>; icann: Split } & Split);

type Expected = { result: ResultView; reached: Array<string> };

const octets = (text: string) => new TextEncoder().encode(text).length;

/** The 1-based column (in UTF-16 units, like every column) of the character holding octet n. */
const columnOfOctet = (text: string, n: number) => {
  let seen = 0;
  let column = 1;

  for (const char of text) {
    seen += octets(char);
    if (seen >= n) return column;
    column += char.length;
  }
  return column;
};

const split = (labels: Array<string>, k: number): Split => {
  const domainIndex = labels.length - k - 1;

  return {
    subDomains: labels.slice(0, Math.max(0, domainIndex)),
    domain: domainIndex >= 0 ? labels[domainIndex] : undefined,
    topLevelDomains: labels.slice(labels.length - k),
  };
};

const strictErrors = (labels: Array<string>, reached: Set<string>): Array<ErrorView> => {
  const errors: Array<ErrorView> = [];
  let column = 1;

  for (const [index, label] of labels.entries()) {
    const bad = /[^\dA-Za-z-]/.exec(label);

    if (bad) errors.push({ type: "LABEL_INVALID_CHARACTER", column: column + bad.index });
    if (label.startsWith("-")) errors.push({ type: "LABEL_INVALID_CHARACTER", column });
    else if (label.endsWith("-")) {
      errors.push({ type: "LABEL_INVALID_CHARACTER", column: column + label.length - 1 });
    }
    if (label.length === 0) errors.push({ type: "LABEL_MIN_LENGTH", column });
    if (label.length > 63) errors.push({ type: "LABEL_MAX_LENGTH", column });
    if (index === labels.length - 1 && /^\d+$/.test(label)) {
      errors.push({ type: "LAST_LABEL_INVALID", column });
      reached.add("last-label-numeric");
    }
    if (index > 0 && errors.length > 0) reached.add("error-in-later-label");
    column += label.length + 1;
  }
  return errors;
};

const laxErrors = (labels: Array<string>): Array<ErrorView> => {
  const errors: Array<ErrorView> = [];
  let column = 1;

  for (const label of labels) {
    if (octets(label) === 0) errors.push({ type: "LABEL_MIN_LENGTH", column });
    if (octets(label) > 63) errors.push({ type: "LABEL_MAX_LENGTH", column });
    column += label.length + 1;
  }
  return errors;
};

/** The hostname reading of a string (no IP check). */
const hostnameReading = (input: string, lax: boolean, reached: Set<string>): ResultView => {
  if (input === "") return { type: "RESERVED", hostname: "", labels: [] };
  const canonical = input.endsWith(".") ? input.slice(0, -1) : input;
  const labels = canonical.split(".");

  if (input.endsWith(".")) reached.add("trailing-dot");
  if (/[[\]]/.test(input)) reached.add("brackets-as-hostname");
  if (octets(canonical) === 253) reached.add("max-length");
  // An overlong hostname is rejected at once, with this one error.
  if (octets(canonical) > 253) {
    reached.add("overlong");
    return {
      type: "INVALID",
      hostname: input,
      errors: [{ type: "DOMAIN_MAX_LENGTH", column: columnOfOctet(canonical, 254) }],
    };
  }
  const errors = lax ? laxErrors(labels) : strictErrors(labels, reached);

  if (errors.length > 0) {
    reached.add(lax ? "invalid-lax" : "invalid-strict");
    return { type: "INVALID", hostname: input, errors };
  }

  if (RESERVED.has(hostLower(labels.at(-1)!))) {
    reached.add(RESERVED.has(labels.at(-1)!) ? "reserved" : "reserved-uppercase");
    return { type: "RESERVED", hostname: input, labels };
  }

  const whole = suffixLengths(labels, wholeSet, reached)[0]!;

  if (whole === 0) {
    reached.add("not-listed");
    return { type: "NOT_LISTED", hostname: input, labels };
  }
  const icann = suffixLengths(labels, icannSet)[0]!;

  reached.add(whole === icann ? "listed" : "listed-private");
  return {
    type: "LISTED",
    hostname: input,
    labels,
    ...split(labels, whole),
    icann: split(labels, icann),
  };
};

const ipVersionOf = (text: string) => {
  const version = isIP(text);

  return version === 0 ? undefined : (version as 4 | 6);
};

const model = (plan: Plan): Expected => {
  const reached = new Set<string>();
  const { history, input } = plan;
  const done = (result: ResultView): Expected => ({ result, reached: [...reached] });

  if (history.kind === "non-string") {
    reached.add("non-string");
    return done({
      type: "INVALID",
      hostname: dataOf(input),
      errors: [{ type: "NO_HOSTNAME", column: 1 }],
    });
  }
  const text = input as string;
  const plainIp = ipVersionOf(text);

  if (plainIp !== undefined) {
    reached.add("ip");
    return done({ type: "IP", hostname: text, ipVersion: plainIp });
  }
  // Only one pair of brackets around an IPv6 address marks an IP literal.
  const paired = text.startsWith("[") && text.endsWith("]") ? text.slice(1, -1) : undefined;

  if (paired !== undefined && ipVersionOf(paired) === 6) {
    reached.add("ip");
    return done({ type: "IP", hostname: paired, ipVersion: 6 });
  }
  return done(hostnameReading(text, plan.options?.validation === Validation.Lax, reached));
};

// ---------------------------------------------------------------------------
// The driver: the real parseDomain, recorded as data.

const dataOf = (value: unknown) => (typeof value === "symbol" ? String(value) : value);

const driver = (plan: Plan, observe: (checkpoint: string, value: unknown) => void) => {
  try {
    const result = parseDomain(plan.input as string, plan.options) as Recorded;

    observe("result", { ...result, hostname: dataOf(result.hostname) });
  } catch (error) {
    observe("threw", String(error));
  }
};

// ---------------------------------------------------------------------------
// The checks: each law compares its own part of the result.

/** The recorded result: the fields of every ParseResult variant. */
type Recorded = {
  type?: unknown;
  hostname?: unknown;
  labels?: unknown;
  ipVersion?: unknown;
  errors?: unknown;
  subDomains?: unknown;
  domain?: unknown;
  topLevelDomains?: unknown;
  icann?: unknown;
};

type Law = "split" | "classification" | "strict errors" | "lax errors" | "no throw";

const resultOf = (observations: ReadonlyArray<Observation>) =>
  observations.find((observation) => observation.checkpoint === "result")?.value as
    | Recorded
    | undefined;

// An error that is no object is recorded as such, so the check rejects it
// instead of crashing on it.
const errorsView = (errors: unknown) =>
  ((errors as Array<{ type: string; column: number } | undefined> | undefined) ?? [])
    .map((error) =>
      typeof error === "object"
        ? {
            type: error.type,
            column: error.column,
          }
        : { type: `not an error: ${String(error)}`, column: 0 },
    )
    .toSorted((a, b) => `${a.type}:${a.column}`.localeCompare(`${b.type}:${b.column}`));

const projection: Record<Law, (result: Recorded | undefined, plan: Plan) => unknown> = {
  split: (result) =>
    result?.type === "LISTED"
      ? {
          subDomains: result.subDomains,
          domain: result.domain,
          topLevelDomains: result.topLevelDomains,
          icann: result.icann,
        }
      : undefined,
  classification: (result) =>
    result === undefined
      ? undefined
      : {
          type: result.type,
          hostname: result.hostname,
          labels: result.labels,
          ipVersion: result.ipVersion,
        },
  "strict errors": (result, plan) =>
    plan.history.kind !== "non-string" && plan.options?.validation !== Validation.Lax
      ? errorsView(result?.errors)
      : undefined,
  "lax errors": (result, plan) =>
    plan.options?.validation === Validation.Lax ? errorsView(result?.errors) : undefined,
  "no throw": (result, plan) =>
    plan.history.kind === "non-string" ? errorsView(result?.errors) : undefined,
};

const checkFor =
  (law: Law) =>
  (plan: Plan, observations: ReadonlyArray<Observation>, expected: Expected): Verdict => {
    const threw = observations.find((observation) => observation.checkpoint === "threw");

    if (threw) return violation("threw", `parseDomain threw: ${String(threw.value)}`, "no throw");
    const actual = projection[law](resultOf(observations), plan);
    return differs("result", law, actual, projection[law](expected.result, plan)) ?? pass;
  };

// ---------------------------------------------------------------------------
// Reach: constructed histories enter each state every run.

const labelsHistory = (overrides: Partial<LabelsHistory>): History => ({
  kind: "labels",
  prefix: ["www"],
  suffix: "",
  filler: "a",
  caseMode: "as-is",
  trailingDot: false,
  validation: "default",
  ...overrides,
});

const constructed = [
  {
    name: "exception rule",
    enters: ["exception"],
    build: (): History => labelsHistory({ suffix: "city.kawasaki.jp" }),
  },
  {
    name: "wildcard rule",
    enters: ["wildcard"],
    build: (): History => labelsHistory({ suffix: "*.ck", filler: "www" }),
  },
  {
    name: "implicit top-level rule",
    enters: ["implicit-tld"],
    build: (): History => labelsHistory({ prefix: [], suffix: "ck" }),
  },
  {
    name: "private suffix",
    enters: ["listed-private"],
    build: (): History => labelsHistory({ prefix: ["a"], suffix: "github.io" }),
  },
  {
    name: "Kelvin sign in a listed suffix",
    enters: ["unicode-fold"],
    build: (): History =>
      labelsHistory({ prefix: ["a"], suffix: "kr", caseMode: "kelvin", validation: "LAX" }),
  },
  {
    name: "uppercase reserved",
    enters: ["reserved-uppercase"],
    build: (): History => labelsHistory({ prefix: ["a"], suffix: "local", caseMode: "upper" }),
  },
  {
    name: "bracketed ipv6",
    enters: ["ip"],
    build: (): History => ({ kind: "raw", text: "[::1]", validation: "default" }),
  },
  {
    name: "overlong hostname",
    enters: ["overlong"],
    build: (): History => ({
      kind: "raw",
      text: `${"x".repeat(63)}.${"x".repeat(63)}.${"x".repeat(63)}.${"x".repeat(63)}`,
      validation: "default",
    }),
  },
  {
    name: "overlong hostname with two-octet characters",
    enters: ["overlong"],
    build: (): History => ({
      kind: "raw",
      text: `${"x".repeat(240)}${"ä".repeat(10)}`,
      validation: "default",
    }),
  },
  {
    name: "invalid character in a later label",
    enters: ["error-in-later-label"],
    build: (): History => labelsHistory({ prefix: ["www", "a_b"], suffix: "com" }),
  },
  {
    name: "lax length error",
    enters: ["invalid-lax"],
    build: (): History => ({ kind: "raw", text: "a..b", validation: "LAX" }),
  },
  {
    name: "non-string input",
    enters: ["non-string"],
    build: (): History => ({ kind: "non-string", value: "NO_HOSTNAME" }),
  },
  {
    name: "all-numeric last label",
    enters: ["last-label-numeric"],
    build: (): History => ({ kind: "raw", text: "a.09", validation: "default" }),
  },
  {
    name: "unbalanced bracket",
    enters: ["brackets-as-hostname"],
    build: (): History => ({ kind: "raw", text: "[::1", validation: "default" }),
  },
  {
    name: "hostname of exactly 253 octets",
    enters: ["max-length"],
    build: (): History => ({
      kind: "raw",
      text: `${"x".repeat(63)}.${"x".repeat(63)}.${"x".repeat(63)}.${"x".repeat(61)}`,
      validation: "default",
    }),
  },
  {
    name: "label that only leads to deeper rules",
    enters: ["path-only"],
    build: (): History => labelsHistory({ prefix: ["a"], suffix: "platform.salesforce.com" }),
  },
  {
    name: "wildcard label that leads to deeper rules",
    enters: ["wildcard-path"],
    build: (): History => labelsHistory({ prefix: [], suffix: "oci.customer-oci.com" }),
  },
  // The last rule of each list, so a lost final entry shows.
  {
    name: "last ICANN rule",
    enters: ["listed"],
    build: (): History => labelsHistory({ prefix: ["a"], suffix: "zuerich" }),
  },
  {
    name: "last private rule",
    enters: ["listed-private"],
    build: (): History => labelsHistory({ prefix: ["a"], suffix: "ybo.trade" }),
  },
];

const histories = {
  arbitrary,
  states: [
    "exception",
    "wildcard",
    "implicit-tld",
    "listed-private",
    "reserved-uppercase",
    "unicode-fold",
    "ip",
    "overlong",
    "error-in-later-label",
    "invalid-lax",
    "non-string",
    "last-label-numeric",
    "brackets-as-hostname",
    "max-length",
    "path-only",
    "wildcard-path",
    "listed",
  ],
  measured: ["not-listed", "reserved", "trailing-dot", "invalid-strict"],
  runs: 300,
  fixedSeeds: [20_261_218],
  constructed,
};

const reached = (_plan: Plan, _trace: ReadonlyArray<Observation>, expected: Expected) =>
  expected.reached;

/** A corrupted copy of the recorded result. */
const corruptResult =
  (change: (result: Recorded) => Recorded) => (trace: ReadonlyArray<Observation>) =>
    trace.map((observation) =>
      observation.checkpoint === "result"
        ? { ...observation, value: change(observation.value as Recorded) }
        : observation,
    );

oracleProperty({
  id: "parse-domain-split",
  work: { ratio: 1 },
  owns: ["src/parse-domain.ts#parseDomain", "src/sanitize.ts"],
  law: {
    statement:
      "For every valid, non-reserved hostname whose top-level label is in the list, topLevelDomains is the suffix the publicsuffix.org algorithm picks from the whole list and icann.topLevelDomains the one it picks from the ICANN section; domain is the label left of it, subDomains the labels before, all in the caller's case.",
    authority:
      'README, "Effective top-level domains", "Effective TLDs !== TLDs acknowledged by ICANN", "`domain` can also be `undefined`"; test "accepts uppercase letters and preserves the case"; publicsuffix.org, "Algorithm".',
    limits:
      "Runs on the fixture list only. How the two sections combine is not checked on generated lists: the fixture has no exception in one section that covers a rule in the other. Rules below an exception within one section are checked over generated lists by the PSL pipeline oracle.",
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checkFor("split"),
  calibrations: [
    {
      name: "domain moved into the suffix",
      law: "split",
      history: { constructed: "exception rule" },
      corrupt: corruptResult((result) => ({
        ...result,
        domain: (result.subDomains as Array<string>).at(-1),
        subDomains: (result.subDomains as Array<string>).slice(0, -1),
        topLevelDomains: [result.domain as string, ...(result.topLevelDomains as Array<string>)],
      })),
    },
  ],
});

oracleProperty({
  id: "parse-domain-classification",
  owns: ["src/parse-domain.ts#parseDomain", "src/sanitize.ts"],
  law: {
    statement:
      'For every input, the type is INVALID for a non-string or a hostname that fails validation, IP for an IPv4 or IPv6 address or one pair of brackets around an IPv6 address, RESERVED for "" and the five reserved top-level domains in any case, NOT_LISTED when no rule names the top-level label, LISTED otherwise; hostname is the input (an IP without its brackets) and labels the hostname without its trailing dot, split at dots.',
    authority:
      'README, "Expected output" and "Reserved domains"; ParseResultType JSDoc. Reserved in any case: decision by Johannes Ewald (GitHub jhnns), 2026-12-18. Brackets only as one pair around IPv6 (RFC 3986): decision by Johannes Ewald (GitHub jhnns), 2026-12-19.',
    limits: "Messages are not part of the contract, so they are not compared.",
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checkFor("classification"),
  calibrations: [
    {
      name: "reserved reported as not listed",
      law: "classification",
      history: { constructed: "uppercase reserved" },
      corrupt: corruptResult((result) => ({ ...result, type: "NOT_LISTED" })),
    },
  ],
});

oracleProperty({
  id: "parse-domain-strict-errors",
  owns: ["src/parse-domain.ts#parseDomain", "src/sanitize.ts"],
  law: {
    statement:
      "For every string under strict validation, a hostname over 253 octets without its trailing dot gives only DOMAIN_MAX_LENGTH; otherwise there is one error per broken rule (the first character outside letters, digits and hyphen in each label, a hyphen at a label's start or end, an empty label, a label over 63 characters, a last label of digits only as LAST_LABEL_INVALID), each with the 1-based column in the hostname where it starts; the column of DOMAIN_MAX_LENGTH is the character holding the 254th octet.",
    authority:
      "Validation.Strict JSDoc; tests for columns in parse-domain.test.ts. Column in the whole hostname: decision by Johannes Ewald (GitHub jhnns), 2026-12-18. Early abort on overlong hostnames, all-numeric means digits only, LAST_LABEL_INVALID: decisions by Johannes Ewald (GitHub jhnns), 2026-12-19.",
    limits: "Messages and order are not part of the contract, so they are not compared.",
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checkFor("strict errors"),
  calibrations: [
    {
      name: "column counted from the label",
      law: "strict errors",
      history: { constructed: "invalid character in a later label" },
      corrupt: corruptResult((result) => ({
        ...result,
        errors: (result.errors as Array<{ column: number }>).map((error) => ({
          ...error,
          column: error.column + 1,
        })),
      })),
    },
  ],
});

oracleProperty({
  id: "parse-domain-lax-errors",
  owns: ["src/parse-domain.ts#parseDomain", "src/sanitize.ts"],
  law: {
    statement:
      "For every string under lax validation, a hostname over 253 octets without its trailing dot gives only DOMAIN_MAX_LENGTH; otherwise the errors are exactly each empty label and each label over 63 octets, with its 1-based column; any other character is allowed. The column of DOMAIN_MAX_LENGTH is the character holding the 254th octet.",
    authority:
      'Validation.Lax JSDoc; README, "Invalid domains". Early abort on overlong hostnames: decision by Johannes Ewald (GitHub jhnns), 2026-12-19.',
    limits: "Messages and order are not part of the contract, so they are not compared.",
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checkFor("lax errors"),
  calibrations: [
    {
      name: "empty label accepted",
      law: "lax errors",
      history: { constructed: "lax length error" },
      corrupt: corruptResult((result) => ({ ...result, errors: [] })),
    },
  ],
});

oracleProperty({
  id: "parse-domain-no-throw",
  owns: ["src/parse-domain.ts#parseDomain", "src/sanitize.ts"],
  law: {
    statement:
      "For every JavaScript value, parseDomain returns without throwing; a value that is no string gives INVALID with one NO_HOSTNAME error at column 1.",
    authority:
      'README, parseDomain: "Does not throw an error, even with invalid input"; README, NO_HOSTNAME: "it will always yield a ParseResultInvalid".',
    limits: "Only primitive non-strings, NO_HOSTNAME and a plain object are tried.",
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checkFor("no throw"),
  calibrations: [
    {
      name: "throws on a symbol",
      law: "no throw",
      history: { constructed: "non-string input" },
      corrupt: () => [{ checkpoint: "threw", value: "TypeError: boom" }],
    },
  ],
});
