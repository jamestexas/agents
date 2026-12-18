#!/usr/bin/env node
// mode.mjs <run> [--fast|--light|--default|--deep] — the run's mode, resolved
// by code from the flags and the phase-1 evidence (SKILL.md "Mode"), printed
// as JSON {mode, auto, reason}. `mode` is what `state.mjs init mode=` takes.
//
//   --fast, --light, --deep    taken as given
//   --default                  default; turns auto-light off without going deep
//   no flag                    auto-light: light when packs.json matched only
//                              `docs-only`, or the files tested number 3 or
//                              fewer and none ends in .go or .tf; else default
//
// The files tested are evidence/git/pack-files: review-evidence.sh writes the
// whole PR there on a first review, and on a re-review only the PR's files a
// commit since the last review touched (the whole PR again when that delta
// cannot be trusted). So a re-review tests the delta, as SKILL.md's Re-review
// section says, without parsing since-last-review.out. Older evidence with no
// pack-files falls back to git/files. Missing file evidence never selects
// light: the fuller review is the safe side.
//
// Two mode flags are refused (exit 2) rather than resolved by a precedence
// nobody wrote down.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MODE_FLAGS = Object.freeze(['fast', 'light', 'default', 'deep']);
export const AUTO_LIGHT_MAX_FILES = 3;
const HEAVY = /\.(go|tf)$/;

const flagName = (f) => String(f).replace(/^--/, '');

/**
 * resolveMode({flags, evidence}) → {mode, auto, reason}. Pure.
 * flags: mode flag names, with or without `--`. evidence: {packs (packs.json
 * object or null), files (git/files lines or null), packFiles (git/pack-files
 * lines or null), rereview (since-last-review was probed)}.
 */
export function resolveMode({ flags = [], evidence = {} } = {}) {
  const names = flags.map(flagName);
  const unknown = names.filter((n) => !MODE_FLAGS.includes(n));
  if (unknown.length) throw new Error(`unknown mode flag --${unknown[0]}; give one of --fast, --light, --default, --deep`);
  const given = [...new Set(names)];
  if (given.length > 1) throw new Error(`--${given.join(' and --')} given; give one of --fast, --light, --default, --deep`);
  const flag = given[0];
  if (flag === 'default') return { mode: 'default', auto: false, reason: '--default: auto-light off' };
  if (flag) return { mode: flag, auto: false, reason: `--${flag} given` };

  const matched = (evidence.packs?.matched ?? []).map((p) => p?.name);
  if (matched.length === 1 && matched[0] === 'docs-only') {
    return { mode: 'light', auto: true, reason: 'auto-light: packs.json matched only docs-only' };
  }
  const files = evidence.packFiles ?? evidence.files;
  const which = evidence.rereview ? 'since the last review' : 'in the PR';
  if (!Array.isArray(files)) return { mode: 'default', auto: false, reason: 'no auto-light: git/files missing, so the file test cannot run' };
  const heavy = files.filter((f) => HEAVY.test(f));
  if (files.length > AUTO_LIGHT_MAX_FILES) {
    return { mode: 'default', auto: false, reason: `no auto-light: ${files.length} file(s) ${which}, more than ${AUTO_LIGHT_MAX_FILES}` };
  }
  if (heavy.length) return { mode: 'default', auto: false, reason: `no auto-light: ${heavy.join(', ')} ${which} ends in .go or .tf` };
  return { mode: 'light', auto: true, reason: `auto-light: ${files.length} file(s) ${which}, none .go or .tf` };
}

const lines = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean) : null);
const json = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };

/** The evidence resolveMode reads, from a run directory. */
export function readEvidence(run) {
  const ev = (...p) => path.join(run, 'evidence', ...p);
  const manifest = json(ev('manifest.json'));
  return {
    packs: json(ev('packs.json')),
    files: lines(ev('git', 'files')),
    packFiles: lines(ev('git', 'pack-files')),
    rereview: (manifest?.probes ?? []).some((p) => p?.name === 'core/since-last-review'),
  };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [run, ...flags] = process.argv.slice(2);
  if (!run || run.startsWith('--')) { console.error('usage: mode.mjs <run-dir> [--fast|--light|--default|--deep]'); process.exit(2); }
  try {
    console.log(JSON.stringify(resolveMode({ flags, evidence: readEvidence(run) })));
  } catch (err) {
    console.error(`mode.mjs: ${err.message}`);
    process.exit(2);
  }
}
