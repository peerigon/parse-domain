import {
  PUBLIC_SUFFIX_MARKER_ICANN_END,
  PUBLIC_SUFFIX_MARKER_ICANN_START,
  PUBLIC_SUFFIX_MARKER_PRIVATE_END,
  PUBLIC_SUFFIX_MARKER_PRIVATE_START,
} from "../config.js";
import { toASCII } from "../punycode.js";
import { createTrieFromList } from "../trie/create-trie.js";
import type { TrieRootNode } from "../trie/nodes.js";

const matchNewline = /\r?\n/u;
const matchComment = /^\s*\/\//u;
const matchWhitespace = /^\s*$/u;

const extractByMarkers = (listContent: string, startMarker: string, endMarker: string) => {
  const start = listContent.indexOf(startMarker);

  if (start === -1) {
    throw new Error(`Missing start marker ${startMarker} in public suffix list`);
  }

  const end = listContent.indexOf(endMarker);

  if (end === -1) {
    throw new Error(`Missing end marker ${endMarker} in public suffix list`);
  }

  return listContent.slice(start, end);
};

// "Each line is only read up to the first whitespace" (publicsuffix/list wiki, Format)
// Leading whitespace is skipped instead of reading an empty rule.
const firstToken = (line: string) => line.trimStart().split(/\s/, 1)[0]!;

const containsRule = (line: string) => !matchComment.test(line) && !matchWhitespace.test(line);

const parsePsl = (listContent: string) => {
  return {
    icann: extractByMarkers(
      listContent,
      PUBLIC_SUFFIX_MARKER_ICANN_START,
      PUBLIC_SUFFIX_MARKER_ICANN_END,
    )
      .split(matchNewline)
      .filter((line) => containsRule(line))
      .map((line) => toASCII(firstToken(line))),
    private: extractByMarkers(
      listContent,
      PUBLIC_SUFFIX_MARKER_PRIVATE_START,
      PUBLIC_SUFFIX_MARKER_PRIVATE_END,
    )
      .split(matchNewline)
      .filter((line) => containsRule(line))
      .map((line) => toASCII(firstToken(line))),
  };
};

export const buildTries = (psl: string): { icannTrie: TrieRootNode; privateTrie: TrieRootNode } => {
  const parsedPsl = parsePsl(psl);
  const icannTrie = createTrieFromList(parsedPsl.icann);
  const privateTrie = createTrieFromList(parsedPsl.private);

  return {
    icannTrie,
    privateTrie,
  };
};
