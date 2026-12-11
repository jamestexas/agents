import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { resolvePinned, pinContext } from '../scripts/pinned.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pinned = path.join(here, '..', 'scripts', 'pinned.mjs');

// A repo with main, a PR branch of three commits, and a commit the PR never had.
function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-pin-'));
  const git = (...a) => {
    const r = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: process.env.GIT_COMMITTER_DATE ?? '' } });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  };
  const commit = (file, text, msg, date) => {
    fs.writeFileSync(path.join(dir, file), text);
    git('add', file);
    spawnSync('git', ['-C', dir, 'commit', '-qm', msg], { env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } });
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t'); git('config', 'user.name', 't'); git('config', 'commit.gpgsign', 'false');
  const base = commit('a.txt', 'base\n', 'base', '2026-01-01T00:00:00Z');
  git('checkout', '-qb', 'pr');
  const c1 = commit('a.txt', 'one\n', 'c1', '2026-01-02T00:00:00Z');
  const c2 = commit('a.txt', 'two\n', 'c2', '2026-01-03T00:00:00Z');
  const c3 = commit('a.txt', 'three\n', 'c3', '2026-01-04T00:00:00Z');
  git('checkout', '-q', 'main');
  git('checkout', '-qb', 'other');
  const stranger = commit('b.txt', 'x\n', 'not in the PR', '2026-01-05T00:00:00Z');
  git('checkout', '-q', 'main');
  return { dir, base, c1, c2, c3, stranger };
}

test('a commit of the PR resolves, by full sha or unique prefix, with the next commit as the cutoff', () => {
  const r = repo();
  const full = resolvePinned({ repoDir: r.dir, at: r.c1, live: 'pr', base: 'main', pushes: [] });
  assert.equal(full.ok, true, full.reason);
  assert.equal(full.sha, r.c1);
  assert.equal(full.how, 'ancestor');
  assert.equal(full.cutoff, '2026-01-03T00:00:00Z');
  assert.match(full.cutoff_basis, /next commit/);
  const prefix = resolvePinned({ repoDir: r.dir, at: r.c2.slice(0, 10), live: 'pr', base: 'main', pushes: [] });
  assert.equal(prefix.ok, true, prefix.reason);
  assert.equal(prefix.sha, r.c2);
});

test('the current head resolves with no cutoff', () => {
  const r = repo();
  const p = resolvePinned({ repoDir: r.dir, at: r.c3, live: 'pr', base: 'main', pushes: [] });
  assert.equal(p.ok, true, p.reason);
  assert.equal(p.cutoff, null);
  assert.equal(p.how, 'current');
});

test('a sha the PR never had, a base commit, or an unknown sha is refused with a reason', () => {
  const r = repo();
  const stranger = resolvePinned({ repoDir: r.dir, at: r.stranger, live: 'pr', base: 'main', pushes: [] });
  assert.equal(stranger.ok, false);
  assert.match(stranger.reason, /not a commit of this pull request/);
  const base = resolvePinned({ repoDir: r.dir, at: r.base, live: 'pr', base: 'main', pushes: [] });
  assert.equal(base.ok, false);
  assert.match(base.reason, /base branch/);
  const unknown = resolvePinned({ repoDir: r.dir, at: 'f'.repeat(40), live: 'pr', base: 'main', pushes: [] });
  assert.equal(unknown.ok, false);
  assert.match(unknown.reason, /no commit/);
});

test('a head that a force-push replaced resolves from the push record, with the push as the cutoff', () => {
  const r = repo();
  const pushes = [{ before: r.stranger, after: r.c3, at: '2026-01-06T12:00:00Z' }];
  const p = resolvePinned({ repoDir: r.dir, at: r.stranger, live: 'pr', base: 'main', pushes });
  assert.equal(p.ok, true, p.reason);
  assert.equal(p.how, 'force-pushed');
  assert.equal(p.cutoff, '2026-01-06T12:00:00Z');
});

test('the CLI prints the resolution as JSON and exits 1 on a refusal', () => {
  const r = repo();
  const ok = spawnSync(process.execPath, [pinned, 'resolve', '--repo-dir', r.dir, '--at', r.c1, '--live', 'pr', '--base', 'main'], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).sha, r.c1);
  const bad = spawnSync(process.execPath, [pinned, 'resolve', '--repo-dir', r.dir, '--at', r.stranger, '--live', 'pr', '--base', 'main'], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /not a commit of this pull request/);
});

const context = () => ({
  schema: 'pr-context/v1',
  pr: { title: 't', body: 'b', files: [{ path: 'a.txt' }], additions: 1, deletions: 1, changed_files: 1 },
  claims: { status: 'ok', reason: '', items: [] },
  reviews: { status: 'ok', reason: '', items: [
    { kind: 'review', author: 'early', at: '2026-01-02T05:00:00Z', commit: 'c1', state: 'COMMENTED', is_bot: false },
    { kind: 'review', author: 'late', at: '2026-01-05T05:00:00Z', commit: 'c3', state: 'APPROVED', is_bot: false },
  ] },
  threads: { status: 'ok', reason: '', items: [
    { id: 't1', resolved: true, state: 'resolved', is_bot: false, comments: [{ author: 'early', at: '2026-01-02T06:00:00Z' }, { author: 'x', at: '2026-01-05T00:00:00Z' }] },
    { id: 't2', resolved: false, state: 'unresolved', is_bot: false, comments: [{ author: 'late', at: '2026-01-05T06:00:00Z' }] },
  ] },
  bot_findings: { status: 'ok', reason: '', items: [{ author: 'bot', at: '2026-01-05T07:00:00Z' }] },
  linked_tickets: { status: 'empty', reason: '', items: [] },
  similar_prs: { status: 'skipped', reason: '', items: [] },
});

test('pinContext keeps only what was said by the cutoff, and marks live-only fields', () => {
  const out = pinContext(context(), { sha: 'c1', cutoff: '2026-01-03T00:00:00Z', cutoff_basis: 'next commit' });
  assert.deepEqual(out.reviews.items.map((x) => x.author), ['early']);
  assert.deepEqual(out.threads.items.map((x) => x.id), ['t1']);
  assert.equal(out.threads.items[0].comments.length, 1);
  // resolution is today's state, not the state at the pinned head
  assert.equal(out.threads.items[0].resolved, null);
  assert.equal(out.bot_findings.status, 'empty');
  assert.equal(out.pr.files, undefined);
  assert.equal(out.pinned.sha, 'c1');
  assert.ok(out.pinned.live_only.includes('pr.body'));
});

test('pinContext with no cutoff keeps every item', () => {
  const out = pinContext(context(), { sha: 'c3', cutoff: null, cutoff_basis: 'the current head' });
  assert.equal(out.reviews.items.length, 2);
  assert.equal(out.threads.items.length, 2);
});

test("with the PR's commit list, a commit merged into the base still resolves; one not in the list is refused", () => {
  const r = repo();
  spawnSync('git', ['-C', r.dir, 'merge', '-q', '--no-ff', '--no-edit', 'pr'], { env: { ...process.env, GIT_COMMITTER_DATE: '2026-01-07T00:00:00Z' } });
  const commits = [{ oid: r.c1, at: '2026-01-02T00:00:00Z' }, { oid: r.c2, at: '2026-01-03T00:00:00Z' }, { oid: r.c3, at: '2026-01-04T00:00:00Z' }];
  const p = resolvePinned({ repoDir: r.dir, at: r.c2, live: 'pr', base: 'main', commits });
  assert.equal(p.ok, true, p.reason);
  assert.equal(p.cutoff, '2026-01-04T00:00:00Z');
  const base = resolvePinned({ repoDir: r.dir, at: r.base, live: 'pr', base: 'main', commits });
  assert.equal(base.ok, false);
  assert.match(base.reason, /not a commit of this pull request/);
});

// Body and title as of the pinned head. GitHub's userContentEdits list each
// saved version's full text (newest first); RENAMED_TITLE_EVENTs carry the
// title before each rename.
const history = (over = {}) => ({
  commits: [], pushes: [],
  body: 'today: the rollback caveat the review asked for',
  title: 'today title',
  body_edits: { total: 2, items: [
    { at: '2026-01-04T00:00:00Z', text: 'today: the rollback caveat the review asked for' },
    { at: '2026-01-01T00:00:00Z', text: 'as opened' },
  ] },
  renames: { total: 0, items: [] },
  ...over,
});
const pin = { sha: 'c1', cutoff: '2026-01-03T00:00:00Z', cutoff_basis: 'next commit' };

test('a body edited after the cutoff is served as it was at the cutoff', () => {
  const out = pinContext(context(), pin, history());
  assert.equal(out.pr.body, 'as opened');
  assert.equal(out.pinned.fields['pr.body'], 'reconstructed');
  assert.ok(!out.pinned.live_only.includes('pr.body'));
});

test('a body never edited is the original', () => {
  const out = pinContext(context(), pin, history({ body: 'only version', body_edits: { total: 0, items: [] } }));
  assert.equal(out.pr.body, 'only version');
  assert.equal(out.pinned.fields['pr.body'], 'original');
});

test('a body whose version at the cutoff is unknown is withheld, never served as today', () => {
  // every saved version is newer than the cutoff and the list is truncated
  const out = pinContext(context(), pin, history({ body_edits: { total: 150, items: [{ at: '2026-01-04T00:00:00Z', text: 'today' }] } }));
  assert.equal(out.pr.body, null);
  assert.match(out.pr.body_note, /unavailable at pinned head/);
  assert.equal(out.pinned.fields['pr.body'], 'withheld');
  assert.ok(out.pinned.live_only.includes('pr.body'));
  // no history at all: withheld too
  const none = pinContext(context(), pin, null);
  assert.equal(none.pr.body, null);
  assert.equal(none.pr.title, null);
});

test('a truncated history still serves a version it holds at the cutoff', () => {
  // missing versions are older than every fetched one, so the newest fetched
  // version at or before the cutoff is still the right one
  const out = pinContext(context(), pin, history({ body_edits: { total: 150, items: [
    { at: '2026-01-04T00:00:00Z', text: 'today' }, { at: '2026-01-02T00:00:00Z', text: 'at the cutoff' },
  ] } }));
  assert.equal(out.pr.body, 'at the cutoff');
});

test('a title renamed after the cutoff is the title it had before the rename', () => {
  const out = pinContext(context(), pin, history({ renames: { total: 2, items: [
    { at: '2026-01-05T00:00:00Z', previous: 'second', current: 'today title' },
    { at: '2026-01-04T00:00:00Z', previous: 'first', current: 'second' },
  ] } }));
  assert.equal(out.pr.title, 'first');
  assert.equal(out.pinned.fields['pr.title'], 'reconstructed');
});

test('fields a pinned run cannot rebuild are withheld from the readers', () => {
  const ctx = context();
  ctx.claims = { status: 'ok', reason: '', items: [{ text: 'from today\'s body' }] };
  ctx.linked_tickets = { status: 'ok', reason: '', items: [{ id: 'T-1' }] };
  const out = pinContext(ctx, pin, history());
  for (const k of ['claims', 'linked_tickets', 'similar_prs']) {
    assert.equal(out[k].status, 'unavailable');
    assert.deepEqual(out[k].items, []);
    assert.equal(out.pinned.fields[k], 'withheld');
    assert.ok(out.pinned.live_only.includes(k));
  }
});

test('a run at the current head keeps today\'s body, title and sections', () => {
  const ctx = context();
  ctx.linked_tickets = { status: 'ok', reason: '', items: [{ id: 'T-1' }] };
  const out = pinContext(ctx, { sha: 'c3', cutoff: null, cutoff_basis: 'the current head' }, history());
  assert.equal(out.pr.body, 'b');
  assert.equal(out.pr.title, 't');
  assert.equal(out.linked_tickets.items.length, 1);
  assert.deepEqual(out.pinned.live_only, []);
});
