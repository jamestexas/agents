#!/usr/bin/env node
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {start,next} from '../adapter/review.mjs';
export function main(args) {
  try {
    if(args[0]==='start') console.log(JSON.stringify(start(args.slice(1))));
    else if(args[0]==='next' && args.length===2) console.log(JSON.stringify(next(args[1])));
    else {console.error('usage: review.mjs start <N | owner/repo#N | PR URL> [--repo-dir PATH] [--project NAME] [--fast|--light|--default]\n       review.mjs next <run>');return 2;}
    return 0;
  }catch(e){console.error(`review: ${e.message}`);return 1;}
}
if(process.argv[1] && fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url))process.exitCode=main(process.argv.slice(2));
