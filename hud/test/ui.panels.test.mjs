// The right column as a stack of collapsible panels, and the loadout moved
// out of it. The page needs a DOM to run, so these check the markup and the
// script's wiring as text, the way cards.ui.test.mjs does.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const html = fs.readFileSync(path.join(import.meta.dirname, "..", "ui", "index.html"), "utf8");
const aside = html.slice(html.indexOf("<aside>"), html.indexOf("</aside>"));

const fn = (name) => {
  const a = html.indexOf(`function ${name}(`);
  assert.ok(a !== -1, `missing function ${name}`);
  return html.slice(a, html.indexOf("\n      }\n", a));
};

test("every panel heading folds its panel, remembered per panel", () => {
  const body = fn("makeCollapsible");
  assert.match(body, /classList\.toggle\("collapsed"/);
  assert.match(body, /aria-expanded/);
  assert.match(body, /tabindex/);
  assert.match(body, /"Enter"/, "the keyboard folds it too");
  assert.match(body, /const key = "hud\.panel\." \+ wrap\.id/, "one key per panel");
  assert.match(body, /foldState\(key\)/, "state is read through the fold helper");
  assert.match(body, /setFoldState\(key,/, "and written through it");
  // A link or button in the heading keeps its own click.
  assert.match(body, /closest\("a, button"\)/);

  // Shell panels at startup, and every panel a card stanza adds.
  assert.match(html, /for \(const wrap of document\.querySelectorAll\("aside \.panel"\)\) makeCollapsible\(wrap\)/);
  assert.match(fn("ensurePanel"), /makeCollapsible\(wrap\)/);

  assert.match(html, /\.panel\.collapsed > \.body \{\s*display: none;/);
});

test("loadout is a settings view off the header, not a panel in the column", () => {
  assert.ok(!aside.includes('id="wrap-loadout"'), "loadout left the aside");
  const dialog = html.slice(html.indexOf('<dialog id="settings"'), html.indexOf("</dialog>"));
  assert.ok(dialog.includes('id="wrap-loadout"'), "loadout lives in the settings dialog");
  assert.match(html, /<button id="open-settings"[^>]*hidden/, "the header button waits for something to show");

  const load = fn("loadLoadout");
  assert.match(load, /paintSettingsButton\(env\)/);
  const paint = fn("paintSettingsButton");
  assert.match(paint, /\.hidden = !env/);
  assert.match(paint, /drift/, "the button says when there is drift");
  assert.match(html, /el\("open-settings"\)\.addEventListener\("click", \(\) => el\("settings"\)\.showModal\(\)\)/);
});
