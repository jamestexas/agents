#!/usr/bin/env bash
# relay.sh: message Claude sessions on other hosts through `hud mail`.
#
#   relay.sh send <host>[/<session>] <message...>   (or "-" to read stdin)
#   relay.sh inbox                                   mail for this session and host
#   relay.sh show <id>
#   relay.sh reply <id> <message...>                 mark done, reply to the sender
#   relay.sh whoami                                  this session's name
#
# A thin layer over the hud CLI (session mail: hud/docs/CLI.md). It adds one
# thing hud can't know from a plain shell: the name of the Claude session
# running it.
# That comes from walking up this process's ancestors to the Claude process
# and reading `name` from ~/.claude/sessions/<pid>.json. It is passed as
# --from-session so replies route back to this session, and as --session so
# the inbox shows this session's mail.
#
# A session with no usable name (letters, digits, - and _) still sends, but
# replies arrive as host-wide notices; /rename the session to fix that.
#
# Transport is the HUD sync (GCS): no ssh, nothing typed into another pane.
set -euo pipefail

usage="usage: relay.sh send <host>[/<session>] <message...> | inbox | show <id> | reply <id> <message...> | whoami"
hud=${RELAY_HUD:-hud}
sessions_dir=${CLAUDE_CONFIG_DIR:-$HOME/.claude}/sessions

self_name() {
  local p=$$ name
  while [ -n "$p" ] && [ "$p" -gt 1 ]; do
    if [ -f "$sessions_dir/$p.json" ]; then
      name=$(jq -r '.name // empty' "$sessions_dir/$p.json")
      case $name in
        ""|*[!A-Za-z0-9_-]*) return 1 ;;
        *) printf '%s\n' "$name"; return 0 ;;
      esac
    fi
    p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')
  done
  return 1
}

no_name() {
  echo "relay: this session has no usable name (letters, digits, - and _); /rename it so replies reach it" >&2
}

[ $# -ge 1 ] || { echo "$usage" >&2; exit 2; }
cmd=$1; shift
me=$(self_name || true)

case $cmd in
  whoami)
    [ -n "$me" ] || { no_name; exit 1; }
    echo "$me"
    ;;
  send)
    [ $# -ge 2 ] || { echo "$usage" >&2; exit 2; }
    to=$1; shift
    if [ "$*" = - ]; then body=$(cat); else body=$*; fi
    [ -n "${body//[[:space:]]/}" ] || { echo "relay: empty message" >&2; exit 2; }
    subject=$(printf '%s\n' "$body" | sed -n '/[^[:space:]]/{p;q;}' | cut -c1-60)
    [ -n "$me" ] || no_name
    # shellcheck disable=SC2086 # the subject is deliberately split into words, as hud takes it
    printf '%s\n' "$body" | "$hud" mail send "$to" $subject ${me:+--from-session "$me"}
    ;;
  inbox)
    if [ -n "$me" ]; then "$hud" mail --session "$me"; else no_name; "$hud" mail; fi
    ;;
  show)
    [ $# -eq 1 ] || { echo "$usage" >&2; exit 2; }
    "$hud" mail show "$1"
    ;;
  reply)
    [ $# -ge 2 ] || { echo "$usage" >&2; exit 2; }
    id=$1; shift
    "$hud" mail 'done' "$id" "$*"
    ;;
  *)
    echo "$usage" >&2; exit 2 ;;
esac
