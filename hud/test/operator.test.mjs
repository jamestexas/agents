import { test } from "node:test";
import assert from "node:assert/strict";
import { asOperator, operator, withOperator } from "../operator.mjs";
import { graphql } from "../loops/github-prs.mjs";

const withEnv = async (value, fn) => {
  const had = Object.hasOwn(process.env, "HUD_OPERATOR");
  const old = process.env.HUD_OPERATOR;
  if (value === undefined) delete process.env.HUD_OPERATOR;
  else process.env.HUD_OPERATOR = value;
  try {
    return await fn();
  } finally {
    if (had) process.env.HUD_OPERATOR = old;
    else delete process.env.HUD_OPERATOR;
  }
};

test("HUD_OPERATOR unset changes nothing", () => {
  assert.equal(operator({}), null);
  const data = { viewer: { login: "some-app[bot]" } };
  assert.equal(asOperator(data, {}), data);
  assert.equal(withOperator("is:open review-requested:@me", {}), "is:open review-requested:@me");
});

test("HUD_OPERATOR names who viewer is, and what :@me means in a search", () => {
  const env = { HUD_OPERATOR: " octo-cat " };
  assert.equal(operator(env), "octo-cat");
  assert.deepEqual(asOperator({ viewer: { login: "some-app[bot]" }, search: { nodes: [] } }, env), { viewer: { login: "octo-cat" }, search: { nodes: [] } });
  assert.deepEqual(asOperator({ search: { nodes: [] } }, env), { search: { nodes: [] } }, "no viewer asked for, none added");
  assert.equal(withOperator("is:open review-requested:@me -author:@me (involves:@me)", env), "is:open review-requested:octo-cat -author:octo-cat (involves:octo-cat)");
  assert.equal(withOperator("is:open @meet in:title", env), "is:open @meet in:title", "only the :@me qualifier is rewritten");
});

test("a HUD_OPERATOR that is not a GitHub login is refused, never ignored", () => {
  for (const bad of ["octo cat", "-octo", "octo-", "a--b", "x".repeat(40), "octo/cat"]) {
    assert.throws(() => operator({ HUD_OPERATOR: bad }), /is not a GitHub login/, bad);
  }
});

test("every GraphQL answer the loop reads carries the operator as viewer", async () => {
  const call = async () => ({ status: 200, body: JSON.stringify({ data: { viewer: { login: "some-app[bot]" }, rateLimit: { cost: 1 } } }) });
  await withEnv("octo-cat", async () => {
    assert.equal((await graphql(["api", "graphql"], { call })).viewer.login, "octo-cat");
  });
  await withEnv(undefined, async () => {
    assert.equal((await graphql(["api", "graphql"], { call })).viewer.login, "some-app[bot]");
  });
});
