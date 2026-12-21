#!/usr/bin/env bash
# Live before/after proof in Rex panes: one tab per issue, a [Before] pane that
# reproduces it, and after the fix an [After] pane in the same tab running the
# same command and the same follow-up prompts. Workflow: SKILL.md next to this script.
set -euo pipefail

repo_root=$(cd "$(dirname "$0")/.." && pwd)
state_dir="${TMPDIR:-/tmp}/rex-live"
mkdir -p "$state_dir"

die() { echo "rex-live.sh: $*" >&2; exit 1; }

usage() {
  cat >&2 <<'EOF'
Usage:
  rex-live.sh before SLUG DESC [COMMAND]  new tab SLUG; pane labeled "[Before] DESC"; runs COMMAND in it
  rex-live.sh prompt SLUG [TEXT]          record TEXT and send it to the [Before] pane. No TEXT reads stdin.
  rex-live.sh after SLUG DESC [COMMAND]   "[After] DESC" pane split right in that tab; COMMAND defaults to the recorded before command. Then sends recorded prompts.
  rex-live.sh replay SLUG                 send recorded prompts to the [After] pane, after the pane settles
  rex-live.sh capture SLUG [LINES]        print recent output of every pane in tab SLUG (default 25 lines)
  rex-live.sh close SLUG                  close tab SLUG
EOF
  exit 2
}

require_rex() {
  [[ -n "${REX_BLOCK:-}" ]] || die "not inside a Rex terminal (\$REX_BLOCK unset), so the user has nothing to watch"
}

window_of() { # SLUG -> window_id, fails when no tab has that label
  local out
  out=$(rex window ls --json | jq -r --arg slug "$1" '[.windows[] | select(.label == $slug)][0].window_id // empty')
  [[ -n "$out" ]] || return 1
  printf '%s\n' "$out"
}

before_block_of() { # WINDOW_ID -> block_id of the "[Before]" pane
  rex window ls --json | jq -r --arg w "$1" '
    [.windows[] | select(.window_id == $w)][0]
    | [.. | objects | select(.block_id? and .label?) | select(.label | startswith("[Before]"))]
    | .[0].block_id // empty'
}

after_block_of() { # WINDOW_ID -> block_id of the "[After]" pane
  rex window ls --json | jq -r --arg w "$1" '
    [.windows[] | select(.window_id == $w)][0]
    | [.. | objects | select(.block_id? and .label?) | select(.label | startswith("[After]"))]
    | .[0].block_id // empty'
}

panes_of() { # WINDOW_ID -> "block_id<TAB>label" lines, [Before] first, [After] second
  rex window ls --json | jq -r --arg w "$1" '
    [.windows[] | select(.window_id == $w)][0]
    | [.. | objects | select(.block_id? and .label?)]
    | unique_by(.block_id)
    | sort_by(if (.label | startswith("[Before]")) then 0
              elif (.label | startswith("[After]")) then 1
              else 2 end)
    | .[] | "\(.block_id)\t\(.label)"'
}

run_in_pane() { # BLOCK_ID COMMAND (empty COMMAND leaves the pane at its prompt)
  local block=$1 cmd=$2
  [[ -n "$cmd" ]] || return 0
  sleep 0.6 # let the pane's bash start reading the pty; input buffers meanwhile
  rex send -b "$block" "$cmd"
  rex send-key -b "$block" enter
}

prompts_dir() { # SLUG
  printf '%s/%s.prompts\n' "$state_dir" "$1"
}

send_file() { # BLOCK_ID FILE
  rex send -b "$1" < "$2"
  rex send-key -b "$1" enter
}

screen_of() { # BLOCK_ID
  rex capture -b "$1" --trim 2>/dev/null || true
}

screen_busy() {
  grep -q -E 'Working|Auto-compacting|Context overflow detected|Retrying \(' <<<"$1"
}

screen_settled() {
  grep -q -E '[0-9]+(\.[0-9]+)?%/|\?/' <<<"$1"
}

wait_ready() { # BLOCK_ID
  local block=$1 i screen
  for i in $(seq 1 150); do
    screen=$(screen_of "$block")
    if ! screen_busy "$screen" && screen_settled "$screen"; then
      return 0
    fi
    sleep 2
  done
  echo "rex-live.sh: timed out waiting for the pane to settle" >&2
  printf '%s\n' "$screen" | tail -n 15 >&2
  return 1
}

wait_turn() { # BLOCK_ID
  local block=$1 i screen
  for i in $(seq 1 20); do
    screen=$(screen_of "$block")
    if screen_busy "$screen"; then
      break
    fi
    sleep 1
  done
  if screen_busy "$screen"; then
    for i in $(seq 1 150); do
      screen=$(screen_of "$block")
      if ! screen_busy "$screen" && screen_settled "$screen"; then
        return 0
      fi
      sleep 2
    done
  elif ! screen_busy "$screen" && screen_settled "$screen"; then
    return 0
  fi
  echo "rex-live.sh: timed out waiting for a prompt to finish" >&2
  printf '%s\n' "$screen" | tail -n 15 >&2
  return 1
}

replay_prompts() { # SLUG BLOCK_ID
  local slug=$1 block=$2 dir file count=0
  dir=$(prompts_dir "$slug")
  [[ -d "$dir" ]] || return 0
  local files=()
  while IFS= read -r file; do
    [[ -n "$file" ]] || continue
    files+=("$file")
  done < <(find "$dir" -name '[0-9][0-9][0-9].txt' | sort)
  [[ ${#files[@]} -gt 0 ]] || return 0
  wait_ready "$block" || return 1
  for file in "${files[@]}"; do
    count=$((count + 1))
    echo "rex-live.sh: sending recorded prompt $count" >&2
    send_file "$block" "$file"
    wait_turn "$block" || return 1
  done
  echo "rex-live.sh: sent $count follow-up prompts" >&2
}

open_before() { # SLUG DESC [COMMAND]
  require_rex
  local slug=$1 desc=$2 cmd=${3:-}
  if window_of "$slug" >/dev/null; then
    die "tab '$slug' already exists. Run 'after $slug ...' for the post-fix pane, or 'close $slug' first."
  fi
  rm -rf "$(prompts_dir "$slug")"
  local created block win
  created=$(rex run --label "[Before] $desc" -c "$repo_root" --json -- bash)
  block=$(printf '%s' "$created" | jq -er '.block_ids[0]')
  win=$(printf '%s' "$created" | jq -er '.window_id')
  rex window rename "$win" "$slug"
  if [[ -n "$cmd" ]]; then printf '%s\n' "$cmd" > "$state_dir/$slug.cmd"; fi
  run_in_pane "$block" "$cmd"
  printf 'tab=%s\nwindow_id=%s\nbefore_block=%s\n' "$slug" "$win" "$block"
}

open_prompt() { # SLUG [TEXT]
  require_rex
  local slug=$1
  shift
  local win before dir n file
  win=$(window_of "$slug") || die "no tab '$slug'. Run 'before $slug DESC [COMMAND]' first."
  before=$(before_block_of "$win")
  [[ -n "$before" ]] || die "no [Before] pane left in tab '$slug'"
  dir=$(prompts_dir "$slug")
  mkdir -p "$dir"
  n=$(find "$dir" -name '[0-9][0-9][0-9].txt' | wc -l | tr -d ' ')
  n=$((n + 1))
  file=$(printf '%s/%03d.txt' "$dir" "$n")
  if [[ $# -gt 0 ]]; then
    printf '%s' "$*" > "$file"
  else
    cat > "$file"
  fi
  [[ -s "$file" ]] || die "empty prompt"
  send_file "$before" "$file"
  printf 'tab=%s\nprompt=%s\nbefore_block=%s\n' "$slug" "$n" "$before"
}

open_after() { # SLUG DESC [COMMAND]
  require_rex
  local slug=$1 desc=$2 cmd=${3:-}
  local win before
  win=$(window_of "$slug") || die "no tab '$slug'. Run 'before $slug DESC [COMMAND]' first."
  before=$(before_block_of "$win")
  [[ -n "$before" ]] || die "no [Before] pane left in tab '$slug'"
  if [[ -z "$cmd" ]]; then
    cmd=$(cat "$state_dir/$slug.cmd" 2>/dev/null) || true
    [[ -n "$cmd" ]] || die "no recorded before command for '$slug'; pass COMMAND explicitly"
    echo "rex-live.sh: reusing before command: $cmd" >&2
  fi
  local created block
  created=$(rex split -b "$before" --split=right --label "[After] $desc" -c "$repo_root" --json -- bash)
  block=$(printf '%s' "$created" | jq -er '.block_ids[0]')
  run_in_pane "$block" "$cmd"
  printf 'tab=%s\nafter_block=%s\n' "$slug" "$block"
  replay_prompts "$slug" "$block"
}

replay_only() { # SLUG
  require_rex
  local slug=$1 win after
  win=$(window_of "$slug") || die "no tab '$slug'"
  after=$(after_block_of "$win")
  [[ -n "$after" ]] || die "no [After] pane in tab '$slug'. Run 'after $slug DESC' first."
  replay_prompts "$slug" "$after"
}

capture_panes() { # SLUG [LINES]
  require_rex
  local slug=$1 lines=${2:-25}
  local win
  win=$(window_of "$slug") || die "no tab '$slug'"
  local block label
  while IFS=$'\t' read -r block label; do
    echo "===== $label ($block) ====="
    rex capture -b "$block" --trim 2>/dev/null | tail -n "$lines" || true
    echo
  done < <(panes_of "$win")
}

close_tab() { # SLUG
  require_rex
  local slug=$1
  local win
  win=$(window_of "$slug") || die "no tab '$slug'"
  rex window close "$win"
  rm -f "$state_dir/$slug.cmd"
  rm -rf "$(prompts_dir "$slug")"
  echo "closed tab '$slug'"
}

case "${1:-}" in
  before)  shift; [[ $# -ge 2 && $# -le 3 ]] || usage; open_before "$@" ;;
  prompt)  shift; [[ $# -ge 1 ]] || usage; open_prompt "$@" ;;
  after)   shift; [[ $# -ge 2 && $# -le 3 ]] || usage; open_after "$@" ;;
  replay)  shift; [[ $# -eq 1 ]] || usage; replay_only "$@" ;;
  capture) shift; [[ $# -ge 1 && $# -le 2 ]] || usage; capture_panes "$@" ;;
  close)   shift; [[ $# -eq 1 ]] || usage; close_tab "$@" ;;
  *) usage ;;
esac
