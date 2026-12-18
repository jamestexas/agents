// logins.mjs: one bounded, case-insensitive matcher for "does this text name
// that person". Replaces substring checks (`body.includes(login)`), under
// which @annette acknowledges ann. Synthetic logins only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mentions, missingMentions } from '../scripts/logins.mjs';

test('mentions: @annette does not mention ann; ann does not mention annette', () => {
  assert.equal(mentions('thanks @annette', 'ann'), false);
  assert.equal(mentions('thanks @ann', 'annette'), false);
  assert.equal(mentions('see @ann-b', 'ann'), false, 'a hyphen continues a login');
  assert.equal(mentions('see @ann_b', 'ann'), false);
});

test('mentions: punctuation and brackets bound a login; case does not matter', () => {
  assert.equal(mentions('@Ann, thanks', 'ann'), true);
  assert.equal(mentions('as asked (@ann)', 'ann'), true);
  assert.equal(mentions('done, @ann.', 'Ann'), true);
  assert.equal(mentions('@ann: fixed', 'ann'), true);
  assert.equal(mentions('@ann', 'ann'), true);
  assert.equal(mentions('line one\n@ann\n', 'ann'), true);
  assert.equal(mentions('**@ann**', 'ann'), true);
});

test('mentions: an @ inside a word (an email address) is not a mention', () => {
  assert.equal(mentions('mail x@ann.example', 'ann'), false);
});

test('mentions: by default the @ is required; {at: false} also accepts the bare login, still bounded', () => {
  assert.equal(mentions('thanks ann', 'ann'), false);
  assert.equal(mentions('thanks Ann, noted', 'ann', { at: false }), true);
  assert.equal(mentions('thanks @ann', 'ann', { at: false }), true);
  assert.equal(mentions('thanks annette', 'ann', { at: false }), false);
  assert.equal(mentions('joann agreed', 'ann', { at: false }), false);
});

test('mentions: logins with regex metacharacters and bot suffixes', () => {
  assert.equal(mentions('ping @helper[bot]', 'helper[bot]'), true);
  assert.equal(mentions('ping @helper[bot]', 'helper'), false, 'the bot account is not the person');
  assert.equal(mentions('ping @a.b', 'a+b'), false);
});

test('mentions: empty or missing input never matches', () => {
  assert.equal(mentions('@ann', ''), false);
  assert.equal(mentions(null, 'ann'), false);
  assert.equal(mentions('@', null), false);
});

test('missingMentions: the logins the text does not name, deduplicated case-insensitively, in order', () => {
  assert.deepEqual(missingMentions('thanks @Ann and @bo-c', ['ann', 'annette', 'bo-c', 'ANNETTE', 'dee']), ['annette', 'dee']);
});
