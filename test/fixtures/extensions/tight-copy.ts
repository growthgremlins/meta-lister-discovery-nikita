/**
 * The mode-tight fixture copy (directories 0755, files 0644, regular files only) lives with the release tools, which
 * write the keyed Store tree the same way; see ops/release/tree-copy.ts.
 */
export { copyTreeWithModes } from '../../../ops/release/tree-copy.js';
