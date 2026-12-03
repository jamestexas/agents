// A stand-in for api.github.com, injected into pr-context as its `fetch`.
// It serves the canned PRs in fake-pr.mjs, pages every GraphQL connection the
// way GitHub does (`first`, `after`, `pageInfo`), and records each request.
//
//   fail   set of calls to fail: pr_view, threads, history, pr_list,
//          search:<keyword>, issue:<owner/repo#N>
//   log    array each request is pushed to: {method, url, headers, query, variables}

const API = "https://api.github.com";

const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** One page of `arr` as a GraphQL connection, for `first`/`after`. */
function page(arr, first, after) {
  if (!(first > 0 && first <= 100)) throw new Error(`fake github: first must be 1..100, got ${first}`);
  const start = after ? Number(after) : 0;
  const nodes = arr.slice(start, start + first);
  const end = start + nodes.length;
  return { nodes, pageInfo: { hasNextPage: end < arr.length, endCursor: end < arr.length ? String(end) : null } };
}

/** `name(first:N[,after:$var])` in a query: the page size, and the cursor variable if any. */
function args(query, name, variables) {
  const m = new RegExp(`\\b${name}\\(first:\\s*(\\$?\\w+)(?:\\s*,\\s*after:\\s*\\$(\\w+))?`).exec(query);
  if (!m) return null;
  const first = m[1].startsWith("$") ? variables[m[1].slice(1)] : Number(m[1]);
  return { first, after: m[2] ? variables[m[2]] : null };
}

const CONNECTIONS = ["files", "reviews", "comments", "labels", "closingIssuesReferences"];

export function fakeGithub(data, { fail = new Set(), log = [] } = {}) {
  const meta = data.meta;
  const threads = data.threads?.data?.repository?.pullRequest?.reviewThreads?.nodes ?? [];
  const threadComments = (t) => t.comments?.nodes ?? [];

  function graphql(query, variables) {
    if (/\bmutation\b/.test(query)) return json(400, { message: "fake github: refusing a mutation" });

    if (/\bnode\(id:/.test(query)) {
      const t = threads.find((x) => x.id === variables.id);
      const a = args(query, "comments", variables);
      return json(200, { data: { node: { comments: page(threadComments(t), a.first, a.after) } } });
    }
    if (query.includes("reviewThreads(")) {
      if (fail.has("threads")) return json(502, { message: "Bad Gateway" });
      const a = args(query, "reviewThreads", variables);
      const p = page(threads, a.first, a.after);
      const c = args(query.slice(query.indexOf("reviewThreads(") + 14), "comments", variables);
      const nodes = p.nodes.map((t) => ({ ...t, comments: page(threadComments(t), c.first, null) }));
      return json(200, { data: { repository: { pullRequest: { reviewThreads: { ...p, nodes } } } } });
    }
    if (query.includes("history(")) {
      if (fail.has("history")) return json(502, { message: "Bad Gateway" });
      return json(200, data.history);
    }
    if (/\bsearch\(/.test(query)) {
      const q = variables.q ?? "";
      if (q.includes(" author:")) {
        if (fail.has("pr_list")) return json(502, { message: "Bad Gateway" });
        return json(200, { data: { search: { nodes: (data.pr_list ?? []).slice(0, variables.first) } } });
      }
      const kw = q.split(" ").pop();
      if (fail.has(`search:${kw}`)) return json(422, { message: "Validation Failed" });
      return json(200, { data: { search: { nodes: (data.search?.[kw] ?? []).slice(0, variables.first) } } });
    }
    if (query.includes("pullRequest(number:")) {
      if (fail.has("pr_view")) {
        return json(200, {
          data: { repository: { pullRequest: null } },
          errors: [{ type: "NOT_FOUND", message: `Could not resolve to a PullRequest with the number of ${variables.number}.` }],
        });
      }
      const pr = {};
      const scalars = ["number", "title", "state", "isDraft", "baseRefName", "headRefName", "createdAt", "updatedAt", "url", "additions", "deletions", "changedFiles", "body"];
      for (const k of scalars) if (new RegExp(`\\b${k}\\b`).test(query)) pr[k] = meta[k];
      pr.author = meta.author;
      for (const name of CONNECTIONS) {
        const a = args(query, name, variables);
        if (a) pr[name] = page(meta[name] ?? [], a.first, a.after);
      }
      return json(200, { data: { repository: { pullRequest: pr } } });
    }
    return json(400, { message: `fake github: no canned answer for ${query.slice(0, 60)}` });
  }

  return async function fetch(url, init = {}) {
    const method = init.method ?? "GET";
    const headers = Object.fromEntries(new Headers(init.headers ?? {}).entries());
    const entry = { method, url: String(url), headers };
    log.push(entry);
    if (String(url) === `${API}/graphql`) {
      if (method !== "POST") return json(405, { message: "graphql is POST-only" });
      const { query, variables } = JSON.parse(init.body);
      Object.assign(entry, { query, variables });
      return graphql(query, variables ?? {});
    }
    if (method !== "GET") return json(405, { message: `fake github: ${method} is not a read` });
    const m = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(String(url));
    if (m) {
      const key = `${m[1]}#${m[2]}`;
      if (fail.has(`issue:${key}`) || !data.issues?.[key]) return json(404, { message: "Not Found" });
      return json(200, data.issues[key]);
    }
    return json(404, { message: `fake github: unhandled ${method} ${url}` });
  };
}
