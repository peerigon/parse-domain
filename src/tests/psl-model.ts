/*
The Public Suffix List as the oracles' models read it, independently of the
production trie: rule lines read as publicsuffix.org's format describes them,
and the publicsuffix.org algorithm as plain set lookups over tails of the
hostname. Shared by the parseDomain and the PSL pipeline oracles; it registers
no tests.
*/
import { domainToASCII } from "node:url";

export type RuleSet = {
  normal: Set<string>;
  wildcardParents: Set<string>;
  exceptions: Set<string>;
  topLabels: Set<string>;
  names: Array<string>;
  /** Every tail of every rule name, the names included. */
  tails: Set<string>;
};

/** ASCII-only lowercasing, for rules: the list holds them in ASCII or punycode. */
export const asciiLower = (text: string): string =>
  text.replaceAll(/[A-Z]/g, (char) => char.toLowerCase());

/**
 * How a hostname's labels are compared with the rules: lowercased by Unicode's default mapping, so
 * the Kelvin sign (U+212A) matches "k". The format asks for hostnames "canonicalized in the normal
 * way for hostnames - lower-case, Punycode", and IDNA (UTS-46) maps U+212A to "k" as well (decision
 * by Johannes Ewald, GitHub jhnns, 2026-12-20).
 */
export const hostLower = (text: string): string => text.toLowerCase();

/**
 * "Whitespace" in a rule line is every character of JavaScript's \s class: Unicode's space
 * separators, the line terminators, tab, vertical tab, form feed, NBSP and the byte order mark
 * (decision by Johannes Ewald, GitHub jhnns, 2026-12-20).
 */
const WHITESPACE = new Set(
  [
    0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x16_80, 0x20_00, 0x20_01, 0x20_02, 0x20_03, 0x20_04,
    0x20_05, 0x20_06, 0x20_07, 0x20_08, 0x20_09, 0x20_0a, 0x20_28, 0x20_29, 0x20_2f, 0x20_5f,
    0x30_00, 0xfe_ff,
  ].map((codePoint) => String.fromCodePoint(codePoint)),
);

/** The first run of non-whitespace characters in a line, or "" if there is none. */
const firstToken = (line: string): string => {
  let token = "";

  for (const char of line) {
    if (!WHITESPACE.has(char)) token += char;
    else if (token !== "") break;
  }
  return token;
};

/** A rule in punycode and lowercase, label by label (node:url, not production's). */
export const toAsciiRule = (rule: string): string =>
  rule
    .split(".")
    // Only non-ASCII labels need punycode; domainToASCII would read "0" as an IPv4 address.
    .map((label) => (/^[ -~]*$/.test(label) ? asciiLower(label) : domainToASCII(label)))
    .join(".");

/**
 * The rules of one section. "Each line is only read up to the first whitespace; entire lines can
 * also be commented using //" (publicsuffix/list wiki, Format).
 */
export const readSection = (psl: string, name: "ICANN" | "PRIVATE"): Array<string> => {
  const start = psl.indexOf(`// ===BEGIN ${name} DOMAINS===`);
  const end = psl.indexOf(`// ===END ${name} DOMAINS===`);

  return psl
    .slice(start, end)
    .split(/\r?\n/)
    .map((line) => firstToken(line))
    .filter((rule) => rule !== "" && !rule.startsWith("//"))
    .map((rule) => (rule.startsWith("!") ? `!${toAsciiRule(rule.slice(1))}` : toAsciiRule(rule)));
};

export const toRuleSet = (rules: Array<string>): RuleSet => {
  const set: RuleSet = {
    normal: new Set(),
    wildcardParents: new Set(),
    exceptions: new Set(),
    topLabels: new Set(),
    names: [],
    tails: new Set(),
  };

  for (const rule of rules) {
    const name = rule.replace(/^!/, "");
    const parts = name.split(".");

    set.topLabels.add(parts.at(-1)!);
    set.names.push(name);
    for (let k = 1; k <= parts.length; k++) set.tails.add(parts.slice(-k).join("."));
    if (rule.startsWith("!")) set.exceptions.add(name);
    else if (rule.startsWith("*.")) set.wildcardParents.add(rule.slice(2));
    else set.normal.add(rule);
  }

  return set;
};

/**
 * The publicsuffix.org algorithm: the number of labels in the prevailing rule's suffix, as the set
 * of lengths the contract allows. An exception rule prevails over every other match, but only under
 * a wildcard: the format defines it as "an exception to a previous wildcard rule" (decision by
 * Johannes Ewald, GitHub jhnns, 2026-12-19). When two exceptions match, the longest prevails, as in
 * publicsuffixlist, tldextract and Ruby's public_suffix (decision by Johannes Ewald, GitHub jhnns,
 * 2026-12-20). With no match, a top-level label from the list is a suffix of one label (the
 * algorithm's implicit "*" rule), and anything else has none.
 */
export const suffixLengths = (
  labels: Array<string>,
  rules: RuleSet,
  reached: Set<string> = new Set(),
): Array<number> => {
  const lower = labels.map((label) => hostLower(label));
  const tail = (k: number) => lower.slice(lower.length - k).join(".");
  const exceptions: Array<number> = [];
  let longest = 0;

  for (let k = 1; k <= lower.length; k++) {
    if (k >= 2 && rules.exceptions.has(tail(k)) && rules.wildcardParents.has(tail(k - 1))) {
      exceptions.push(k - 1);
    }
    const ruleMatch = rules.normal.has(tail(k));
    const wildcardMatch = k >= 2 && rules.wildcardParents.has(tail(k - 1));

    if (ruleMatch || wildcardMatch) longest = k;
    if (wildcardMatch) reached.add("wildcard");
    // A label that a wildcard covers but that also leads to deeper rules.
    if (wildcardMatch && !ruleMatch && rules.tails.has(tail(k))) reached.add("wildcard-path");
    if (!ruleMatch && !wildcardMatch && k >= 2 && rules.tails.has(tail(k))) {
      reached.add("path-only");
    }
  }
  const folded = (k: number) =>
    k > 0 && labels.slice(-k).some((label) => hostLower(label) !== asciiLower(label));
  if (exceptions.length > 0) {
    reached.add("exception");
    if (exceptions.length > 1) reached.add("nested-exceptions");
    // A rule below the exception matches too, yet the exception still prevails.
    if (longest > Math.max(...exceptions) + 1) reached.add("rule-below-exception");
    if (folded(Math.max(...exceptions))) reached.add("unicode-fold");
    return [Math.max(...exceptions)];
  }
  if (longest === 0 && rules.topLabels.has(lower.at(-1)!)) {
    reached.add("implicit-tld");
    return [1];
  }
  if (folded(longest)) reached.add("unicode-fold");
  return [longest];
};
