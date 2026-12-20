// UP, SAME, DOWN should not be special regex characters in a character class.
export const UP = "<"; // one level up
export const SAME = ","; // same level
export const DOWN = ">"; // one level down
export const WILDCARD = "*"; // as defined by publicsuffix.org
export const NOT_A_RULE = "~"; // prefix for nodes that only exist as a path to deeper rules
export const EXCEPTION = "!"; // as defined by publicsuffix.org
