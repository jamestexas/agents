#!/usr/bin/env node
// Simulate the caller dying once the adapter hands it a phase action: run the
// command to completion, then die without passing its output on. The adapter
// is already a fresh CLI subprocess; no implementation imports or test hooks.
import {spawnSync} from 'node:child_process';
const [cli,...args]=process.argv.slice(2);
const r=spawnSync(process.execPath,[cli,...args],{encoding:'utf8',env:process.env});
if(r.status!==0){console.error(r.stderr);process.exit(1);}
process.kill(process.pid,'SIGKILL');
