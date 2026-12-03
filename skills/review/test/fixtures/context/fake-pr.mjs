// Canned `gh` answers for pr-context tests (served by fixtures/fake-gh/gh).
// Synthetic content throughout; no real PR text.

const BODY = [
  "## Why",
  "",
  "The blob host needs signed tokens before egress can be metered on delivered bytes.",
  "Fixes #42, follows #41 and other/repo#7, tracked in https://linear.app/acme/issue/CUS-2066/blob-gate.",
  "",
  "- [x] tokens expire after one hour",
  "- [ ] rotation",
  "",
  "```go",
  "// this code line has more than four words in it",
  "```",
  "<!-- a reviewer note that spans",
  "two lines and is not a claim -->",
  "UTF-8 names and SHA-256 digests are not tickets, but CUS-2152 is one.",
  "| col | col |",
  "---",
  "Short line.",
  "",
].join("\n");

const thread = (id, over = {}) => ({
  id,
  isResolved: false,
  isOutdated: false,
  path: "registry/blob.go",
  line: 10,
  originalLine: 10,
  comments: { nodes: [] },
  ...over,
});
const comment = (login, body, at, type = "User") => ({
  author: { login, __typename: type },
  body,
  createdAt: at,
  url: `https://github.com/acme/repo/pull/100#discussion_${at.replace(/\D/g, "")}`,
});

/** A PR with a bit of everything: the parity fixture against the old script. */
export function typicalPr() {
  return {
    repo: "acme/repo",
    meta: {
      number: 100,
      title: "feat(registry): blob token signing for egress REP-931",
      author: { login: "dev-one" },
      state: "OPEN",
      isDraft: false,
      baseRefName: "main",
      headRefName: "dev-one/cus-2152-blob-token",
      createdAt: "2026-11-01T10:00:00Z",
      updatedAt: "2026-11-02T10:00:00Z",
      url: "https://github.com/acme/repo/pull/100",
      additions: 120,
      deletions: 8,
      changedFiles: 4,
      files: [
        { path: "registry/blob.go", additions: 60, deletions: 2, changeType: "MODIFIED" },
        { path: "registry/blob_test.go", additions: 40, deletions: 0, changeType: "ADDED" },
        { path: "docs/blob.md", additions: 15, deletions: 6, changeType: "MODIFIED" },
        { path: "go.mod", additions: 5, deletions: 0, changeType: "MODIFIED" },
      ],
      labels: [{ name: "registry" }, { name: "egress" }],
      body: BODY,
      closingIssuesReferences: [{ number: 42, repository: { name: "repo", owner: { login: "acme" } } }],
      reviews: [
        { author: { login: "reviewer-two" }, state: "APPROVED", submittedAt: "2026-11-02T09:00:00Z", body: "lgtm" },
        { author: { login: "coderabbitai" }, state: "COMMENTED", submittedAt: "2026-11-01T11:00:00Z", body: "Walkthrough: two files" },
      ],
      comments: [
        { author: { login: "github-actions" }, createdAt: "2026-11-01T10:05:00Z", url: "https://github.com/acme/repo/pull/100#issuecomment-1", body: "plan: 1 to add" },
        { author: null, createdAt: "2026-11-01T12:00:00Z", body: "from a deleted account" },
      ],
    },
    threads: {
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [
                thread("T1", {
                  comments: {
                    nodes: [
                      comment("reviewer-two", "does this expire?", "2026-11-01T13:00:00Z"),
                      comment("dev-one", "yes, one hour", "2026-11-01T14:00:00Z"),
                    ],
                  },
                }),
                thread("T2", {
                  isResolved: true,
                  isOutdated: true,
                  line: null,
                  originalLine: 33,
                  path: "docs/blob.md",
                  comments: { nodes: [comment("review-bot", "**low** typo", "2026-11-01T11:30:00Z", "Bot")] },
                }),
                thread("T3", {
                  path: "go.mod",
                  comments: { nodes: [comment("copilot-pull-request-reviewer", "pin this", "2026-11-01T11:45:00Z")] },
                }),
              ],
            },
          },
        },
      },
    },
    history: {
      data: {
        repository: {
          defaultBranchRef: {
            target: {
              f0: { nodes: [{ associatedPullRequests: { nodes: [{ number: 90, title: "blob host", url: "https://github.com/acme/repo/pull/90", state: "MERGED" }] } }] },
              f1: { nodes: [{ associatedPullRequests: { nodes: [{ number: 90, title: "blob host", url: "https://github.com/acme/repo/pull/90", state: "MERGED" }] } }] },
              f2: { nodes: [{ associatedPullRequests: { nodes: [{ number: 80, title: "docs pass", url: "https://github.com/acme/repo/pull/80", state: "CLOSED" }, { number: 100, title: "self", url: "https://github.com/acme/repo/pull/100", state: "OPEN" }] } }] },
            },
          },
        },
      },
    },
    issues: {
      "acme/repo#42": {
        html_url: "https://github.com/acme/repo/issues/42",
        title: "Sign blob tokens",
        state: "open",
        labels: [{ name: "egress" }],
        body: "Context.\n\n## Acceptance criteria\n\n- tokens are signed\n- tokens expire\n\n## Notes\n\nnot this\n",
      },
      "acme/repo#41": {
        html_url: "https://github.com/acme/repo/issues/41",
        title: "Blob host",
        state: "closed",
        labels: [],
        body: "Work:\n- [x] host\n- [ ] gate\n",
      },
    },
    pr_list: [
      { number: 100, title: "self", url: "https://github.com/acme/repo/pull/100", state: "OPEN" },
      { number: 90, title: "blob host", url: "https://github.com/acme/repo/pull/90", state: "MERGED" },
      { number: 70, title: "older", url: "https://github.com/acme/repo/pull/70", state: "MERGED" },
    ],
    search: {
      blob: [{ number: 90, title: "blob host", url: "https://github.com/acme/repo/pull/90", state: "MERGED" }],
      token: [],
    },
  };
}

/**
 * A PR whose review threads alone are several MiB of JSON, the shape that
 * broke the shell version: Linux refuses any single argv string over 128 KiB
 * (MAX_ARG_STRLEN), and the old script passed every section to jq as one.
 * 100 threads of 50 comments is the most the thread query returns.
 */
export function largePr() {
  const pr = typicalPr();
  const filler = "This is a long synthetic review comment about the change. ".repeat(10);
  const nodes = [];
  for (let t = 0; t < 100; t++) {
    const comments = [];
    for (let c = 0; c < 50; c++) {
      const at = new Date(Date.UTC(2026, 10, 1, 0, t, c)).toISOString().replace(".000", "");
      comments.push(comment(c % 2 ? "dev-one" : "review-bot", `${t}/${c} ${filler}`, at, c % 2 ? "User" : "Bot"));
    }
    nodes.push(thread(`T${t}`, { path: `pkg/file${t}.go`, line: t + 1, comments: { nodes: comments } }));
  }
  pr.threads.data.repository.pullRequest.reviewThreads.nodes = nodes;
  return pr;
}
