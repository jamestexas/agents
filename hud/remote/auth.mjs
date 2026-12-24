// An access token for Cloud Storage, from the first source that has one, in
// the order Google's own client libraries use:
//
//   1. application default credentials: $GOOGLE_APPLICATION_CREDENTIALS, else
//      ~/.config/gcloud/application_default_credentials.json. Only the
//      `authorized_user` type (what `gcloud auth application-default login`
//      writes) is supported; anything else is refused by name.
//   2. the metadata server, on a GCE VM or workstation ($GCE_METADATA_HOST
//      moves it, as it does for Google's libraries).
//   3. `gcloud auth print-access-token`.
//
// `auth` picks one source instead of the order: "adc", "metadata" or
// "gcloud" ("auto", the default, is the order). A machine syncing unattended
// wants "metadata": an expired personal login there cannot be renewed by the
// loop, and in "auto" a credentials file that exists is used, not skipped.
//
// A token is reused until a minute before it expires. Tokens never appear in
// an error message.

import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";

import { AUTH_MODES } from "./config.mjs";

// The modes are listed in config.mjs, which checks [remote] auth by them.
// They stay exported from here.
export { AUTH_MODES };

const MARGIN_MS = 60_000;
const GCLOUD_TTL_S = 300;

function defaultExec(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 30_000 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

export function tokenSource({ env = process.env, fetch = globalThis.fetch, exec = defaultExec, now = Date.now, auth = "auto" } = {}) {
  if (!AUTH_MODES.includes(auth)) throw new Error(`[remote] auth must be one of ${AUTH_MODES.join(", ")}: ${JSON.stringify(auth)}`);
  let cached = null; // {token, until}

  async function fromAdc() {
    const explicit = env.GOOGLE_APPLICATION_CREDENTIALS;
    const file = explicit || (env.HOME ? path.join(env.HOME, ".config", "gcloud", "application_default_credentials.json") : null);
    if (!file) return null;
    let raw;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch {
      if (explicit) throw new Error(`GOOGLE_APPLICATION_CREDENTIALS names ${file}, which cannot be read`);
      return null;
    }
    const cred = JSON.parse(raw);
    if (cred.type !== "authorized_user") {
      throw new Error(`application default credentials of type ${cred.type} are not supported; run 'gcloud auth application-default login' or unset GOOGLE_APPLICATION_CREDENTIALS`);
    }
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: cred.client_id,
        client_secret: cred.client_secret,
        refresh_token: cred.refresh_token,
      }).toString(),
    });
    if (!res.ok) {
      let code = "";
      try {
        const e = await res.json();
        code = [e.error, e.error_description].filter(Boolean).join(": ");
      } catch {
        code = "";
      }
      throw new Error(
        `token exchange for ${file} failed: HTTP ${res.status}${code ? ` (${code})` : ""}; ` +
          "run 'gcloud auth application-default login', or set [remote] auth = \"metadata\" to use this machine's service account",
      );
    }
    const j = await res.json();
    return { token: j.access_token, ttl: Number(j.expires_in) || GCLOUD_TTL_S };
  }

  async function fromMetadata() {
    const host = env.GCE_METADATA_HOST || "metadata.google.internal";
    const res = await fetch(`http://${host}/computeMetadata/v1/instance/service-accounts/default/token`, {
      headers: { "Metadata-Flavor": "Google" },
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    return { token: j.access_token, ttl: Number(j.expires_in) || GCLOUD_TTL_S };
  }

  async function fromGcloud() {
    const out = String(await exec("gcloud", ["auth", "print-access-token"])).trim();
    if (!out) throw new Error("printed no token");
    return { token: out, ttl: GCLOUD_TTL_S };
  }

  const only = { adc: fromAdc, metadata: fromMetadata, gcloud: fromGcloud }[auth];

  return async function token() {
    if (cached && now() < cached.until) return cached.token;
    if (only) {
      let got;
      try {
        got = await only();
      } catch (err) {
        throw new Error(`[remote] auth = "${auth}": ${err.message}`);
      }
      if (!got) throw new Error(`[remote] auth = "${auth}": no credentials found`);
      cached = { token: got.token, until: now() + got.ttl * 1000 - MARGIN_MS };
      return cached.token;
    }
    const tried = [];
    let got = null;
    try {
      got = await fromAdc();
      if (!got) tried.push("application default credentials: none found");
    } catch (err) {
      // A credentials file that exists but is wrong is a configuration error
      // to fix, not a reason to quietly use some other identity.
      throw new Error(`application default credentials: ${err.message}`);
    }
    for (const [label, fn] of [["metadata server", fromMetadata], ["gcloud", fromGcloud]]) {
      if (got) break;
      try {
        got = await fn();
      } catch (err) {
        tried.push(`${label}: ${err.message}`);
      }
    }
    if (!got) throw new Error(`no Google credentials found; tried ${tried.join("; ")}`);
    cached = { token: got.token, until: now() + got.ttl * 1000 - MARGIN_MS };
    return cached.token;
  };
}
