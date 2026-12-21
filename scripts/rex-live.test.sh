#!/usr/bin/env bash
# Drives rex-live.sh through a fake rex and checks that follow-up prompts
# recorded on the left pane are sent, in order, to the right pane.
set -euo pipefail

script=$(cd "$(dirname "$0")" && pwd)/rex-live.sh
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

mkdir -p "$work/bin" "$work/state"
cat > "$work/bin/rex" << 'EOF'
#!/usr/bin/env bash
set -euo pipefail
state=${REX_FAKE_STATE:?}
cmd=$1
shift
case "$cmd" in
  window)
    sub=$1
    shift
    case "$sub" in
      ls) cat "$state/windows.json" ;;
      rename)
        label=$2
        python3 - "$state/windows.json" "$label" << 'PY'
import json, sys
path, label = sys.argv[1], sys.argv[2]
doc = json.load(open(path))
doc["windows"][0]["label"] = label
json.dump(doc, open(path, "w"))
PY
        ;;
      close) echo closed > "$state/closed" ;;
      *) echo "fake rex: window $sub" >&2; exit 1 ;;
    esac
    ;;
  run)
    cat > "$state/windows.json" << 'JSON'
{"windows":[{"window_id":"window:1","label":"","blocks":[{"block_id":"block:before","label":"[Before] bug"}]}]}
JSON
    printf '%s\n' '{"block_ids":["block:before"],"window_id":"window:1"}'
    ;;
  split)
    python3 - "$state/windows.json" << 'PY'
import json, sys
path = sys.argv[1]
doc = json.load(open(path))
doc["windows"][0]["blocks"].append({"block_id": "block:after", "label": "[After] bug"})
json.dump(doc, open(path, "w"))
PY
    printf '%s\n' '{"block_ids":["block:after"]}'
    ;;
  send)
    block=""
    while [[ $# -gt 0 ]]; do
      case "$1" in
        -b) block=$2; shift 2 ;;
        *) break ;;
      esac
    done
    if [[ $# -gt 0 ]]; then
      printf '%s' "$*" >> "$state/sent-$block"
    else
      cat >> "$state/sent-$block"
    fi
    printf '\n---\n' >> "$state/sent-$block"
    if [[ $# -eq 0 ]]; then
      printf '%s\n' busy > "$state/phase-$block"
    fi
    ;;
  send-key) ;;
  capture)
    block=""
    while [[ $# -gt 0 ]]; do
      case "$1" in
        -b) block=$2; shift 2 ;;
        *) shift ;;
      esac
    done
    phase=$state/phase-$block
    [[ -f "$phase" ]] || printf '%s\n' settled > "$phase"
    now=$(cat "$phase")
    if [[ "$now" == busy ]]; then
      printf '%s\n' settled > "$phase"
      printf '%s\n' 'Working'
    else
      printf '%s\n' '60.5%/200k'
    fi
    ;;
  *) echo "fake rex: $cmd" >&2; exit 1 ;;
esac
EOF
chmod +x "$work/bin/rex"

export PATH="$work/bin:$PATH"
export REX_BLOCK=block:test
export REX_FAKE_STATE=$work/state
export TMPDIR=$work/tmp
mkdir -p "$TMPDIR"
printf '%s\n' '{"windows":[]}' > "$work/state/windows.json"

"$script" before demo bug "pi --prompt first" >/dev/null
"$script" prompt demo "second prompt" >/dev/null
printf '%s' 'third prompt' | "$script" prompt demo >/dev/null
"$script" after demo bug >/dev/null

python3 - "$work/state/sent-block:before" "$work/state/sent-block:after" << 'PY'
import sys
before, after = (open(p).read() for p in sys.argv[1:])
assert "pi --prompt first" in before, before
assert "second prompt" in before, before
assert "third prompt" in before, before
assert before.index("second prompt") < before.index("third prompt")
assert "pi --prompt first" in after, after
assert "second prompt" in after, after
assert "third prompt" in after, after
order = after.index("pi --prompt first") < after.index("second prompt") < after.index("third prompt")
assert order
print("rex-live prompt replay ok")
PY
