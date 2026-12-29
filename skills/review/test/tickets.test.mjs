// tickets.mjs on its own. The library knows nothing about a review, so the run
// here is a directory made by hand: a state.json that says one phase is
// running, and whatever the library writes. No subprocess, model or clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TICKET, current, handInOne, handedIn, issue, logPath, openStore, resolve, saidDone, sayDone, takesTickets, unread } from '../scripts/tickets.mjs';

const RUNNING = { engine: { tasks: { work: { status: 'running' } } } };
function setup(t) {
  const run = fs.mkdtempSync(path.join(os.tmpdir(), 'tickets-'));
  t.after(() => fs.rmSync(run, { recursive: true, force: true }));
  const state = (s) => fs.writeFileSync(path.join(run, 'state.json'), JSON.stringify(s));
  state(RUNNING);
  const give = (agent, attempt = 1) => resolve(run, issue(run, { agent, phase: 'work', attempt })).holder;
  const log = (agent) => fs.readFileSync(logPath(run, agent), 'utf8');
  return { run, state, give, log, store: path.join(run, 'work/tickets.jsonl') };
}
const entry = (n) => ({ verb: 'note', key: n, entry: { n } });

test('a run takes tickets once it has a store, and the newest ticket issued to an agent is its ticket', (t) => {
  const { run } = setup(t);
  assert.equal(takesTickets(run), false);
  assert.equal(current(run, 'a'), undefined, 'no store: the run takes names');
  assert.deepEqual(resolve(run, '0'.repeat(16)), { why: 'unknown', refused: 'this run has issued no tickets' });
  openStore(run);
  assert.equal(takesTickets(run), true);
  assert.equal(current(run, 'a'), null, 'a store, and nothing issued to this agent yet');
  const first = issue(run, { agent: 'a', phase: 'work', attempt: 1 });
  assert.match(first, TICKET);
  assert.deepEqual(resolve(run, first), { holder: { ticket: first, agent: 'a', phase: 'work', attempt: 1 } });
  const other = issue(run, { agent: 'b', phase: 'work', attempt: 1 });
  assert.equal(resolve(run, first).holder.agent, 'a', 'another agent\'s ticket replaces nothing');
  const second = issue(run, { agent: 'a', phase: 'work', attempt: 2 });
  assert.notEqual(second, first);
  assert.equal(current(run, 'a').ticket, second);
  const old = resolve(run, first);
  assert.equal(old.why, 'replaced');
  assert.equal(old.holder, undefined, 'a replaced ticket names nobody');
  assert.match(old.refused, /^this ticket was a's for attempt 1, and a later attempt replaced it/);
  assert.equal(resolve(run, second).holder.attempt, 2);
  assert.equal(resolve(run, other).holder.agent, 'b');
  for (const bad of ['f'.repeat(16), 'not-a-ticket', '', undefined, `${second}0`]) {
    assert.equal(resolve(run, bad).why, 'unknown', `${bad}`);
  }
});

test('a store line that a crash cut short is nobody\'s ticket, and the next ticket still lands whole', (t) => {
  const { run, give, store } = setup(t);
  const a = give('a');
  fs.appendFileSync(store, '{"ticket":"0123456789abcdef","agent":"a","pha');
  assert.equal(resolve(run, a.ticket).holder.agent, 'a', 'the cut line replaced nothing');
  assert.equal(resolve(run, '0123456789abcdef').why, 'unknown');
  const b = give('b');
  assert.equal(b.agent, 'b', 'the ticket issued after the cut line is found');
  assert.equal(fs.readFileSync(store, 'utf8').split('\n').filter(Boolean).length, 3, 'on a line of its own');
});

test('the done line closes the log: what is read is what was handed in before it', (t) => {
  const { run, give, log } = setup(t);
  const a = give('a');
  assert.deepEqual(handedIn(run, a), []);
  assert.equal(saidDone(run, a), false);
  const one = handInOne(run, a, entry(1));
  const { call, ...written } = JSON.parse(one);
  assert.deepEqual(written, { ...entry(1), ticket: a.ticket }, 'a line carries its ticket');
  assert.match(call, /^[0-9a-f]{16}$/, 'and an id of its own');
  const two = handInOne(run, a, entry(2));
  assert.equal(unread(run, a.ticket, two), null, 'a line under a good ticket is read');
  sayDone(run, a);
  assert.equal(saidDone(run, a), true);
  const closed = log('a');
  sayDone(run, a);
  assert.equal(log('a'), closed, 'saying done again adds nothing');
  // A call that was checked before the done line and wrote after it.
  const late = handInOne(run, a, entry(3));
  assert.deepEqual(handedIn(run, a).map((r) => r.key), [1, 2], 'nothing after the done line is read');
  const told = unread(run, a.ticket, late);
  assert.match(told, /^a has said it is done; .*came too late and is not read$/);
  // The same question about a line that landed before the done line: it is
  // read, whatever was written since and whenever the call asks.
  assert.equal(unread(run, a.ticket, one), null);
  assert.equal(unread(run, a.ticket, two), null);
  assert.equal(resolve(run, a.ticket).why, 'done');
  assert.equal(resolve(run, a.ticket).holder.agent, 'a', 'a spent ticket still names its holder');
});

test('a call is told about its own line, not about another that reads the same', (t) => {
  const { run, give } = setup(t);
  const a = give('a');
  // The attempt hands an entry in, takes it back, and says it is done while a
  // call handing the same entry in again is still arriving.
  const first = handInOne(run, a, entry(1));
  handInOne(run, a, { verb: 'withdraw', entry: { verb: 'note', key: 1 } });
  sayDone(run, a);
  const again = handInOne(run, a, entry(1));
  assert.notEqual(again, first, 'two calls never write the same line');
  assert.equal(unread(run, a.ticket, first), null, 'the first landed before the done line');
  assert.match(unread(run, a.ticket, again), /came too late and is not read$/, 'the second did not, though the log holds its twin');
  assert.deepEqual(handedIn(run, a).map((r) => r.verb), ['note', 'withdraw'], 'and what is read ends with the entry taken back');
});

test('only lines under the holder\'s own ticket count', (t) => {
  const { run, give, log } = setup(t);
  const stale = give('a'), now = give('a', 2);
  // Before the holder writes anything: a replaced attempt's entry and its done
  // line, a done line under no ticket, one under a ticket nobody was issued,
  // and a write that was cut short.
  fs.mkdirSync(path.dirname(logPath(run, 'a')), { recursive: true });
  fs.writeFileSync(logPath(run, 'a'), [
    JSON.stringify({ ...entry(7), ticket: stale.ticket }),
    JSON.stringify({ done: true, ticket: stale.ticket }),
    '{"done":true}',
    JSON.stringify({ done: true, ticket: 'f'.repeat(16) }),
    '{"verb":"note","key":8,"entr',
  ].join('\n'));
  assert.deepEqual(handedIn(run, now), []);
  assert.equal(saidDone(run, now), false, 'none of those says the holder is done');
  const mine = handInOne(run, now, entry(1));
  assert.equal(log('a').split('\n').at(-2), mine, 'a line added after a cut one starts on a line of its own');
  assert.deepEqual(handedIn(run, now), [JSON.parse(mine)]);
  assert.deepEqual([JSON.parse(mine).key, JSON.parse(mine).ticket], [1, now.ticket]);
  assert.equal(unread(run, now.ticket, mine), null);
});

test('a line written under a ticket that was replaced meanwhile is not read, and its call is told so', (t) => {
  const { run, give } = setup(t);
  const old = give('a');
  const now = give('a', 2);          // the retry, issued while the old attempt's entry was arriving
  const line = handInOne(run, old, entry(1));
  assert.match(unread(run, old.ticket, line), /attempt 1, and a later attempt replaced it; .*came too late and is not read$/);
  assert.deepEqual(handedIn(run, now), [], 'the retry\'s log holds nothing of it');
  sayDone(run, old);
  assert.equal(saidDone(run, now), false, 'and the replaced attempt cannot say the retry is done');
});

test('a ticket is refused once its phase has closed or its run has ended', (t) => {
  const { run, state, give } = setup(t);
  const a = give('a'), b = give('b');
  const line = handInOne(run, a, entry(1));
  sayDone(run, b);
  state({ engine: { tasks: { work: { status: 'done' } } } });
  const closed = resolve(run, a.ticket);
  assert.equal(closed.why, 'closed');
  assert.match(closed.refused, /^the work phase has closed/);
  // The adapter may have read a line written as the phase closed, so the
  // late call is refused without being told the line went unread.
  assert.equal(unread(run, a.ticket, line), closed.refused);
  // An agent that finished is still told so after its phase closed.
  assert.equal(resolve(run, b.ticket).why, 'done');
  assert.equal(resolve(run, b.ticket).holder.agent, 'b');
  // A run ended from outside, with the phase still running in it.
  state({ ...RUNNING, ended: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(resolve(run, a.ticket), { why: 'closed', refused: 'the run has ended; nothing more is accepted. Stop here' });
  // And a run whose state cannot be read is not a run to write into.
  fs.rmSync(path.join(run, 'state.json'));
  assert.equal(resolve(run, a.ticket).why, 'closed');
  state({ engine: { tasks: {} } });
  assert.match(resolve(run, a.ticket).refused, /^the work phase has closed/, 'a phase the run never started is not running');
  state(RUNNING);
  assert.deepEqual(resolve(run, a.ticket), { holder: a });
});
