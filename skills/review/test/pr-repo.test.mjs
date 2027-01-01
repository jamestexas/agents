// A bare PR number means the PR of that number in the clone's own
// repository: its `upstream` remote, else `origin`.
//
// review-evidence.sh has read `--pr N` that way since before there was a
// driver, and no test held it to that. The first tests below do, and they
// pass on the script as it was. The rest is new: `review.mjs start N` reads a
// number by the same rule, and both ask scripts/pr-repo.sh for it, so one
// number cannot come to mean two repositories.
//
// Real git reads the remotes, and nothing is fetched: a remote here is only a
// name and a URL. A gh that refuses stands in for GitHub. Every child gets a
// HOME of its own and none of the caller's git configuration, and git looks
// no higher than the test's own directory for a repository, so a temporary
// directory that happens to sit inside a clone lends these tests no remote.
// Every clone's path has a space in it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SKILL = path.resolve(import.meta.dirname, '..');
const EV = path.join(SKILL, 'scripts/review-evidence.sh');
const HELPER = path.join(SKILL, 'scripts/pr-repo.sh');
const CLI = path.join(SKILL, 'scripts/review.mjs');
const HEAD = 'a'.repeat(40);
// The bash on the PATH, by its own account of where it is.
const BASH = spawnSync('bash', ['-c', 'printf %s "$BASH"'], { encoding: 'utf8' }).stdout;
if (!BASH?.startsWith('/')) throw new Error('these tests need bash on the PATH');

const UPSTREAM = 'https://github.com/acme/widget.git';
const ORIGIN = 'git@github.com:me/widget-fork.git';
const ELSEWHERE = 'https://github.com/elsewhere/other.git';

// What a remote's URL is cut to: a trailing .git goes, then everything up to
// the last two path segments. Each right-hand side is what review-evidence.sh
// answered for a clone whose upstream had that URL, before the rule moved.
// A URL the cut cannot shorten comes back whole.
const CUTS = [
  ['https://github.com/acme/widget.git', 'acme/widget'],
  ['https://github.com/acme/widget', 'acme/widget'],
  ['git@github.com:acme/widget.git', 'acme/widget'],
  ['git@github.com:acme/widget', 'acme/widget'],
  ['ssh://git@github.com/acme/widget.git', 'acme/widget'],
  ['ssh://git@github.com:2222/acme/widget.git', 'acme/widget'],
  ['git://github.com/acme/widget.git', 'acme/widget'],
  ['https://user:token@github.com/acme/widget.git', 'acme/widget'],
  ['https://github.example.com/enterprise/acme/widget.git', 'acme/widget'],
  ['https://github.com/Acme-Corp/Widget_2.0.git', 'Acme-Corp/Widget_2.0'],
  ['https://github.com/acme/widget.github.io', 'acme/widget.github.io'],
  ['https://github.com/acme/widget.github.io.git', 'acme/widget.github.io'],
  ['git@github.com:acme/widget.git.git', 'acme/widget.git'],
  ['file:///srv/git/acme/widget.git', 'acme/widget'],
  ['/srv/git/acme/widget.git', 'acme/widget'],
  ['/srv/git/acme/widget', 'acme/widget'],
  ['/tmp/x/gh/acme/widget', 'acme/widget'],
  ['../acme/widget', 'acme/widget'],
  ['acme/widget', 'acme/widget'],
  ['acme/widget.git', 'acme/widget'],
  [':a/b', 'a/b'],
  // more than two segments: the last two, whatever they are
  ['https://gitlab.com/group/sub/widget.git', 'sub/widget'],
  ['git@gitlab.com:group/sub/widget.git', 'sub/widget'],
  ['ssh://git@example.com/widget.git', 'git@example.com/widget'],
  ['https://git.sr.ht/~sircmpwn/scdoc', '~sircmpwn/scdoc'],
  ['https://github.com/a:b/widget', 'b/widget'],
  ['a:b/c:d/e', 'd/e'],
  ['https://github.com/acme/wid get', 'acme/wid get'],
  ['https://github.com/acme/widget?x=1', 'acme/widget?x=1'],
  ['https://github.com/acme/widget#frag', 'acme/widget#frag'],
  // nothing to cut to: the URL as it is
  ['widget', 'widget'],
  ['widget.git', 'widget'],
  ['host:widget', 'host:widget'],
  ['host:widget.git', 'host:widget'],
  ['https://github.com/acme/widget/', 'https://github.com/acme/widget/'],
  ['https://github.com/acme/widget.git/', 'https://github.com/acme/widget.git/'],
  ['https://github.com/acme/.git', 'https://github.com/acme/'],
  ['C:\\src\\acme\\widget', 'C:\\src\\acme\\widget'],
  ['/', '/'],
  ['a/', 'a/'],
  ['/a/b/', '/a/b/'],
];

function world(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-repo-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const d of ['home', 'bin', 'refuses', 'no-git', 'no-helper']) fs.mkdirSync(path.join(dir, d));
  const tool = (d, name, body) => fs.writeFileSync(path.join(dir, d, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  // The driver's gh knows the head, the viewer and one touched path. The
  // evidence script's gh refuses, so that script stops at the first thing it
  // has to ask GitHub, which is after it has said which repository it means.
  tool('bin', 'gh', `case "$*" in\n*headRefOid*) echo ${HEAD};;\n"api user --jq .login") echo reviewer;;\n*"--json files"*) echo svc/handler.go;;\n*) exit 99;;\nesac`);
  tool('refuses', 'gh', 'echo "no GitHub in tests" >&2\nexit 1');
  // A git that will not read the clone, which is also what no git at all comes to.
  tool('no-git', 'git', 'echo "fatal: detected dubious ownership in repository" >&2\nexit 128');
  // A bash that is bash for everything but pr-repo.sh, which it cannot find.
  tool('no-helper', 'bash', `case "$1" in */pr-repo.sh) exit 127;; esac\nexec "${BASH}" "$@"`);
  const own = { HOME: path.join(dir, 'home'), GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: dir, TMPDIR: os.tmpdir() };
  // The caller's PATH, behind the directories named here.
  const env = (...first) => ({ ...own, PATH: [...first.map((d) => path.join(dir, d)), process.env.PATH].join(path.delimiter) });
  const git = (...args) => {
    const r = spawnSync('git', args, { env: env(), encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  };
  let n = 0;
  // A directory with the remotes given, as {name: url}. With `false` it is a
  // directory and no repository.
  const clone = (remotes = {}) => {
    const c = path.join(dir, `clone ${++n}`);
    fs.mkdirSync(c);
    if (remotes) {
      git('-C', c, 'init', '-q');
      for (const [name, url] of Object.entries(remotes)) git('-C', c, 'remote', 'add', name, url);
    }
    return c;
  };
  // What a run of review-evidence.sh said: its exit, its stderr, the
  // repository and number it means, and whether it got as far as GitHub.
  const said = (r, run) => {
    const shas = JSON.parse(fs.readFileSync(path.join(run, 'evidence/manifest.json'), 'utf8')).probes.find((p) => p.name === 'core/pr-shas');
    const means = r.stderr.match(/^review-evidence: cannot resolve PR (.*)#(\d+) \(the GraphQL read failed: no GitHub in tests\)/m);
    return { status: r.status, stderr: r.stderr, means: means ? `${means[1]}#${means[2]}` : null, asked: shas?.cmd ?? null };
  };
  const refused = (first) => ({ ...env(...first, 'refuses'), HUD_ROOT: path.join(dir, 'no-hud') });
  // review-evidence.sh --pr <ref> in a clone. With `cwd`, the script is
  // started there and given no --repo-dir. `first` goes ahead of the PATH.
  const evidence = (ref, cloneDir, { cwd, first = [] } = {}) => {
    const run = path.join(dir, `evidence-${++n}`);
    return said(spawnSync('bash', [EV, '--pr', ref, ...(cwd ? [] : ['--repo-dir', cloneDir]), '--out', run], { cwd, env: refused(first), encoding: 'utf8' }), run);
  };
  // The same for a clone whose path holds a byte that is no UTF-8. Node cannot
  // put that byte in an argument, so bash makes the directory and the call.
  // Null where the filesystem takes no such name.
  const evidenceInBytes = (ref, url) => {
    const run = path.join(dir, `evidence-${++n}`);
    const script = 'd="$1/caf$(printf \'\\351\') clone"; mkdir "$d" 2>/dev/null || exit 77\n'
      + 'git -C "$d" init -q && git -C "$d" remote add upstream "$2" || exit 78\n'
      + 'bash "$3" --pr "$4" --repo-dir "$d" --out "$5"\n';
    const r = spawnSync('bash', ['-c', script, 'bash', dir, url, EV, ref, run], { env: refused([]), encoding: 'utf8' });
    assert.notEqual(r.status, 78, r.stderr);
    return r.status === 77 ? null : said(r, run);
  };
  // pr-repo.sh as a command.
  const helper = (...args) => {
    const r = spawnSync('bash', [HELPER, ...args], { env: env(), encoding: 'utf8' });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  // review.mjs start, in a HUD tree of its own each time so that no two calls
  // meet in one run. `first` goes ahead of the PATH, before the driver's gh.
  const start = (args, { cwd, first = [] } = {}) => {
    const hud = path.join(dir, `hud-${++n}`), trace = path.join(dir, `trace-${n}`);
    fs.mkdirSync(hud);
    const r = spawnSync(process.execPath, [CLI, 'start', ...args],
      { cwd, env: { ...env(...first, 'bin'), HUD_ROOT: hud, REVIEW_NOW: '2026-01-01T00:00:00.000Z', REVIEW_TRACE_FILE: trace }, encoding: 'utf8' });
    assert.equal(r.status, 0, `start ${args.join(' ')}: exit ${r.status}\n${r.stdout}\n${r.stderr}`);
    const answer = JSON.parse(r.stdout);
    const state = answer.run ? JSON.parse(fs.readFileSync(path.join(answer.run, 'state.json'), 'utf8')) : null;
    const traced = fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
    // The answer and the run's configuration without this call's own paths and random id, to set two calls side by side.
    const plain = (value) => JSON.stringify(value).replaceAll(hud, '{hud}').replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '{id}');
    return {
      answer, hud, state, plain, made: fs.readdirSync(hud),
      // Every command the driver ran is in the trace: what it asked of gh, and its calls to pr-repo.sh.
      gh: traced.filter((argv) => argv[0] === 'gh'),
      remotes: traced.filter((argv) => argv.some((a) => a.endsWith('pr-repo.sh'))),
    };
  };
  return { dir, git, clone, evidence, evidenceInBytes, helper, start };
}
const meant = (answer) => answer.argv[answer.argv.indexOf('--pr') + 1];
// A stop before a run: the reason, nothing else in the answer, nothing made.
const stopped = (r, reason) => {
  assert.equal(r.answer.action, 'stop', JSON.stringify(r.answer));
  if (typeof reason === 'string') assert.equal(r.answer.reason, reason); else assert.match(r.answer.reason, reason);
  assert.deepEqual(Object.keys(r.answer), ['action', 'reason'], 'a stop before a run has a reason and nothing else');
  assert.deepEqual(r.made, [], 'nothing was created');
};
const NEEDS_A_PR = 'stage 1a needs a PR: N before any other word, owner/repo#N, or a GitHub PR URL';
const noRemote = (pr, c) => `PR ${pr}: git gave no upstream or origin remote for ${c}; name the PR as owner/repo#${pr}, or pass --repo-dir with its clone`;
const secondNumber = (pr, n) => `PR ${pr} and a second number (${n}): several PRs require stage 1b; if ${n} belongs to the question, name the PR as owner/repo#${pr}`;

// ---- review-evidence.sh, as it has always answered -------------------------

test('review-evidence.sh --pr N means the clone\'s upstream repository, and origin\'s when there is no upstream', (t) => {
  const w = world(t);
  for (const [remotes, repo] of [
    [{ upstream: UPSTREAM, origin: ORIGIN }, 'acme/widget'],
    [{ origin: ORIGIN, upstream: UPSTREAM }, 'acme/widget'],
    [{ upstream: UPSTREAM }, 'acme/widget'],
    [{ origin: ORIGIN }, 'me/widget-fork'],
    [{ origin: ORIGIN, fork: UPSTREAM }, 'me/widget-fork'],
  ]) {
    const r = w.evidence('7', w.clone(remotes));
    assert.equal(r.means, `${repo}#7`, r.stderr);
    assert.equal(r.status, 1);
    const [owner, name] = repo.split('/');
    assert.ok(r.asked.includes(` -F o=${owner} -F r=${name} -F n=7 `), r.asked);
  }
});

test('review-evidence.sh --pr N with neither remote stops before it asks GitHub anything, and says which directory', (t) => {
  const w = world(t);
  for (const c of [w.clone({}), w.clone({ fork: UPSTREAM }), w.clone(false)]) {
    const r = w.evidence('7', c);
    assert.equal(r.status, 1);
    assert.equal(r.stderr, `review-evidence: no origin/upstream remote in ${c}\n`);
    assert.equal(r.asked, null);
  }
  // A git that will not read the clone comes to the same words.
  const c = w.clone({ upstream: UPSTREAM });
  assert.equal(w.evidence('7', c, { first: ['no-git'] }).stderr, `review-evidence: no origin/upstream remote in ${c}\n`);
});

test('review-evidence.sh --pr N reads the URL the remote is fetched from, from anywhere inside the clone, and the current directory by default', (t) => {
  const w = world(t);
  // A remote can push somewhere else, or nowhere: `no_push` is a common guard on upstream.
  const guarded = w.clone({ upstream: UPSTREAM, origin: ORIGIN });
  w.git('-C', guarded, 'remote', 'set-url', '--push', 'upstream', 'no_push');
  assert.equal(w.evidence('7', guarded).means, 'acme/widget#7');
  // A second URL on the remote is not the one read.
  const two = w.clone({ upstream: UPSTREAM });
  w.git('-C', two, 'remote', 'set-url', '--add', 'upstream', ELSEWHERE);
  assert.equal(w.evidence('7', two).means, 'acme/widget#7');
  // A URL the clone's configuration rewrites is read as git would fetch it.
  const short = w.clone({ upstream: 'gh:widget.git' });
  w.git('-C', short, 'config', 'url.https://github.com/acme/.insteadOf', 'gh:');
  assert.equal(w.evidence('7', short).means, 'acme/widget#7');
  const inside = path.join(guarded, 'pkg/deep dir');
  fs.mkdirSync(inside, { recursive: true });
  assert.equal(w.evidence('7', inside).means, 'acme/widget#7');
  assert.equal(w.evidence('7', null, { cwd: guarded }).means, 'acme/widget#7');
  assert.equal(w.evidence('7', null, { cwd: inside }).means, 'acme/widget#7');
  const none = w.clone({});
  assert.equal(w.evidence('7', null, { cwd: none }).stderr, `review-evidence: no origin/upstream remote in ${none}\n`);
});

test('review-evidence.sh --pr N reads a clone whose path is not UTF-8', (t) => {
  const r = world(t).evidenceInBytes('7', UPSTREAM);
  if (!r) return t.skip('this filesystem takes no file name that is not UTF-8');
  assert.equal(r.means, 'acme/widget#7', r.stderr);
});

test('review-evidence.sh --pr owner/repo#N reads no remote', (t) => {
  const w = world(t);
  for (const c of [w.clone({ upstream: UPSTREAM, origin: ORIGIN }), w.clone({}), w.clone(false)]) {
    assert.equal(w.evidence('other/thing#7', c).means, 'other/thing#7');
  }
});

test('review-evidence.sh cuts the remote\'s URL to a repository as it always has', (t) => {
  const w = world(t);
  for (const [url, repo] of CUTS) {
    const r = w.evidence('7', w.clone({ upstream: url }));
    assert.equal(r.means, `${repo}#7`, `${JSON.stringify(url)}: ${r.stderr}`);
  }
});

// ---- the rule, in one place -------------------------------------------------

test('pr-repo.sh prints the repository a number means in a clone: upstream, else origin', (t) => {
  const w = world(t);
  for (const [remotes, repo] of [
    [{ upstream: UPSTREAM, origin: ORIGIN }, 'acme/widget'],
    [{ origin: ORIGIN, upstream: UPSTREAM }, 'acme/widget'],
    [{ upstream: UPSTREAM }, 'acme/widget'],
    [{ origin: ORIGIN }, 'me/widget-fork'],
    [{ origin: ORIGIN, fork: UPSTREAM }, 'me/widget-fork'],
  ]) assert.deepEqual(w.helper(w.clone(remotes)), { status: 0, stdout: `${repo}\n`, stderr: '' });
});

test('pr-repo.sh reads the URL the remote is fetched from, from anywhere inside the clone', (t) => {
  const w = world(t);
  const guarded = w.clone({ upstream: UPSTREAM, origin: ORIGIN });
  w.git('-C', guarded, 'remote', 'set-url', '--push', 'upstream', 'no_push');
  const two = w.clone({ upstream: UPSTREAM });
  w.git('-C', two, 'remote', 'set-url', '--add', 'upstream', ELSEWHERE);
  const short = w.clone({ upstream: 'gh:widget.git' });
  w.git('-C', short, 'config', 'url.https://github.com/acme/.insteadOf', 'gh:');
  const inside = path.join(guarded, 'pkg/deep dir');
  fs.mkdirSync(inside, { recursive: true });
  for (const c of [guarded, two, short, inside]) assert.deepEqual(w.helper(c), { status: 0, stdout: 'acme/widget\n', stderr: '' });
});

test('pr-repo.sh with neither remote prints nothing, says so and exits 1; without one directory it is a usage error', (t) => {
  const w = world(t);
  for (const c of [w.clone({}), w.clone({ fork: UPSTREAM }), w.clone(false)]) {
    assert.deepEqual(w.helper(c), { status: 1, stdout: '', stderr: `pr-repo: no origin/upstream remote in ${c}\n` });
  }
  const c = w.clone({ upstream: UPSTREAM });
  for (const args of [[], [c, c]]) assert.deepEqual(w.helper(...args), { status: 2, stdout: '', stderr: 'usage: pr-repo.sh <clone>\n' });
});

test('pr-repo.sh cuts a URL exactly as review-evidence.sh did', (t) => {
  const w = world(t);
  for (const [url, repo] of CUTS) assert.deepEqual(w.helper(w.clone({ upstream: url })), { status: 0, stdout: `${repo}\n`, stderr: '' }, JSON.stringify(url));
});

test('review-evidence.sh says so when pr-repo.sh fails, and does not say the clone has no remote', (t) => {
  const w = world(t);
  const c = w.clone({ upstream: UPSTREAM, origin: ORIGIN });
  const r = w.evidence('7', c, { first: ['no-helper'] });
  assert.equal(r.status, 1);
  assert.equal(r.stderr, `review-evidence: cannot read the remotes of ${c}: ${fs.realpathSync(HELPER)} failed (exit 127)\n`);
  assert.equal(r.asked, null);
  // The same bash, which runs everything else, changes nothing for a PR named in full.
  assert.equal(w.evidence('other/thing#7', c, { first: ['no-helper'] }).means, 'other/thing#7');
});

test('the rule is written once in the skill: the evidence script and the driver both ask pr-repo.sh, and no other script or adapter file asks git for one remote\'s URL', () => {
  const read = (file) => fs.readFileSync(path.join(SKILL, file), 'utf8');
  const sources = [...fs.readdirSync(path.join(SKILL, 'scripts')).map((f) => `scripts/${f}`), ...fs.readdirSync(path.join(SKILL, 'adapter')).map((f) => `adapter/${f}`)]
    .filter((f) => /\.(mjs|sh)$/.test(f));
  // The ways to ask for one: `git remote get-url`, `git ls-remote --get-url`, and the remote.<name>.url key.
  assert.deepEqual(sources.filter((f) => /get-url|remote\.[^\s.]*\.(push)?url/i.test(read(f))), ['scripts/pr-repo.sh']);
  assert.ok(read('scripts/review-evidence.sh').includes('REPO="$(bash "$HERE/pr-repo.sh" "$REPO_DIR" 2>/dev/null)"'));
  assert.ok(read('adapter/review.mjs').includes("command(['bash',path.join(skill,'scripts/pr-repo.sh'),c.repo_dir]"));
});

// ---- the driver -------------------------------------------------------------

test('start N is the PR of that number in the clone\'s upstream repository, exactly as if it had been named in full', (t) => {
  const w = world(t);
  const c = w.clone({ upstream: UPSTREAM, origin: ORIGIN });
  // Arguments on both sides of the PR, one of which adds to what the run
  // records: the two runs' configurations are compared as text, order and all.
  const ask = path.join(w.dir, 'ask.md');
  fs.writeFileSync(ask, 'Is the retry bounded?\n');
  const bare = w.start(['full', '7', '--ask-file', ask, 'and', 'why'], { cwd: c });
  const full = w.start(['full', 'acme/widget#7', '--ask-file', ask, 'and', 'why'], { cwd: c });
  assert.equal(bare.answer.action, 'exec', JSON.stringify(bare.answer));
  assert.equal(meant(bare.answer), 'acme/widget#7');
  assert.equal(bare.answer.run, path.join(bare.hud, 'projects/reviews/prs/PR-7/raw'));
  assert.deepEqual(bare.answer.argv.slice(-4), ['--repo-dir', c, '--out', bare.answer.run]);
  assert.equal(bare.plain(bare.answer), full.plain(full.answer));
  assert.equal(bare.plain(bare.state.engine_config), full.plain(full.state.engine_config));
  assert.deepEqual([bare.state.repo, bare.state.pr], ['acme/widget', 7]);
  assert.deepEqual([bare.state.engine_config.repo, bare.state.engine_config.number, bare.state.engine_config.pr], ['acme/widget', 7, 'acme/widget#7']);
  assert.equal(bare.state.engine_config.operator, 'and why\nIs the retry bounded?\n');
  // gh is asked about that repository, as it is for the full name.
  assert.ok(bare.gh.length && bare.gh.every((argv) => argv.join(' ').startsWith('gh pr view 7 -R acme/widget ')), JSON.stringify(bare.gh));
  assert.deepEqual(bare.gh, full.gh);
  // The helper is asked once, about the clone, and not at all for the full name.
  assert.deepEqual(bare.remotes, [['bash', HELPER, c]]);
  assert.deepEqual(full.remotes, []);
});

test('start N takes origin when the clone has no upstream', (t) => {
  const w = world(t);
  assert.equal(meant(w.start(['7'], { cwd: w.clone({ origin: ORIGIN }) }).answer), 'me/widget-fork#7');
  assert.equal(meant(w.start(['7'], { cwd: w.clone({ upstream: UPSTREAM }) }).answer), 'acme/widget#7');
  assert.equal(meant(w.start(['7'], { cwd: w.clone({ origin: ORIGIN, fork: UPSTREAM }) }).answer), 'me/widget-fork#7');
});

test('start N reads the clone that --repo-dir names, and the current directory when it names none', (t) => {
  const w = world(t);
  const acme = w.clone({ upstream: UPSTREAM }), mine = w.clone({ origin: ORIGIN }), none = w.clone({});
  for (const [cwd, dir, pr] of [[acme, mine, 'me/widget-fork#7'], [mine, acme, 'acme/widget#7'], [none, acme, 'acme/widget#7']]) {
    for (const args of [['7', '--repo-dir', dir], ['--repo-dir', dir, '7']]) {
      const r = w.start(args, { cwd });
      assert.equal(meant(r.answer), pr);
      assert.deepEqual(r.answer.argv.slice(-4), ['--repo-dir', dir, '--out', r.answer.run]);
      assert.deepEqual(r.remotes, [['bash', HELPER, dir]]);
    }
  }
  stopped(w.start(['7', '--repo-dir', none], { cwd: acme }), noRemote(7, none));
});

test('start N in a clone with neither remote stops before a run starts, says which directory and how to name the PR, and creates nothing', (t) => {
  const w = world(t);
  for (const c of [w.clone({}), w.clone({ fork: UPSTREAM }), w.clone(false)]) {
    const before = fs.readdirSync(c);
    const r = w.start(['7', 'full'], { cwd: c });
    stopped(r, noRemote(7, c));
    assert.deepEqual(fs.readdirSync(c), before);
    assert.deepEqual(r.gh, [], 'and it asked nothing of gh');
  }
});

test('start N stops the same way when git will not read the clone, and claims no more than that git gave no remote', (t) => {
  const w = world(t);
  const c = w.clone({ upstream: UPSTREAM });
  const r = w.start(['7'], { cwd: c, first: ['no-git'] });
  stopped(r, noRemote(7, c));
  assert.deepEqual(r.gh, []);
});

test('start N stops, and still answers, when pr-repo.sh cannot be run', (t) => {
  const w = world(t);
  const r = w.start(['7'], { cwd: w.clone({ upstream: UPSTREAM }), first: ['no-helper'] });
  stopped(r, 'pr-repo.sh: exit 127');
  assert.deepEqual(r.gh, []);
});

test('start N stops when the remote does not end in an owner and a repository, and does not repeat its URL', (t) => {
  const w = world(t);
  for (const url of [
    'widget', 'host:widget.git', 'https://github.com/acme/widget/', 'https://github.com/acme/.git', '/', 'acme/widget/',
    // cut to two segments that the review's next steps would not take as a repository
    'https://github.com/acme/widget#frag', 'https://github.com/acme/wid get', 'https://github.com/acme/widget?x=1',
    'ssh://git@example.com/widget.git', 'https://git.sr.ht/~sircmpwn/scdoc',
    // a URL can hold a password, and the reason is shown
    'https://user:s3cret@github.com/acme/widget.git/', 'https://user:s3cret@git.example.com/widget.git',
  ]) {
    const c = w.clone({ upstream: url });
    const r = w.start(['7'], { cwd: c });
    stopped(r, `PR 7: the upstream or origin remote of ${c} does not end in owner/repo; name the PR as owner/repo#7`);
    assert.deepEqual(r.gh, [], 'and it asked nothing of gh');
  }
});

test('start N agrees with review-evidence.sh --pr N on the repository, whatever the remotes are', (t) => {
  const w = world(t);
  for (const remotes of [
    { upstream: UPSTREAM, origin: ORIGIN }, { origin: ORIGIN }, { upstream: 'git@github.com:acme/widget' },
    { upstream: 'ssh://git@github.com:2222/acme/widget.git' }, { origin: '/srv/git/acme/widget' },
    { upstream: 'https://github.com/Acme-Corp/Widget_2.0.git' },
    // The rule reads no host: a remote on another forge is cut the same way, by both.
    { upstream: 'https://gitlab.com/group/sub/widget.git' },
  ]) {
    const c = w.clone(remotes);
    assert.equal(meant(w.start(['7'], { cwd: c }).answer), w.evidence('7', c).means, JSON.stringify(remotes));
  }
  // The name is the remote's, letter for letter, in everything the run records.
  const r = w.start(['7'], { cwd: w.clone({ upstream: 'https://github.com/Acme-Corp/Widget_2.0.git' }) });
  assert.deepEqual([meant(r.answer), r.state.repo, r.state.engine_config.repo, r.state.engine_config.pr], ['Acme-Corp/Widget_2.0#7', 'Acme-Corp/Widget_2.0', 'Acme-Corp/Widget_2.0', 'Acme-Corp/Widget_2.0#7']);
});

test('the number is taken whole, whatever its digits', (t) => {
  const w = world(t);
  const c = w.clone({ upstream: UPSTREAM });
  for (const n of ['12', '1289', '4321', '100', '9007199254740991']) {
    const r = w.start([n], { cwd: c });
    assert.equal(meant(r.answer), `acme/widget#${n}`);
    assert.equal(r.state.engine_config.number, Number(n));
    assert.equal(r.answer.run, path.join(r.hud, `projects/reviews/prs/PR-${n}/raw`));
  }
  // Leading zeros are dropped, as they are for a PR named in full.
  assert.equal(meant(w.start(['0012'], { cwd: c }).answer), 'acme/widget#12');
  assert.equal(meant(w.start(['acme/widget#0012'], { cwd: c }).answer), 'acme/widget#12');
});

test('a number too large to be exact stops before a run starts, and before the clone is read', (t) => {
  const w = world(t);
  const c = w.clone({ upstream: UPSTREAM });
  for (const n of ['9007199254740992', '9007199254740993', '99999999999999999999', '999999999999999999999', '1'.padEnd(40, '0')]) {
    const r = w.start([n, 'why'], { cwd: c });
    stopped(r, `${n} is too large to be a PR number`);
    assert.deepEqual(r.remotes, []);
  }
  stopped(w.start(['7', '999999999999999999999'], { cwd: c }), secondNumber(7, '999999999999999999999'));
});

test('a second number stops the review wherever it stands: it may be another PR or a word of the question', (t) => {
  const w = world(t);
  const c = w.clone({ upstream: UPSTREAM });
  for (const [args, pr, n] of [
    [['7', '8'], 7, '8'], [['7', '7'], 7, '7'], [['7', '--fast', '8'], 7, '8'], [['--fast', '7', '8', 'why'], 7, '8'],
    [['7', 'and', '8'], 7, '8'], [['7', 'why', '3', 'retries'], 7, '3'], [['2', 'tests', 'fail', 'in', '7'], 2, '7'],
    [['7', '7th', '08'], 7, '08'], [['7', 'retry', '3', 'times', 'not', '5'], 7, '3'], [['12', 'and', '13'], 12, '13'],
  ]) {
    const r = w.start(args, { cwd: c });
    stopped(r, secondNumber(pr, n));
    assert.deepEqual(r.remotes, []);
  }
});

test('one number before any other word is the PR, and the words after it are the operator\'s', (t) => {
  const w = world(t);
  const c = w.clone({ upstream: UPSTREAM });
  for (const [args, pr, operator] of [
    [['7', 'why', 'does', 'it', 'retry'], 7, 'why does it retry'],
    [['12', 'see', '#12', 'and', 'v2', 'of', 'the', '3rd', 'try'], 12, 'see #12 and v2 of the 3rd try'],
    [['--light', '007', 'is', 'this', '7.5', 'or', '-7'], 7, 'is this 7.5 or -7'],
  ]) {
    const r = w.start(args, { cwd: c });
    assert.equal(meant(r.answer), `acme/widget#${pr}`, JSON.stringify(r.answer));
    assert.equal(r.state.engine_config.operator, operator);
  }
});

test('a number that is not the first word names no PR, and neither does a word that only looks like one', (t) => {
  const w = world(t);
  const c = w.clone({ upstream: UPSTREAM });
  for (const args of [['why', '7'], ['why', '7', '8'], ['2nd', '7'], [], ['--fast']]) {
    const r = w.start(args, { cwd: c });
    stopped(r, NEEDS_A_PR);
    assert.deepEqual(r.remotes, []);
  }
  for (const word of ['#7', '7th', '7.5', '-7', '+7', '0x7', '7,', 'PR7', 'acme/widget']) stopped(w.start([word], { cwd: c }), NEEDS_A_PR);
});

test('with a PR named in full the arguments are read as they always were: a number is a word of the operator\'s, and no remote is read', (t) => {
  const w = world(t);
  // Where there is no repository, where the remotes name another one, and where git will not answer.
  for (const [cwd, first] of [[w.clone(false), []], [w.clone({ upstream: ELSEWHERE, origin: ORIGIN }), []], [w.clone({ upstream: ELSEWHERE }), ['no-git']]]) {
    for (const [args, pr, operator] of [
      [['acme/widget#8'], 'acme/widget#8', ''],
      [['acme/widget#8', '7'], 'acme/widget#8', '7'],
      [['7', 'acme/widget#8'], 'acme/widget#8', '7'],
      [['acme/widget#12', '3', 'retries', 'is', 'too', 'few'], 'acme/widget#12', '3 retries is too few'],
      [['3', 'retries', 'acme/widget#12'], 'acme/widget#12', '3 retries'],
      [['acme/widget#12', '--fast', '3'], 'acme/widget#12', '3'],
      [['https://github.com/acme/widget/pull/8', '7', 'and', '9'], 'acme/widget#8', '7 and 9'],
    ]) {
      const r = w.start(args, { cwd, first });
      assert.equal(meant(r.answer), pr, JSON.stringify(r.answer));
      assert.equal(r.state.engine_config.operator, operator);
      assert.deepEqual(r.remotes, []);
    }
    for (const args of [['acme/widget#7', 'acme/widget#8'], ['7', 'acme/widget#7', 'other/thing#8'], ['acme/widget#7', 'https://github.com/acme/widget/pull/8']]) {
      stopped(w.start(args, { cwd, first }), 'several PRs require stage 1b');
    }
  }
});

test('start N takes the mode words and flags a full name takes, before the number or after it', (t) => {
  const w = world(t);
  const c = w.clone({ upstream: UPSTREAM });
  for (const [args, mode] of [[['7', 'fast'], 'fast'], [['--fast', '7'], 'fast'], [['7', '--light'], 'light'], [['full', '7'], 'default'], [['7'], 'default']]) {
    const r = w.start(args, { cwd: c });
    assert.equal(meant(r.answer), 'acme/widget#7');
    assert.equal(r.state.engine_config.mode, mode);
  }
  stopped(w.start(['7', '--light', 'fast'], { cwd: c }), 'conflicting explicit mode flags');
  stopped(w.start(['7', '--post'], { cwd: c }), /^--post: not supported by stage 1a/);
  // A number that is a flag's value is that flag's, not a PR.
  stopped(w.start(['--project', '7'], { cwd: c }), NEEDS_A_PR);
  const r = w.start(['7', '--project', '8'], { cwd: c });
  assert.equal(meant(r.answer), 'acme/widget#7');
  assert.equal(r.state.engine_config.project, '8');
});

test('the usage line names the three ways to name a PR', () => {
  const r = spawnSync(process.execPath, [CLI], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr.split('\n')[0], 'usage: review.mjs start <N | owner/repo#N | PR URL> [--repo-dir PATH] [--project NAME] [--fast|--light|--default]');
});
