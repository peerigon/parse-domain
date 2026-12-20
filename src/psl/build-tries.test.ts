import { describe, expect, test } from "vitest";

import {
  PUBLIC_SUFFIX_MARKER_ICANN_END,
  PUBLIC_SUFFIX_MARKER_ICANN_START,
  PUBLIC_SUFFIX_MARKER_PRIVATE_END,
  PUBLIC_SUFFIX_MARKER_PRIVATE_START,
} from "../config.js";
import { toASCII } from "../punycode.js";
import { lookUpTldsInTrie } from "../trie/look-up.js";
import { buildTries } from "./build-tries.js";

describe("buildTries()", () => {
  test("normalizes rules (to punycode, to lower case)", () => {
    const exampleDomain1 = "大分";
    const exampleDomain2 = "ÄäÜü";

    const listContent = [
      PUBLIC_SUFFIX_MARKER_ICANN_START,
      exampleDomain1,
      PUBLIC_SUFFIX_MARKER_ICANN_END,
      PUBLIC_SUFFIX_MARKER_PRIVATE_START,
      exampleDomain2,
      PUBLIC_SUFFIX_MARKER_PRIVATE_END,
    ].join("\n");

    const { icannTrie, privateTrie } = buildTries(listContent);

    expect(icannTrie.children.has(toASCII(exampleDomain1))).toBe(true);
    expect(privateTrie.children.has(toASCII(exampleDomain2))).toBe(true);
  });

  test("reads each rule line only up to the first whitespace", () => {
    const listContent = [
      PUBLIC_SUFFIX_MARKER_ICANN_START,
      "com // trailing comment",
      "\tnet",
      PUBLIC_SUFFIX_MARKER_ICANN_END,
      PUBLIC_SUFFIX_MARKER_PRIVATE_START,
      "  example.org",
      PUBLIC_SUFFIX_MARKER_PRIVATE_END,
    ].join("\n");

    const { icannTrie, privateTrie } = buildTries(listContent);

    expect(new Set(icannTrie.children.keys())).toEqual(new Set(["com", "net"]));
    expect(new Set(privateTrie.children.keys())).toEqual(new Set(["org"]));
    expect(new Set(privateTrie.children.get("org")!.children.keys())).toEqual(new Set(["example"]));
  });

  test("keeps the exception mark of internationalized exception rules", () => {
    const listContent = [
      PUBLIC_SUFFIX_MARKER_ICANN_START,
      "*.example",
      "!ä.example",
      PUBLIC_SUFFIX_MARKER_ICANN_END,
      PUBLIC_SUFFIX_MARKER_PRIVATE_START,
      PUBLIC_SUFFIX_MARKER_PRIVATE_END,
    ].join("\n");

    const { icannTrie } = buildTries(listContent);

    expect(lookUpTldsInTrie([toASCII("ä"), "example"], icannTrie)).toEqual(["example"]);
  });

  test("throws when the ICANN start marker is missing", () => {
    const listContent = [""].join("\n");

    expect(() => buildTries(listContent)).toThrow(
      `Missing start marker ${PUBLIC_SUFFIX_MARKER_ICANN_START} in public suffix list`,
    );
  });

  test("throws when the ICANN end marker is missing", () => {
    const listContent = [PUBLIC_SUFFIX_MARKER_ICANN_START].join("\n");

    expect(() => buildTries(listContent)).toThrow(
      `Missing end marker ${PUBLIC_SUFFIX_MARKER_ICANN_END} in public suffix list`,
    );
  });

  test("throws when the PRIVATE start marker is missing", () => {
    const listContent = [PUBLIC_SUFFIX_MARKER_ICANN_START, PUBLIC_SUFFIX_MARKER_ICANN_END].join(
      "\n",
    );

    expect(() => buildTries(listContent)).toThrow(
      `Missing start marker ${PUBLIC_SUFFIX_MARKER_PRIVATE_START} in public suffix list`,
    );
  });

  test("throws when the PRIVATE end marker is missing", () => {
    const listContent = [
      PUBLIC_SUFFIX_MARKER_ICANN_START,
      PUBLIC_SUFFIX_MARKER_ICANN_END,
      PUBLIC_SUFFIX_MARKER_PRIVATE_START,
    ].join("\n");

    expect(() => buildTries(listContent)).toThrow(
      `Missing end marker ${PUBLIC_SUFFIX_MARKER_PRIVATE_END} in public suffix list`,
    );
  });
});
