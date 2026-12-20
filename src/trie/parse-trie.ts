import * as characters from "./characters.js";
import {
  createOrGetChild,
  createRootNode,
  NODE_TYPE_ROOT,
  type TrieNode,
  type TrieRootNode,
} from "./nodes.js";

export const parseTrie = (serializedTrie: string): TrieRootNode => {
  const rootNode = createRootNode();
  let domain = "";
  let parentNode: TrieNode = rootNode;
  // Type assertion necessary here due to a TypeScript unsoundness
  // https://github.com/microsoft/TypeScript/issues/9998#issuecomment-235963457
  let node = rootNode as TrieNode;

  const addDomain = () => {
    // Closing several levels at once ("<<") leaves no label in between.
    if (domain === "") return;
    const isRule = !domain.startsWith(characters.NOT_A_RULE);

    node = createOrGetChild(
      parentNode,
      isRule ? domain : domain.slice(characters.NOT_A_RULE.length),
      isRule,
    );
    domain = "";
  };

  for (let i = 0; i < serializedTrie.length; i++) {
    const char = serializedTrie.charAt(i);

    switch (char) {
      case characters.SAME: {
        addDomain();
        continue;
      }
      case characters.DOWN: {
        addDomain();
        parentNode = node;
        continue;
      }
      case characters.RESET: {
        addDomain();
        parentNode = rootNode;
        continue;
      }
      case characters.UP: {
        if (parentNode.type === NODE_TYPE_ROOT) {
          throw new Error(
            `Error in serialized trie at position ${i}: Cannot go up, current parent node is already root`,
          );
        }
        addDomain();
        parentNode = parentNode.parent;
        continue;
      }
    }
    domain += char;
  }

  addDomain();

  return rootNode;
};
