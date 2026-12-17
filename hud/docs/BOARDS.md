# Boards — one status document, two projections

A **board** is a JSON file that says where a set of things stands and where
each statement came from. It lives in the content tree at
`projects/<project>/boards/<name>.json`, and the HUD shows it as a page at
`projects/<project>/boards/<name>`, rendered from the JSON each time the page
is opened: a mermaid graph of the rows and their edges, a table of the
columns, the notes, and the provenance of every cell that named a source.
Writing a valid file into the folder is all it takes to see it; nothing has to
be rendered first. A JSON that does not validate is shown as its list of
errors, so a broken producer reads as broken rather than as an old page. A `boards` card (shape `boards`, see
[CARDS.md](CARDS.md)) lists every board in the tree and links each to its
page, so no copy of a board needs writing anywhere else.

The JSON is the **agent projection**: a session answers "where is X?" by
reading it, with the source attached, and never by scraping a page. The
markdown is the **human projection**, rendered from the JSON and, for one
thing only, from its sibling boards: a row marked `external` takes its status
and url from the board in the same folder that owns it (see
[A project's boards as a tree](#a-projects-boards-as-a-tree)). `render` and
`build` record that resolved status in the JSON they write, so the two agree
when written; the page re-resolves on every read, so if the owner changes
later, the page follows it before the JSON is rewritten.
Neither is hand-edited; the thing to edit is the producer that writes the
JSON. The HUD itself knows nothing about what a row is. A row may be a
writer, a ticket, a bead, a service, a person's queue; the shape is the same.

## The shape (`hud.board/1`)

```json
{
  "schema": "hud.board/1",
  "title": "Widgets vs the bar",
  "generated": "2026-01-02T03:04:05Z",
  "tags": ["widgets"],
  "sources": [{ "kind": "git", "ref": "example/main@abc1234", "at": "2026-01-02T03:00:00Z" }],
  "columns": [{ "id": "stage", "label": "Staging" }, { "id": "prod", "label": "Prod" }],
  "rows": [
    {
      "id": "w-one", "label": "Widget one", "sub": "owner: someone", "status": "In Progress",
      "url": "https://example.invalid/w-one",
      "cells": {
        "stage": { "value": "shadow", "chip": "shadow", "source": "env/a/main.tf:12", "url": "https://example.invalid/a.tf#L12" },
        "prod":  { "value": "legacy", "source": "not set in env/b (default)" }
      }
    },
    { "id": "EXT-1", "label": "A ticket outside this board", "external": true, "status": "Todo",
      "url": "https://example.invalid/EXT-1" }
  ],
  "edges": [
    { "from": "EXT-1", "to": "w-one", "kind": "inferred", "why": "the ticket's text names this writer as the thing it gates" }
  ],
  "notes": [{ "title": "Risks", "items": ["one sentence per risk"] }]
}
```

| Key | Required | What it is |
| --- | --- | --- |
| `schema` | yes | Always `hud.board/1`. |
| `title` | yes | The page title. |
| `generated` | yes | An ISO-8601 instant, `YYYY-MM-DDThh:mm:ss`, optional fraction, then `Z` or `±hh:mm`; anything looser (`1/2/2026`, a date alone, trailing text) is refused. When the producer ran; the page prints it and the history snapshot is named by it, in UTC. |
| `tags` | no | Extra tags for the page's frontmatter; `board` is always added. |
| `layout` | no | `LR` (default) or `TD`: the direction of the rendered graph. Use `TD` when the graph fans out into many parallel branches. |
| `group_by` | no | A declared column id. Rows are grouped by runs of equal values in that column, in row order (sort the rows to group them; a row with no value groups under `(none)`). The graph becomes an overview, one node per group with its size and status mix, edges between groups folded into one per pair and labelled with their count. Below it, each group is a collapsible section with its own graph and its rows of the table; an edge leaving the group ends at a dashed stub naming the other row. Clicking a group in the overview, or a stub, opens that section. The first section starts open, and a section's graph is drawn when it first opens. |
| `sources` | no | Where the producer looked: `kind` (git, gh, linear, beads, tf, …), `ref`, optional `at`. Listed as a table under the title. |
| `parent` | no | `{"board": "<name>", "row": "<id>"}`: the row on another board of the same project that this board zooms into. See [A project's boards as a tree](#a-projects-boards-as-a-tree). |
| `columns` | no | The table's columns, in order: `id` (used by cells) and `label`. No columns, no table. |
| `rows` | yes | The things. May be empty: a board with nothing on it is a true state ("nothing waiting"), and the page says so instead of drawing an empty graph. `id` is unique and is what edges name; `label`, optional `sub`, free-text `status`, `external` (outside this board, drawn dashed), `url`, and `cells` keyed by column id. |
| `rows[].shape` | no | The node's shape in the graph: `group` (stadium, e.g. an initiative), `box` (rectangle, e.g. a project), `item` (rounded, e.g. an issue) or `gap` (hexagon, known work with no ticket). Anything else is refused; no shape draws the plain rectangle. When a board uses a shape or more than one status class, a legend sampling exactly those is drawn above the graph, in its own block. |
| `rows[].cells.<col>` | no | `value` (string, number, boolean or null), optional `chip` (a short class word shown in a code span), `source` (where the value came from), `url`. |
| `edges` | no | `from`/`to` are row ids. `kind` is `dep` (declared, solid) or `inferred` (dotted, with `why` on the edge). |
| `notes` | no | Sections after the table: `title` plus `items`, one bullet each. |

Unknown keys at any depth are errors, not noise: the page renders only what
the shape declares. `url` fields must be `http(s)`. `validate` reports every
problem, not the first.

## Rendering rules

- **Graph.** Every row is a node labelled `id`, `label`, `status`. The node's
  class is derived from `status` by word, not by a controlled vocabulary:
  `done`/`merged`/`closed` → done, `review`/`progress`/`started` → started,
  anything containing `block` → blocked, else open; `external: true` → external.
  A row with a `url` gets a `click` link (the HUD runs mermaid with
  `securityLevel: antiscript`, which allows links and nothing else). A board
  with one row and no edges draws no graph.
- **Table.** Rows by columns. A cell with a `chip` shows it in a code span
  before the value; a cell or row with a `url` becomes a link. Pipes are
  escaped. No sources in the table: they are below it.
- **Provenance.** One line per row listing `column: source` for every cell
  that said where it came from. This is what lets a number on the page be
  challenged without opening the JSON.
- **Frontmatter.** `type: board`, `date` from `generated`, `tags` with `board`
  first. The tree reader treats the file as a note under the project.

## A project's boards as a tree

Boards in one project often overlap: a broad board lists an item, and a second
board breaks that item into its steps. Two rules keep them from drifting apart.

- **A row has one owner.** A row id is owned by the one board where it is not
  `external`. Any other board that shows it lists it with `"external": true`.
  On that board's page, the row's status and url come from the owning board,
  whatever the reference says, and the row links to the owner ("owned by …").
  Two boards that both own a row would show two statuses for one thing, so
  `hud board check` and `hud lint` report it.
- **A drill-down names its parent.** A board that zooms into one row sets
  `"parent": {"board": "<name>", "row": "<id>"}`. Its page opens with
  "Part of <parent> › <row>", and the parent's table shows "↳ <drill-down>"
  under that row. The parent must be another board in the same project and the
  row must be one it owns. Parents may chain (project → board → drill-down →
  …) but not loop.

Links between boards are read from the boards in the same folder, so a board
and the boards it names should be written on the same host.

## History

The page needs no `render`, but the history does: `render` writes `projects/<project>/boards/.history/<name>/<generated>.json`, the time in UTC as `YYYYMMDD-hhmmssZ` (a dot-directory, so the tree reader lists the board once rather than once per snapshot).
Two generations whose content differs only in `generated` and in each
source's `at` (both are the run's own clock) are the same generation, and the
second is not kept, so a producer run on unchanged inputs adds nothing. Two
different generations stamped with the same second both keep a snapshot: the
later one gets a `-1` suffix (then `-2`, …) rather than overwriting.

Every file is written under a temporary name and renamed into place, so the
HUD, which renders the JSON on every read, never sees half a file. The
snapshot is written before the live JSON: if a write fails, the JSON is still
the previous generation, never one the history lacks. The history is committed with the tree; it is the durable record
of what the board said on each day it changed.

## The verbs

```
hud board validate <file.json>
hud board render <project>/<name> [--from <file.json>] [--root <HUD_ROOT>]
hud board build <project>/<name> [--dry-run] [--root <HUD_ROOT>]
hud board list [--root <HUD_ROOT>]
hud board check [--root <HUD_ROOT>]
```

`build` makes the board from its spec (below) and then writes it as `render`
does. `--dry-run` prints the board and writes nothing. An edge whose end no
block produced is dropped with a warning on stderr rather than failing the
build.

`check` reads every project's boards together. It reports a board that does not
validate, a row owned by more than one board, and a `parent` that names a
missing board, a missing or external row, the board itself, or a loop. It
exits 1 when it finds any. `hud lint` includes the same report.

`render` reads `projects/<project>/boards/<name>.json` unless `--from` names
another file, in which case that file is copied into place first. It refuses
an invalid document before writing anything, then writes the history snapshot
and a `<name>.md` copy of the page for readers outside the HUD (the HUD itself
ignores that copy while the JSON is there and renders from the JSON).

## Building a board from a spec

Most boards need no script of their own. A spec at
`projects/<project>/specs/<name>.json` names the board's shape and an ordered
list of blocks, and `hud board build <project>/<name>` turns it into
`boards/<name>.json`. Specs sit outside `boards/` because every JSON file there
is a board.

```json
{
  "schema": "hud.board-spec/1",
  "title": "Rollout in detail",
  "parent": { "board": "overview", "row": "T-1" },
  "columns": [{ "id": "lane", "label": "Lane" }],
  "group_by": "lane",
  "blocks": [
    { "kind": "rows", "rows": [
      { "id": "A", "label": "Ship the flag", "status": "Done", "cells": { "lane": { "value": "build" } } },
      { "id": "B", "label": "Turn it on", "status": "Todo", "cells": { "lane": { "value": "rollout" } } }
    ] },
    { "kind": "edges", "edges": [{ "from": "A", "to": "B" }] }
  ]
}
```

The top-level keys other than `schema` and `blocks` are copied onto the board:
`title`, `columns`, `layout`, `group_by`, `parent`, `tags`, `notes`. Each block
contributes rows, edges and the sources it read:

| Block | Gives |
|---|---|
| `rows` | rows typed into the spec, with any shape, `external`, `url` and cells |
| `edges` | edges between rows; one with a `why` is `inferred`, one without is `dep` |
| `beads` | the beads named in `ids`, read from the rsry store of `checkout`, as rows, with the dependencies between them as edges |

A `beads` block reads `rsry bead export --jsonl --status all` in `checkout`
(`~` is expanded), which is the listing that carries each bead's
dependencies. Rows keep the order of `ids`; a row's label is the bead's
title and its status is the bead's status in words (`in_progress` →
`In Progress`, `done` and `closed` → `Done`). `epic` names one of the ids:
that row's `sub` is `epic` and the others' is `part of <epic>`. `cells` maps
a column id to a bead field (`status`, `issue_type`, `priority`, `owner`, …);
a `status` cell carries the raw status as its chip. A dependency on a bead
the block does not list is left off. When rsry cannot run, or an id is not
in the store, the row's status says `Unknown: …` and the build warns rather
than fails, so a board with a broken source is visibly broken.

```json
{ "kind": "beads", "checkout": "~/src/project", "epic": "proj-a1", "ids": ["proj-a1", "proj-b2", "proj-c3"],
  "cells": { "status": "status", "type": "issue_type" } }
```

Cells a bead does not carry (an estimate, a linked ticket) go in a `rows`
block after it, naming the same ids.

A later block that names a row an earlier block produced adds to that row
instead of repeating it. That lets a block that only works out a status sit on
top of rows another block listed. A cell with no `source` of its own is
labelled `hand-kept in projects/<project>/specs/<name>.json`, and the board's
`sources` says so, so a typed value never passes for a measured one.

## Writing a producer

A board that a spec can't describe still has a producer: whatever gathers the facts: a script in the project directory
that reads Terraform, asks `gh`, lists beads, pulls a tracker. It writes the
JSON, which is enough for the HUD, and calls `hud board render` when it wants
a history snapshot. Three rules keep boards honest:

1. **Every cell that is a fact carries a `source`.** A mode read from a file
   names the file and line. A state read from an API names the API and the
   object. A value typed by a human names the snapshot it came from and when.
2. **A snapshot is a source, not a fact.** When a producer cannot reach a
   system and reads a hand-kept file instead, the `sources` entry says so with
   its `at`, so staleness is visible on the page.
3. **Edges say why.** A declared dependency is `dep`. A relationship the
   producer concluded from text, timing or convention is `inferred` and
   carries the sentence that justifies it, which the graph draws on the edge.
