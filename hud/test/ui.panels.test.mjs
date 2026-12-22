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

test("a tab group folds as one, from a caret or the strip's empty space, remembered per group", () => {
  const body = fn("makeGroupCollapsible");
  assert.match(body, /const key = "hud\.group\." \+ group/, "one key per group");
  assert.match(body, /foldState\(key\)/);
  assert.match(body, /setFoldState\(key,/);
  assert.match(body, /aria-expanded/);
  assert.match(body, /e\.target === strip/, "only the strip's own space, not a tab, folds it");
  assert.match(fn("applyTabs"), /makeGroupCollapsible\(box, group\)/);

  // A folded group hides its cards and keeps the strip, so counts still show.
  assert.match(html, /\.tabs-group\.collapsed > \.panel \{\s*display: none;/);
  assert.ok(!/\.tabs-group\.collapsed > \.tabstrip \{[^}]*display: none/.test(html), "the strip stays");

  // Choosing a tab opens a folded group.
  assert.match(fn("applyTabs"), /if \(box\.classList\.contains\("collapsed"\)\) box\.querySelector\("\.group-fold"\)\.click\(\)/);
});

test("a card inside a group does not fold by itself, and loses a fold saved before it joined", () => {
  assert.match(fn("makeCollapsible"), /parentElement\.classList\.contains\("tabs-group"\)\) return;/);
  const unfold = fn("unfoldPanel");
  assert.match(unfold, /classList\.remove\("collapsed"\)/);
  assert.match(unfold, /"role", "tabindex", "aria-expanded"/);
  assert.match(fn("applyTabs"), /box\.appendChild\(wrap\);\s*unfoldPanel\(wrap\);/);
  assert.match(html, /aside \.tabs-group > \.panel > h2::before \{\s*content: none;/, "no caret on a tab's own heading");
});

test("trackers sort by date (the server's order) or by name, a reader's choice kept per card", () => {
  const table = html.slice(html.indexOf("const SORTS = {"), html.indexOf("function readSort("));
  assert.match(table, /boards: \[\s*\["date", null\],\s*\["name", /, "date first, and it is the server's order");
  const byText = new Function(`${html.match(/const byText = .*;/)[0]} return byText;`)();
  const byName = new Function("byText", `return ${table.match(/\["name", (\(a, b\) => [^\]]+)\]/)[1]};`)(byText);
  const items = [
    { project: "zeta-svc", title: "b" },
    { project: "gamma", title: "Monday" },
    { project: "Alpha", title: "z" },
    { project: "gamma", title: "Gamma in depth" },
    { title: "no project" },
  ];
  assert.deepEqual(
    [...items].sort(byName).map((i) => `${i.project ?? ""}/${i.title}`),
    ["/no project", "Alpha/z", "gamma/Gamma in depth", "gamma/Monday", "zeta-svc/b"],
    "project, then title, ignoring case",
  );

  assert.match(fn("readSort"), /"hud\.sort\." \+ card/);
  assert.match(fn("readSort"), /return modes\[0\]/, "an unknown saved value falls back to the server's order");
  const render = fn("renderCard");
  assert.match(render, /mount\.lastResp = resp/, "a switch click can redraw without a fetch");
  assert.match(render, /items = \[\.\.\.items\]\.sort\(by\)/, "the response's own array is not reordered in place");
  assert.match(fn("paintSort"), /renderCard\(mount\.lastResp, mount\)/);
});

test("a project name links to its page, from a card's project cell and from the tree", () => {
  assert.match(html, /function projectUrl\(name\) \{\s*return "\/p\/" \+ encodeURIComponent\(name\);/);
  const cellDef = html.slice(html.indexOf('        project: ["project"'), html.indexOf('        mode: ["mode"'));
  assert.match(cellDef, /projectLink\(r\.project\)/, "the project cell is a link");
  assert.match(cellDef, /\/\^\[A-Za-z0-9\]\[A-Za-z0-9\._-\]\*\$\/\.test\(r\.project\)/, "only a name that can be a project directory");
  assert.match(html, /section\.name === "projects" && .*\.test\(g\.name\)\) \{\s*const pl = inAppLink\(projectUrl\(g\.name\)/, "the tree's project groups link too");
  assert.match(fn("applyLocation"), /if \(route\.kind === "project"\) return openProject\(route\.project, false\);/);
});

test("the project page reads /api/project, says when there is no such project, and only displays", () => {
  const open = fn("openProject");
  assert.match(open, /fetch\("\/api\/project\?name=" \+ encodeURIComponent\(name\)/);
  assert.match(open, /res\.status === 404/);
  assert.match(open, /showNotFound\(/);
  const view = html.slice(html.indexOf("function projectNode(inv)"), html.indexOf("function closeDoc()"));
  for (const part of ["inv.loose_ends", "inv.cards", "inv.specs", "inv.notes", "inv.prs", "inv.pr_state_as_of"]) {
    assert.ok(view.includes(part), `the page shows ${part}`);
  }
  assert.ok(!/method:\s*"(POST|PUT|DELETE)"/.test(view), "no verb but GET");
});

test("three columns: a nav of projects and sections, the content, the live column", () => {
  assert.match(html, /<main>\s*(<!--[\s\S]*?-->\s*)?<nav id="nav"/, "the nav is the first column");
  assert.match(html, /grid-template-columns: var\(--nav-w\) minmax\(0, 1fr\) var\(--aside-w\)/);
  assert.match(html, /--nav-w: 220px;\s*--aside-w: 340px;/, "the defaults are the old widths");
  assert.match(fn("loadProjects"), /fetch\("\/api\/projects"/);
  const nav = fn("renderNav");
  assert.match(nav, /projectUrl\(g\.name\)/, "a project links to its page");
  assert.match(nav, /!byName\.has\(g\.name\)\) continue/, "a mounted group with no project folder is left out");
  assert.match(nav, /sum\.quiet \? quiet : live/, "a quiet project folds; a live one is a line");
  assert.match(nav, /document\.createElement\("details"\)/, "the quiet ones sit under one fold");
  assert.match(nav, /showSection\(section\.name\)/, "a section is one line that opens it in the tree");
  assert.ok(!/for \(const e of section\.entries\)/.test(nav), "the nav lists no entries, however short the section");
  assert.match(fn("markNav"), /#nav-quiet/, "a quiet project on screen opens its fold");
  assert.match(fn("markNav"), /aria-current/);
  assert.match(fn("markNav"), /\/\^\\\/n\\\/projects\\\//, "a note in a project marks the project");
  assert.match(fn("applyLocation"), /markNav\(\)/);
  const home = fn("renderHome");
  assert.match(home, /projectLink\(p\.project\)/);
  assert.match(home, /listView\.prepend\(box\)/, "the table sits above the tree");
  assert.ok(!/method:\s*"(POST|PUT|DELETE)"/.test(nav + home), "no verb but GET");
});

test("the side columns collapse from the header and resize from their edges, kept per reader", () => {
  assert.match(html, /<button id="toggle-nav"/);
  assert.match(html, /<button id="toggle-aside"/);
  assert.match(html, /class="col-grip nav"/);
  assert.match(html, /class="col-grip aside"/);
  assert.match(html, /main\.nav-collapsed \{\s*--nav-w: 0px;/);
  assert.match(html, /main\.aside-collapsed \{\s*--aside-w: 0px;/);
  const cols = fn("setupColumns");
  assert.match(cols, /setPointerCapture/, "a drag keeps the pointer");
  assert.match(cols, /writeWidth\(col/, "the width is remembered");
  assert.match(cols, /setFoldState\(COL\[col\]\.key \+ "\.open"/, "and whether it is shown");
  assert.match(cols, /dblclick/, "double-click resets");
  assert.match(fn("readWidth"), /v >= COL\[col\]\.min && v <= COL\[col\]\.max/, "a stored width outside the bounds is ignored");
  assert.ok(!/method:\s*"(POST|PUT|DELETE)"/.test(cols), "layout is the browser's; nothing reaches the server");
});

test("a panel's heading has a toggle that lifts its height cap, kept per panel", () => {
  const mc = fn("makeCollapsible");
  assert.match(mc, /"hud\.panel\.full\." \+ wrap\.id/);
  assert.match(mc, /e\.stopPropagation\(\)/, "the toggle does not also fold the panel");
  assert.match(html, /\.panel\.full > \.body \{\s*max-height: none;/);
});
