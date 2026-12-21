#!/usr/bin/env node
// Simulate the caller dying after it receives a phase action. The adapter is
// already a fresh CLI subprocess; no implementation imports or test hooks.
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
const [saved,cli,...args]=process.argv.slice(2);
const r=spawnSync(process.execPath,[cli,...args],{encoding:'utf8',env:process.env});
if(r.status!==0){console.error(r.stderr);process.exit(1);}
fs.writeFileSync(saved,r.stdout);
process.kill(process.pid,'SIGKILL');
