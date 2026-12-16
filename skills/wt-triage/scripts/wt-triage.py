#!/usr/bin/env python3
"""wt-triage: classify every worktree of a git repo as REMOVE / REVIEW / KEEP.

Read-only. Deletes nothing, fetches nothing, writes nothing but stdout.

  wt-triage.py [REPO_DIR] [--gh OWNER/NAME]

REPO_DIR defaults to the current directory (any checkout or worktree of the
repo). --gh defaults to the `upstream` remote, else `origin`.

Verdicts:
  KEEP   a process has its cwd inside it; or it holds ignored runtime state
         (.state/, *.tfstate*, terraform.tfstate.d/, .env*), which
         `git worktree remove` would delete silently; or its PR is open.
  REMOVE PR merged or closed, no tracked or untracked changes, nothing
         unpushed, no ignored runtime state, nothing running inside.
  REVIEW anything else (no PR, uncommitted, unpushed). `why` says which.

Output: TSV on stdout, one row per worktree, header first. The main checkout
is never listed.
"""
import argparse
import json
import os
import re
import subprocess
import time

STATE_MARKERS = (".tfstate", "terraform.tfstate.d")


def run(*args, cwd=None):
    r = subprocess.run(args, cwd=cwd, capture_output=True, text=True)
    return r.stdout.strip() if r.returncode == 0 else None


def gh_repo_from_remotes(repo):
    for remote in ("upstream", "origin"):
        url = run("git", "-C", repo, "remote", "get-url", remote)
        if url:
            m = re.search(r"github\.com[:/]([^/]+/[^/]+?)(?:\.git)?$", url)
            if m:
                return m.group(1)
    return None


def is_runtime_state(path):
    p = path.rstrip("/")
    parts = p.split("/")
    return (".state" in parts or any(m in p for m in STATE_MARKERS)
            or parts[-1].startswith(".env"))


def issue_key(branch):
    # abc-123-foo, abc456, xyz-7890 -> ABC-123, ABC-456, XYZ-7890
    m = re.search(r"(?:^|[/_-])([a-z]{2,6})-?(\d{2,6})(?:[^0-9]|$)", branch or "", re.I)
    return f"{m.group(1).upper()}-{m.group(2)}" if m else "-"


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("repo", nargs="?", default=".")
    ap.add_argument("--gh", help="GitHub OWNER/NAME for PR lookup")
    a = ap.parse_args()

    repo = run("git", "-C", a.repo, "rev-parse", "--path-format=absolute", "--git-common-dir")
    if not repo:
        raise SystemExit(f"not a git repo: {a.repo}")
    main_checkout = os.path.realpath(os.path.dirname(repo))
    gh = a.gh or gh_repo_from_remotes(main_checkout)

    # worktrees
    wts, cur = [], {}
    for line in (run("git", "-C", main_checkout, "worktree", "list", "--porcelain") or "").splitlines() + [""]:
        if not line:
            if cur:
                wts.append(cur)
            cur = {}
        elif line.startswith("worktree "):
            cur["path"] = line[9:]
        elif line.startswith("branch "):
            cur["branch"] = line[7:].removeprefix("refs/heads/")
        elif line.startswith("prunable"):
            cur["prunable"] = True
    wts = [w for w in wts if os.path.realpath(w["path"]) != main_checkout]

    # my PRs by head branch: prefer OPEN, else newest
    by_branch = {}
    if gh:
        prs = json.loads(run("gh", "pr", "list", "-R", gh, "--author", "@me", "--state", "all",
                             "--limit", "1000", "--json", "headRefName,state,number,headRefOid") or "[]")
        for p in sorted(prs, key=lambda p: p["number"]):
            old = by_branch.get(p["headRefName"])
            if not old or old["state"] != "OPEN":
                by_branch[p["headRefName"]] = p

    # cwd of every running process
    out = run("lsof", "-a", "-d", "cwd", "-Fn") or ""
    cwds = [os.path.realpath(l[1:]) for l in out.splitlines() if l.startswith("n/")]

    home = os.path.expanduser("~")
    print("verdict\tworktree\tbranch\tissue\tpr\tdirty\tunpushed\tin_use\tlast_commit\twhy")
    rows = []
    for w in wts:
        path, br = w["path"], w.get("branch")
        if w.get("prunable") or not os.path.isdir(path):
            rows.append(("REMOVE", path, br or "(detached)", issue_key(br), "-", 0, 0, False, "-",
                         "directory gone: git worktree prune"))
            continue
        pr = by_branch.get(br) if br else None
        pr_label = f'{pr["state"]} #{pr["number"]}' if pr else "no PR"

        status = (run("git", "-C", path, "status", "--porcelain", "--ignored") or "").splitlines()
        dirty = sum(1 for l in status if not l.startswith("!! "))
        runtime_state = [l[3:] for l in status if l.startswith("!! ") and is_runtime_state(l[3:])]

        excl = ["--remotes"]
        if pr and run("git", "-C", path, "cat-file", "-e", pr["headRefOid"]) is not None:
            excl.append(pr["headRefOid"])  # commits in the PR count as pushed
        unpushed = int(run("git", "-C", path, "rev-list", "--count", "HEAD", "--not", *excl) or 0)

        rp = os.path.realpath(path)
        in_use = any(c == rp or c.startswith(rp + "/") for c in cwds)
        ts = int(run("git", "-C", path, "log", "-1", "--format=%ct") or 0)
        age = f"{(time.time() - ts) / 86400:.0f}d" if ts else "-"

        keep = []
        if in_use:
            keep.append("a process is running in it")
        if runtime_state:
            keep.append("holds ignored runtime state: " + ", ".join(runtime_state[:3]))
        if pr and pr["state"] == "OPEN":
            keep.append("PR open")

        if keep:
            verdict, why = "KEEP", "; ".join(keep)
        elif pr and pr["state"] in ("MERGED", "CLOSED") and dirty == 0 and unpushed == 0:
            verdict, why = "REMOVE", f'PR {pr["state"].lower()}, clean, all pushed'
        else:
            reasons = []
            if not pr:
                reasons.append("no PR")
            if dirty:
                reasons.append(f"{dirty} uncommitted")
            if unpushed:
                reasons.append(f"{unpushed} unpushed")
            verdict, why = "REVIEW", ", ".join(reasons) or "?"
        rows.append((verdict, path, br or "(detached)", issue_key(br), pr_label, dirty, unpushed,
                     in_use, age, why))

    order = {"REMOVE": 0, "REVIEW": 1, "KEEP": 2}
    for r in sorted(rows, key=lambda r: (order[r[0]], r[1])):
        print("\t".join(str(x) for x in (r[0], r[1].replace(home, "~"), *r[2:])))


if __name__ == "__main__":
    main()
