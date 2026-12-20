import type { Label } from "../parse-domain.js";
import * as characters from "./characters.js";
import { NODE_TYPE_ROOT, type TrieNode } from "./nodes.js";

/**
 * The public suffix of the labels by the rules in all given tries together, as if they were one
 * list: the publicsuffix.org algorithm runs over the whole list, so an exception in one trie also
 * applies to the rules of another.
 */
export const lookUpTldsInTrie = (labels: Array<Label>, ...tries: Array<TrieNode>): Array<Label> => {
  const labelsToCheck = [...labels];
  const tlds: Array<Label> = [];
  // The nodes of all tries at the current label, walked together like one merged trie.
  let nodes = tries;
  // Only labels up to the last node that actually ends a rule are part of the public suffix.
  let ruleLength = 0;
  // An exception prevails over every rule; of two exceptions, the longest (most specific) one.
  let exceptionLength = -1;

  while (labelsToCheck.length > 0) {
    const label = labelsToCheck.pop()!;
    const labelLowerCase = label.toLowerCase();

    const hasWildcard = nodes.some((node) => node.children.has(characters.WILDCARD));

    if (
      hasWildcard &&
      nodes.some((node) => node.children.has(characters.EXCEPTION + labelLowerCase))
    ) {
      // The exception rule makes the parent the public suffix, even if it is not a rule itself.
      // Deeper rules may still hold a longer exception, so the walk goes on.
      exceptionLength = tlds.length;
    }

    // Explicit children are more specific than a wildcard (e.g. *.mtls.run.app vs. *.run.app),
    // so they must win. The wildcard node has no children, so falling back to it never loses labels.
    const childrenOf = (key: string) => nodes.flatMap((node) => node.children.get(key) ?? []);
    const explicit = childrenOf(labelLowerCase);
    const next = explicit.length > 0 ? explicit : childrenOf(characters.WILDCARD);

    if (next.length === 0) {
      break;
    }
    const parents = nodes;
    nodes = next;

    tlds.unshift(label);
    // A node is also a public suffix if a wildcard rule matches it (*.run.app matches mtls.run.app)
    // or if it is a top-level label from the list: the PSL's implicit "*" rule makes it a suffix
    // even without an explicit rule (e.g. za, or ck via *.ck).
    if (
      next.some((node) => node.isRule) ||
      parents.some(
        (parent) =>
          parent.type === NODE_TYPE_ROOT ||
          parent.children.get(characters.WILDCARD)?.isRule === true,
      )
    ) {
      ruleLength = tlds.length;
    }
  }

  const suffixLength = exceptionLength === -1 ? ruleLength : exceptionLength;

  return tlds.slice(tlds.length - suffixLength);
};
