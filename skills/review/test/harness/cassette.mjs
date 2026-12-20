// File replay only. This is test infrastructure, not a review sequencer.
import fs from 'node:fs';
import path from 'node:path';

export function load(directory) {
  const doc = JSON.parse(fs.readFileSync(path.join(directory, 'cassette.json'), 'utf8'));
  if (doc.version !== 1) throw new Error('unsupported cassette version');
  return doc;
}

function inside(root, relative) {
  if (typeof relative !== 'string' || !relative || path.isAbsolute(relative)
      || relative.split(/[\\/]/).some(p => p === '..' || p === '.')) throw new Error(`invalid cassette path: ${relative}`);
  const base = path.resolve(root);
  const target = path.resolve(base, relative);
  if (!target.startsWith(`${base}${path.sep}`)) throw new Error(`path outside cassette root: ${relative}`);
  // Fixtures are ordinary files; a symlink must not redirect a write or read.
  let p = target;
  while (p !== base) {
    if (fs.existsSync(p) && fs.lstatSync(p).isSymbolicLink()) throw new Error(`symlink in cassette path: ${relative}`);
    p = path.dirname(p);
  }
  return target;
}

export function prepare(directory, run, files, evidence = false) {
  if (!Array.isArray(files)) throw new Error('cassette files must be an array');
  const seen = new Set();
  // Resolve and read the entire set before publishing any files.
  return files.map(({ source, target, scope = 'run' }) => {
    if (!['run', 'pr'].includes(scope)) throw new Error(`unknown scope: ${scope}`);
    if (evidence && (scope !== 'run' || !target?.startsWith('evidence/'))) throw new Error('evidence files must be under evidence/');
    if (scope === 'pr' && target !== 'explain.md') throw new Error('only explain.md may be written beside the run');
    const destination = inside(scope === 'pr' ? path.dirname(path.resolve(run)) : run, target);
    if (seen.has(destination)) throw new Error(`duplicate destination: ${target}`);
    seen.add(destination);
    return { destination, name: scope === 'pr' ? `../${target}` : target, bytes: fs.readFileSync(inside(directory, source)) };
  });
}

export function write(destination, bytes) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const tmp = `${destination}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, destination);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function publish(files) {
  for (const { destination, bytes } of files) write(destination, bytes);
  return files.map(f => f.name);
}
