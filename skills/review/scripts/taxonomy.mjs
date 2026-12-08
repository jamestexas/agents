// The closed sets a review's machine-readable output draws from, so a reader
// of findings.json, dimensions.json or state.json (a HUD view, stats across
// reviews, a posting layer) can switch on a value instead of parsing prose.
// The dimensions are skills/pr-review/DIMENSIONS.md's eight.

export const DIMENSIONS = ['correctness', 'security', 'performance', 'code quality', 'testing', 'edge cases', 'breaking changes', 'documentation'];
export const SWEEP_RESULTS = ['FINDING', 'CLEAR', 'N/A', 'NOT ASSESSED'];
export const SHAPES = ['fix', 'migration', 'refactor', 'tooling-or-config', 'feature', 'infra', 'docs-only', 'test-only'];

/** Files, added and deleted lines of a unified diff. */
export function diffStat(patch) {
  let files = 0; let additions = 0; let deletions = 0;
  for (const l of String(patch ?? '').split('\n')) {
    if (l.startsWith('diff --git ')) files += 1;
    else if (l.startsWith('+') && !l.startsWith('+++ ')) additions += 1;
    else if (l.startsWith('-') && !l.startsWith('--- ')) deletions += 1;
  }
  return { files, additions, deletions };
}
