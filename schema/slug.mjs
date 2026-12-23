// Slug helpers re-exported from schema/contract.mjs (same rule as company-board/roads.py:
// [^a-z0-9]+ -> "-", trimmed, lowercase).
export { slugify, makeId as nodeId, splitId, isCanonicalId } from "./contract.mjs";
