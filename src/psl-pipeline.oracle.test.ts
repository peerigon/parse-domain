/*
This oracle owns the path `parse-domain-update` takes from a Public Suffix List
text to the suffix `parseDomain` reports: `buildTries` reading the list,
`createTrieFromList`, `serializeTrie` and `parseTrie` storing it, and
`lookUpTldsInTrie` searching it, for any well-formed list, not only today's.

```ts
buildTries(psl).icannTrie // → one node per rule label, rules read up to the first whitespace
parseTrie(serializeTrie(trie)) // → the same nodes, labels and rule flags as trie
lookUpTldsInTrie(["www", "city", "kawasaki", "jp"], trie) // → ["kawasaki", "jp"]
parseTrie("<") // → throws: cannot go up past the root
lookUpTldsInTrie(["a", "a", "a", "c"], trie) // → ["a", "c"]: the longest of !a.c and !a.a.c wins
```

Today's list is tame: no inline comments, no rules below an exception. A list
that `parse-domain-update` downloads tomorrow need not be, and every user
build runs it. `co.uk // UK` is the rule `co.uk`, and `*.a.c` beside `!a.c`
is legal.

The list text becomes rules, the rules become a trie, the trie becomes a
string and back, and the lookup walks the trie from the top-level label. Each
step can lose or invent a rule without any other step noticing.

For every PSL text with both section markers, `buildTries` reads each line up
to its first whitespace, skips blank and `//` lines, writes the rule in
punycode and lowercase, puts it in its section's trie and throws only on a
missing marker ("Each line is only read up to the first whitespace; entire
lines can also be commented using //", publicsuffix/list wiki, Format;
`build-tries.test.ts`). For every trie built from rules, `parseTrie` of its
serialization has the same nodes, labels and rule flags (the format in
`serialize-trie.ts`; `parse-trie.test.ts`). For every well-formed list (a
wildcard only as the leftmost label, an exception only under a wildcard) and
every hostname, the lookup returns the suffix the publicsuffix.org algorithm
picks, case-insensitively and in the hostname's own case, where a top-level
label from the list counts even when no rule matches it. An exception counts
only under a wildcard, as the format defines it (decision by Johannes Ewald,
GitHub jhnns, 2026-12-19). A serialized trie that goes up past the root makes
`parseTrie` throw (`parse-trie.test.ts`, "when called with '<'").

The model (`src/tests/psl-model.ts`) reads the generated text on its own,
builds the expected trie as nested labels, and runs the publicsuffix.org
algorithm with set lookups. Lists come from a small alphabet, so rules share
labels, nest, and close several levels at once; rule lines get leading and
trailing whitespace, tabs, inline comments, uppercase, IDN labels and CRLF
endings. Hostnames come from the same alphabet in mixed case. Constructed
histories reach exceptions, nested exceptions, wildcards, decorated lines, a
missing marker and a walk past the root every run. The lookup law runs on the
undecorated text, so a reading bug cannot hide a lookup bug.

When two exception rules match one hostname, the longest prevails (decision by
Johannes Ewald, GitHub jhnns, 2026-12-20). An exception rule keeps its `!`
when its label is an IDN: `!ä.a` is the rule `!xn--4ca.a`.

Limits: labels come from a four-label alphabet (with one IDN label), so
rules share labels and nest often, but no label holds a separator character.
*/
import { differs, oracleProperty, pass, type Observation, type Verdict } from "@tanstack/oracles";
import fc from "fast-check";

import { buildTries } from "./psl/build-tries.js";
import { readSection, suffixLengths, toAsciiRule, toRuleSet } from "./tests/psl-model.js";
import { createTrieFromList } from "./trie/create-trie.js";
import { lookUpTldsInTrie } from "./trie/look-up.js";
import type { TrieNode } from "./trie/nodes.js";
import { parseTrie } from "./trie/parse-trie.js";
import { serializeTrie } from "./trie/serialize-trie.js";

// ---------------------------------------------------------------------------
// Histories

const LABELS = ["a", "b", "c", "ä"] as const;
const HOST_LABELS = ["a", "b", "c", "A", "B", "C", "xn--4ca"] as const;
const LEADS = ["", "", "", " ", "\t", "\u{A0}"] as const;
const TRAILS = ["", "", "", " ", "\t", " // note", "\textra", "\u{FEFF}", "\u{3000}extra"] as const;

type RuleSpec = {
  kind: "plain" | "wildcard" | "exception";
  labels: Array<(typeof LABELS)[number]>;
  /** The exception's own leftmost label. */
  extra: (typeof LABELS)[number];
  lead: (typeof LEADS)[number];
  trail: (typeof TRAILS)[number];
  upper: boolean;
};

type History = {
  icann: Array<RuleSpec>;
  private: Array<RuleSpec>;
  crlf: boolean;
  missingMarker: "none" | "icann-end" | "private-start";
  hosts: Array<Array<(typeof HOST_LABELS)[number]>>;
  extraUps: number;
};

const ruleSpec = fc.record({
  kind: fc.constantFrom("plain", "plain", "wildcard", "exception"),
  labels: fc.array(fc.constantFrom(...LABELS), { minLength: 1, maxLength: 3 }),
  extra: fc.constantFrom(...LABELS),
  lead: fc.constantFrom(...LEADS),
  trail: fc.constantFrom(...TRAILS),
  upper: fc.boolean(),
}) as fc.Arbitrary<RuleSpec>;

const arbitrary: fc.Arbitrary<History> = fc.record({
  icann: fc.array(ruleSpec, { maxLength: 6 }),
  private: fc.array(ruleSpec, { maxLength: 4 }),
  crlf: fc.boolean(),
  missingMarker: fc.constantFrom("none", "none", "none", "none", "icann-end", "private-start"),
  hosts: fc.array(fc.array(fc.constantFrom(...HOST_LABELS), { minLength: 1, maxLength: 5 }), {
    minLength: 1,
    maxLength: 6,
  }),
  extraUps: fc.integer({ min: 1, max: 3 }),
});

type Plan = {
  history: History;
  /** The well-formed rules of each section, as written in the list (before punycode). */
  rules: { icann: Array<string>; private: Array<string> };
  /** The list with decorated rule lines, and the same list with plain lines. */
  decorated: string;
  plain: string;
  hosts: Array<Array<string>>;
};

/** A spec as rule text; an exception brings its wildcard along, so the list stays well-formed. */
const ruleTexts = (spec: RuleSpec): Array<string> => {
  const name = spec.labels.join(".");
  const texts =
    spec.kind === "plain"
      ? [name]
      : spec.kind === "wildcard"
        ? [`*.${name}`]
        : [`*.${name}`, `!${spec.extra}.${name}`];

  return texts.map((text) => (spec.upper ? text.toUpperCase() : text));
};

const MARKERS = {
  icannStart: "// ===BEGIN ICANN DOMAINS===",
  icannEnd: "// ===END ICANN DOMAINS===",
  privateStart: "// ===BEGIN PRIVATE DOMAINS===",
  privateEnd: "// ===END PRIVATE DOMAINS===",
};

const pslText = (history: History, decorate: boolean) => {
  const lines = (specs: Array<RuleSpec>) =>
    specs.flatMap((spec) =>
      ruleTexts(spec).map((text) => (decorate ? spec.lead + text + spec.trail : text)),
    );
  const all = [
    "// The Public Suffix List",
    MARKERS.icannStart,
    "",
    ...lines(history.icann),
    "// a comment",
    history.missingMarker === "icann-end" ? "" : MARKERS.icannEnd,
    history.missingMarker === "private-start" ? "" : MARKERS.privateStart,
    ...lines(history.private),
    MARKERS.privateEnd,
    "",
  ];

  return all.join(decorate && history.crlf ? "\r\n" : "\n");
};

const resolve = (history: History): Plan => ({
  history,
  rules: {
    icann: history.icann.flatMap((spec) => ruleTexts(spec)),
    private: history.private.flatMap((spec) => ruleTexts(spec)),
  },
  decorated: pslText(history, true),
  plain: pslText({ ...history, missingMarker: "none" }, false),
  hosts: history.hosts,
});

// ---------------------------------------------------------------------------
// The model

/** A trie as data: each label maps to whether it ends a rule, and its children. */
type TrieNodeView = {
  rule: boolean;
  children: TrieView;
};
type TrieView = Record<string, TrieNodeView>;

/** The trie a list of rules must give: one node per label from the top-level label down. */
const expectedTrie = (rules: Array<string>): TrieView => {
  const root: TrieView = {};

  for (const rule of rules) {
    let level = root;
    const labels = rule.split(".").toReversed();

    for (const [index, label] of labels.entries()) {
      level[label] ??= { rule: false, children: {} };
      if (index === labels.length - 1) level[label].rule = true;
      level = level[label].children;
    }
  }
  return root;
};

const missingMarker = (plan: Plan) => plan.history.missingMarker !== "none";

type Section = "icann" | "private" | "whole";

type Expected = {
  /** What buildTries owes for the decorated text: the two tries, or a throw. */
  read: { threw: boolean; icann?: TrieView; private?: TrieView };
  /** The trie the round trip owes, for the plain ICANN rules in punycode. */
  roundTrip: TrieView;
  /** For each hostname, the suffixes the lookup may return per section and for the whole list. */
  lookups: Array<Record<Section, Array<Array<string>>>>;
  reached: Array<string>;
};

const model = (plan: Plan): Expected => {
  const reached = new Set<string>();
  const icannRules = readSection(plan.plain, "ICANN");
  const privateRules = readSection(plan.plain, "PRIVATE");
  const sets = {
    icann: toRuleSet(icannRules),
    private: toRuleSet(privateRules),
    whole: toRuleSet([...icannRules, ...privateRules]),
  };
  const suffixes = (host: Array<string>, section: Section) =>
    suffixLengths(host, sets[section], reached).map((k) => (k === 0 ? [] : host.slice(-k)));
  const lookups = plan.hosts.map((host) => ({
    icann: suffixes(host, "icann"),
    private: suffixes(host, "private"),
    whole: suffixes(host, "whole"),
  }));

  // A rule in one section changes what the other section's rules give.
  if (
    lookups.some(
      (lookup) =>
        lookup.whole[0]!.length !== Math.max(lookup.icann[0]!.length, lookup.private[0]!.length),
    )
  ) {
    reached.add("sections-interact");
  }

  if (missingMarker(plan)) reached.add("missing-marker");
  if (plan.history.crlf) reached.add("crlf");
  for (const spec of [...plan.history.icann, ...plan.history.private]) {
    if (spec.lead !== "") reached.add("leading-whitespace");
    if (spec.trail.includes("//")) reached.add("inline-comment");
    if (spec.trail.startsWith("\t") && spec.trail !== "\t") reached.add("tab-separated");
    if (spec.labels.includes("ä")) reached.add("idn");
    if (/[^\t -~]/u.test(spec.lead + spec.trail)) reached.add("unicode-whitespace");
  }
  if (plan.rules.icann.some((rule) => rule.split(".").length >= 3)) reached.add("deep-rule");

  return {
    read: missingMarker(plan)
      ? { threw: true }
      : {
          threw: false,
          icann: expectedTrie(readSection(plan.decorated, "ICANN")),
          private: expectedTrie(readSection(plan.decorated, "PRIVATE")),
        },
    roundTrip: expectedTrie(plan.rules.icann.map((rule) => toAsciiRuleKeepingMarks(rule))),
    lookups,
    reached: [...reached],
  };
};

const toAsciiRuleKeepingMarks = (rule: string) =>
  rule.startsWith("!") ? `!${toAsciiRule(rule.slice(1))}` : toAsciiRule(rule);

// ---------------------------------------------------------------------------
// The driver: the real pipeline, with each trie recorded as data.

const viewOf = (node: TrieNode): TrieView =>
  Object.fromEntries(
    Array.from(node.children.values(), (child) => [
      child.label,
      { rule: child.isRule, children: viewOf(child) },
    ]),
  );

const attempt = (
  observe: (checkpoint: string, value: unknown) => void,
  name: string,
  run: () => unknown,
) => {
  try {
    observe(name, { threw: false, value: run() });
  } catch (error) {
    observe(name, { threw: true, value: String(error) });
  }
};

const driver = (plan: Plan, observe: (checkpoint: string, value: unknown) => void) => {
  attempt(observe, "read", () => {
    const tries = buildTries(plan.decorated);

    return { icann: viewOf(tries.icannTrie), private: viewOf(tries.privateTrie) };
  });
  const icannRules = plan.rules.icann.map((rule) => toAsciiRuleKeepingMarks(rule));

  attempt(observe, "round trip", () =>
    viewOf(parseTrie(serializeTrie(createTrieFromList(icannRules)))),
  );
  attempt(observe, "lookups", () => {
    const tries = buildTries(plan.plain);
    const icann = parseTrie(serializeTrie(tries.icannTrie));
    const privateTrie = parseTrie(serializeTrie(tries.privateTrie));

    return plan.hosts.map((host) => ({
      icann: lookUpTldsInTrie(host, icann),
      private: lookUpTldsInTrie(host, privateTrie),
      whole: lookUpTldsInTrie(host, icann, privateTrie),
    }));
  });
  attempt(observe, "past root", () => {
    const serialized = serializeTrie(createTrieFromList(icannRules));
    const depth = serialized.split(">").length - serialized.split("<").length;

    return viewOf(parseTrie(serialized + "<".repeat(depth + plan.history.extraUps)));
  });
};

// ---------------------------------------------------------------------------
// The checks

type Law = "reading" | "round trip" | "lookup" | "past root";

const recorded = (observations: ReadonlyArray<Observation>, checkpoint: string) =>
  observations.find((observation) => observation.checkpoint === checkpoint)?.value as
    | { threw: boolean; value: unknown }
    | undefined;

const checks: Record<
  Law,
  (plan: Plan, observations: ReadonlyArray<Observation>, expected: Expected) => Verdict
> = {
  reading: (_plan, observations, expected) => {
    const read = recorded(observations, "read");
    const actual = read?.threw
      ? { threw: true }
      : { threw: false, ...(read?.value as { icann: TrieView; private: TrieView }) };

    return differs("read", "reading", actual, expected.read) ?? pass;
  },
  "round trip": (_plan, observations, expected) =>
    differs("round trip", "round trip", recorded(observations, "round trip"), {
      threw: false,
      value: expected.roundTrip,
    }) ?? pass,
  lookup: (plan, observations, expected) => {
    const lookups = recorded(observations, "lookups");

    if (lookups?.threw !== false) {
      return differs("lookups", "lookup", lookups, { threw: false }) ?? pass;
    }
    const actual = lookups.value as Array<Record<Section, Array<string>>>;

    for (const [index, allowed] of expected.lookups.entries()) {
      for (const section of ["icann", "private", "whole"] as const) {
        const got = actual[index]?.[section];

        if (
          allowed[section].every(
            (suffix) => differs("lookups", "lookup", got, suffix) !== undefined,
          )
        ) {
          return (
            differs(
              "lookups",
              "lookup",
              { host: plan.hosts[index], section, suffix: got },
              { host: plan.hosts[index], section, suffix: allowed[section][0] },
            ) ?? pass
          );
        }
      }
    }
    return pass;
  },
  "past root": (_plan, observations) => {
    const result = recorded(observations, "past root");

    return (
      differs("past root", "past root", result?.threw, true, "parseTrie did not throw") ?? pass
    );
  },
};

// ---------------------------------------------------------------------------
// Reach

const spec = (overrides: Partial<RuleSpec>): RuleSpec => ({
  kind: "plain",
  labels: ["a"],
  extra: "b",
  lead: "",
  trail: "",
  upper: false,
  ...overrides,
});

const history = (overrides: Partial<History>): History => ({
  icann: [],
  private: [],
  crlf: false,
  missingMarker: "none",
  hosts: [["a"]],
  extraUps: 1,
  ...overrides,
});

const constructed = [
  {
    name: "exception under a wildcard",
    enters: ["exception"],
    build: (): History =>
      history({
        icann: [spec({ kind: "exception", labels: ["c"], extra: "a" })],
        hosts: [["b", "a", "c"]],
      }),
  },
  {
    name: "nested exceptions",
    enters: ["nested-exceptions"],
    build: (): History =>
      history({
        icann: [
          spec({ kind: "exception", labels: ["c"], extra: "a" }),
          spec({ kind: "exception", labels: ["a", "c"], extra: "a" }),
        ],
        hosts: [["a", "a", "a", "c"]],
      }),
  },
  {
    name: "normal rule below an exception",
    enters: ["rule-below-exception"],
    build: (): History =>
      history({
        icann: [
          spec({ kind: "exception", labels: ["c"], extra: "a" }),
          spec({ labels: ["b", "a", "c"] }),
        ],
        hosts: [["a", "b", "a", "c"]],
      }),
  },
  {
    name: "exception in one section over a rule in the other",
    enters: ["sections-interact"],
    build: (): History =>
      history({
        icann: [spec({ kind: "exception", labels: ["c"], extra: "a" })],
        private: [spec({ labels: ["b", "a", "c"] })],
        hosts: [["a", "b", "a", "c"]],
      }),
  },
  {
    name: "wildcard",
    enters: ["wildcard"],
    build: (): History =>
      history({ icann: [spec({ kind: "wildcard", labels: ["b"] })], hosts: [["a", "c", "b"]] }),
  },
  {
    name: "label that only leads to deeper rules",
    enters: ["path-only"],
    build: (): History =>
      history({ icann: [spec({ labels: ["a", "b", "c"] })], hosts: [["a", "b", "c"]] }),
  },
  {
    name: "rule closing several levels",
    enters: ["deep-rule"],
    build: (): History =>
      history({ icann: [spec({ labels: ["a", "b", "c"] }), spec({ labels: ["b"] })] }),
  },
  {
    name: "inline comment",
    enters: ["inline-comment"],
    build: (): History => history({ icann: [spec({ labels: ["a", "b"], trail: " // note" })] }),
  },
  {
    name: "leading whitespace",
    enters: ["leading-whitespace"],
    build: (): History => history({ icann: [spec({ labels: ["a", "b"], lead: " " })] }),
  },
  {
    name: "non-ASCII whitespace",
    enters: ["unicode-whitespace"],
    build: (): History =>
      history({ icann: [spec({ labels: ["a", "b"], lead: "\u{A0}", trail: "\u{3000}extra" })] }),
  },
  {
    name: "tab-separated text",
    enters: ["tab-separated"],
    build: (): History => history({ icann: [spec({ labels: ["a", "b"], trail: "\textra" })] }),
  },
  {
    name: "IDN rule with CRLF",
    enters: ["idn", "crlf"],
    build: (): History =>
      history({
        icann: [spec({ labels: ["ä", "c"] })],
        crlf: true,
        hosts: [["a", "xn--4ca", "c"]],
      }),
  },
  {
    name: "missing marker",
    enters: ["missing-marker"],
    build: (): History => history({ icann: [spec({})], missingMarker: "icann-end" }),
  },
  {
    name: "missing start marker",
    enters: ["missing-marker"],
    build: (): History => history({ private: [spec({})], missingMarker: "private-start" }),
  },
];

const histories = {
  arbitrary,
  states: [
    "exception",
    "nested-exceptions",
    "rule-below-exception",
    "sections-interact",
    "wildcard",
    "path-only",
    "deep-rule",
    "inline-comment",
    "leading-whitespace",
    "tab-separated",
    "unicode-whitespace",
    "idn",
    "crlf",
    "missing-marker",
  ],
  measured: ["implicit-tld", "wildcard-path"],
  runs: 200,
  fixedSeeds: [20_261_219],
  constructed,
};

const reached = (_plan: Plan, _trace: ReadonlyArray<Observation>, expected: Expected) =>
  expected.reached;

/** A corrupted copy of one recorded checkpoint. */
const corrupt =
  (checkpoint: string, change: (value: { threw: boolean; value: unknown }) => unknown) =>
  (trace: ReadonlyArray<Observation>) =>
    trace.map((observation) =>
      observation.checkpoint === checkpoint
        ? { ...observation, value: change(observation.value as { threw: boolean; value: unknown }) }
        : observation,
    );

const dropFirstLabel = (view: TrieView): TrieView =>
  Object.fromEntries(Object.entries(view).slice(1));

oracleProperty({
  id: "psl-reading",
  work: { ratio: 1 },
  owns: ["src/psl/build-tries.ts#buildTries", "src/trie/create-trie.ts#createTrieFromList"],
  law: {
    statement:
      "For every PSL text with both section markers, buildTries reads each line up to its first whitespace, skips blank and // lines, writes each rule in punycode and lowercase into its section's trie, and throws only when a marker is missing.",
    authority:
      'publicsuffix/list wiki, Format: "Each line is only read up to the first whitespace; entire lines can also be commented using //"; build-tries.test.ts for the markers. Approved by Johannes Ewald (GitHub jhnns), 2026-12-19.',
    limits: "Only the ICANN end and PRIVATE start markers are dropped.",
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checks.reading,
  calibrations: [
    {
      name: "a rule lost while reading",
      law: "reading",
      history: { constructed: "inline comment" },
      corrupt: corrupt("read", (read) => ({
        ...read,
        value: {
          ...(read.value as { icann: TrieView }),
          icann: dropFirstLabel((read.value as { icann: TrieView }).icann),
        },
      })),
    },
  ],
});

oracleProperty({
  id: "trie-round-trip",
  owns: [
    "src/trie/create-trie.ts#createTrieFromList",
    "src/trie/serialize-trie.ts#serializeTrie",
    "src/trie/parse-trie.ts#parseTrie",
  ],
  law: {
    statement:
      "For every list of rules, parseTrie(serializeTrie(createTrieFromList(rules))) has exactly one node per rule label path, with the same labels and rule flags.",
    authority:
      "The serialization format in serialize-trie.ts; parse-trie.test.ts. Approved by Johannes Ewald (GitHub jhnns), 2026-12-19.",
    limits: "No rule label holds a separator character (<, >, , or ~); PSL labels never do.",
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checks["round trip"],
  calibrations: [
    {
      name: "a phantom empty label",
      law: "round trip",
      history: { constructed: "rule closing several levels" },
      corrupt: corrupt("round trip", (result) => ({
        ...result,
        value: { ...(result.value as TrieView), "": { rule: true, children: {} } },
      })),
    },
  ],
});

oracleProperty({
  id: "psl-lookup",
  owns: ["src/trie/look-up.ts#lookUpTldsInTrie"],
  law: {
    statement:
      "For every well-formed list (a wildcard only leftmost, an exception only under a wildcard) and every hostname, the lookup through buildTries, serializeTrie and parseTrie returns the suffix the publicsuffix.org algorithm picks for that section, and given both tries the one it picks for the whole list, case-insensitively and in the hostname's case; a top-level label from the list is a suffix even when no rule matches it.",
    authority:
      'publicsuffix.org, "Algorithm"; fixes #267 and #269. Exceptions only under a wildcard: decision by Johannes Ewald (GitHub jhnns), 2026-12-19. The longest of two matching exceptions wins: decision by Johannes Ewald (GitHub jhnns), 2026-12-20.',
    limits: "Hostnames use a seven-label alphabet, so labels collide and rules nest often.",
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checks.lookup,
  calibrations: [
    {
      name: "exception ignored",
      law: "lookup",
      history: { constructed: "exception under a wildcard" },
      corrupt: corrupt("lookups", (result) => ({
        ...result,
        value: (result.value as Array<{ icann: Array<string>; private: Array<string> }>).map(
          (lookup) => ({ ...lookup, icann: ["b", ...lookup.icann] }),
        ),
      })),
    },
  ],
});

oracleProperty({
  id: "trie-past-root",
  owns: ["src/trie/parse-trie.ts#parseTrie"],
  law: {
    statement:
      "For every serialized trie followed by more '<' than it went down, parseTrie throws instead of returning a trie.",
    authority:
      "parse-trie.test.ts, \"when called with '<' it throws an error with a helpful error message\". Approved by Johannes Ewald (GitHub jhnns), 2026-12-19.",
    limits: "Only the error is checked, not its message.",
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checks["past root"],
  calibrations: [
    {
      name: "walked past the root silently",
      law: "past root",
      history: { constructed: "rule closing several levels" },
      corrupt: corrupt("past root", () => ({ threw: false, value: {} })),
    },
  ],
});
