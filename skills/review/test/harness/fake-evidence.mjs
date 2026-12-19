#!/usr/bin/env node
// fake-evidence.mjs <cassette-directory> <run-directory>
// Replaces evidence plus its shell exit-marker wrapper. No probes are executed.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load, prepare, publish, write } from './cassette.mjs';

function main(args) {
  if (args.length !== 2) {
    console.error('usage: fake-evidence.mjs <cassette-directory> <run-directory>');
    return 2;
  }
  const [directory, run] = args;
  try {
    const evidence = load(directory).evidence;
    if (!Number.isInteger(evidence?.exit) || evidence.exit < 0 || evidence.exit > 255) throw new Error('invalid evidence exit code');
    const files = prepare(directory, run, evidence.files, true);
    fs.rmSync(path.join(run, 'evidence.exit'), { force: true });
    const written = publish(files);
    write(path.join(run, 'evidence.exit'), `${evidence.exit}\n`);
    written.push('evidence.exit');
    console.log(JSON.stringify({ exit: evidence.exit, written }));
    return evidence.exit;
  } catch (error) {
    console.error(`fake-evidence: ${error.message}`);
    return 1;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
