import { test } from 'node:test';
import assert from 'node:assert/strict';
import { operatorLogin, viewerLogin } from '../scripts/viewer.mjs';
import { build } from '../scripts/followup.mjs';

const ghSays = (login, calls = []) => (args) => {
  calls.push(args);
  return { status: login ? 0 : 1, stdout: login ? `${login}\n` : '', stderr: '' };
};

test('HUD_OPERATOR, when set, is the operator, and gh is not asked', () => {
  const calls = [];
  assert.equal(viewerLogin({ env: { HUD_OPERATOR: 'octo-cat' }, gh: ghSays('some-app[bot]', calls) }), 'octo-cat');
  assert.deepEqual(calls, []);
});

test("unset, the operator is the token's own login, or null when gh cannot say", () => {
  const calls = [];
  assert.equal(viewerLogin({ env: {}, gh: ghSays('octo-cat', calls) }), 'octo-cat');
  assert.deepEqual(calls, [['api', 'user', '--jq', '.login']]);
  assert.equal(viewerLogin({ env: {}, gh: ghSays(null) }), null);
});

test('a HUD_OPERATOR that is not a GitHub login is refused, not ignored', () => {
  assert.equal(operatorLogin({}), null);
  for (const bad of ['octo cat', '-octo', 'a--b', 'octo/cat']) assert.throws(() => operatorLogin({ HUD_OPERATOR: bad }), /is not a GitHub login/, bad);
});

test("a follow-up's 'me' is the operator, not the token's viewer", () => {
  const had = Object.hasOwn(process.env, 'HUD_OPERATOR');
  const old = process.env.HUD_OPERATOR;
  process.env.HUD_OPERATOR = 'octo-cat';
  try {
    const data = { viewer: { login: 'some-app[bot]' }, repository: { pullRequest: { number: 1, headRefOid: 'abc', author: { login: 'author-1', __typename: 'User' }, reviews: { nodes: [{ author: { login: 'octo-cat', __typename: 'User' }, state: 'COMMENTED', body: 'x', submittedAt: '2026-12-01T00:00:00Z', commit: { oid: 'abc' }, comments: { nodes: [] } }, { author: { login: 'given-login', __typename: 'User' }, state: 'COMMENTED', body: 'y', submittedAt: '2026-12-01T00:00:00Z', commit: { oid: 'abc' }, comments: { nodes: [] } }] }, comments: { nodes: [] }, reviewThreads: { nodes: [] }, timelineItems: { nodes: [] }, userContentEdits: { nodes: [] } } } };
    assert.equal(build(data).viewer, 'octo-cat');
    assert.equal(build(data, { viewer: 'given-login' }).viewer, 'given-login', 'an explicit --viewer still wins');
  } finally {
    if (had) process.env.HUD_OPERATOR = old;
    else delete process.env.HUD_OPERATOR;
  }
});
