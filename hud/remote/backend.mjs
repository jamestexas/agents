// A remote is where one machine's tree is copied to and another's is read
// from. The sync logic (sync.mjs) knows only this interface, so the storage
// behind it is a URL scheme and nothing else:
//
//   list(prefix) -> [{name, size, md5}]   every object whose name starts with prefix
//   get(name)    -> Buffer
//   put(name, Buffer)
//   del(name)                             absent is not an error
//
// `md5` is base64 of the raw digest, the form GCS reports in md5Hash, so a
// listing can be compared with local files without downloading anything.
//
// file:// is a real backend, not a test double: a shared or mounted directory
// works as a remote. gs:// is Google Cloud Storage (gcs.mjs).

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

import { gcsBackend } from "./gcs.mjs";

export function md5(buf) {
  return createHash("md5").update(buf).digest("base64");
}

/**
 * Open the backend a remote URL names. `deps` is passed through to the
 * backend (gcs.mjs takes an endpoint, a fetch and a token source).
 */
export function openBackend(url, deps = {}) {
  const { auth, ...rest } = deps;
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`remote url is not a URL: ${url}`);
  }
  if (u.protocol === "file:") return fileBackend(fileURLToPath(u));
  if (u.protocol === "gs:") {
    if (!u.hostname) throw new Error(`remote url names no bucket: ${url}`);
    return gcsBackend({ bucket: u.hostname, base: u.pathname.replace(/^\/+|\/+$/g, ""), auth, ...rest });
  }
  throw new Error(`remote url scheme ${u.protocol} is not supported (use gs:// or file://)`);
}

function fileBackend(root) {
  const abs = (name) => {
    const p = path.resolve(root, name);
    if (p !== root && !p.startsWith(root + path.sep)) throw new Error(`unsafe object name: ${name}`);
    return p;
  };
  return {
    async list(prefix) {
      const out = [];
      const walk = (dir, rel) => {
        let ents;
        try {
          ents = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const d of ents) {
          const r = rel ? `${rel}/${d.name}` : d.name;
          const p = path.join(dir, d.name);
          if (d.isDirectory()) walk(p, r);
          else if (d.isFile() && r.startsWith(prefix)) {
            const buf = fs.readFileSync(p);
            out.push({ name: r, size: buf.length, md5: md5(buf) });
          }
        }
      };
      walk(root, "");
      return out;
    },
    async get(name) {
      return fs.readFileSync(abs(name));
    },
    async put(name, buf) {
      const p = abs(name);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      const tmp = `${p}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, p);
    },
    async del(name) {
      fs.rmSync(abs(name), { force: true });
    },
  };
}
