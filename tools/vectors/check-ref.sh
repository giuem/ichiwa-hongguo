#!/bin/sh
# check-ref.sh UPSTREAM_DIR checks that tools/vectors/ref is openhongguo, as
# checked out in UPSTREAM_DIR at the tag in UPSTREAM, but for the copyright
# header, the import paths and the export.go files that expose internals to
# the vector generator. The lines of upstream signing code that export.go
# repeats, rather than calls, are checked against the functions they come
# from.
set -eu
up=$(cd "$1" && pwd)
ref=$(cd "$(dirname "$0")/ref" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
status=0
cd "$ref"
for f in $(find . -name '*.go' | sort); do
  case "$f" in
    */export.go) continue ;;
    ./drm/*) src="$up/internal/drm/${f#./drm/}" ;;
    ./protocol/*) src="$up/internal/protocol/${f#./protocol/}" ;;
    ./sdk/model/*) src="$up/sdk/model/${f#./sdk/model/}" ;;
    *) echo "unexpected file $f"; status=1; continue ;;
  esac
  if [ ! -f "$src" ]; then
    echo "$f is not in openhongguo"
    status=1
    continue
  fi
  head -2 "$f" | grep -q '^// Derived from github.com/beilunyang/openhongguo ' || {
    echo "$f lacks the header"
    status=1
  }
  if [ -n "$(sed -n 3p "$f")" ]; then
    echo "$f: line 3, after the header, is not empty"
    status=1
  fi
  tail -n +4 "$f" |
    sed -e 's#"vectors/ref/sdk/model"#"github.com/beilunyang/openhongguo/sdk/model"#' \
      -e 's#"vectors/ref/protocol#"github.com/beilunyang/openhongguo/internal/protocol#' \
      -e 's#"vectors/ref/drm"#"github.com/beilunyang/openhongguo/internal/drm"#' >"$tmp/a.go"
  if ! diff -u "$src" "$tmp/a.go"; then
    echo "$f differs from openhongguo"
    status=1
  fi
done

# body FILE FUNC prints the body of func FUNC in FILE, one statement a line,
# without indentation, comments or blank lines.
body() {
  awk -v name="$2" '
    !on && index($0, "func " name "(") == 1 { on = 1; next }
    on && /^}/ { exit }
    on {
      sub(/^[ \t]+/, "")
      if ($0 == "" || $0 ~ /^\/\//) next
      print
    }
  ' "$1"
}

# within A B succeeds when the lines of B are lines of A, together and in order.
within() {
  awk '
    NR == FNR { a[++n] = $0; next }
    { b[++m] = $0 }
    END {
      if (m == 0) exit 1
      for (i = 0; i + m <= n; i++) {
        ok = 1
        for (j = 1; j <= m; j++) if (a[i + j] != b[j]) { ok = 0; break }
        if (ok) exit 0
      }
      exit 1
    }
  ' "$1" "$2"
}

# repeats EXPORTED UPSTREAM_FILE UPSTREAM_FUNC [SED_EXPORTED [SED_UPSTREAM]]
# checks that the body of EXPORTED in protocol/sign/export.go, edited by
# SED_EXPORTED, is found together and in order in the body of UPSTREAM_FUNC,
# edited by SED_UPSTREAM.
repeats() {
  body "$ref/protocol/sign/export.go" "$1" | sed -e "${4:-}" >"$tmp/mine"
  body "$up/internal/protocol/sign/$2" "$3" | sed -e "${5:-}" >"$tmp/theirs"
  if [ ! -s "$tmp/theirs" ]; then
    echo "export.go: $3 is not in openhongguo's $2"
    status=1
  elif ! within "$tmp/theirs" "$tmp/mine"; then
    echo "export.go: $1 no longer repeats $3 in openhongguo's $2:"
    diff -u "$tmp/theirs" "$tmp/mine" || true
    status=1
  fi
}

# SignPlaybackPOSTFixed is SignPlaybackPOST with the nonces given, keeping
# x-medusa (openhongguo#25).
repeats SignPlaybackPOSTFixed playback.go SignPlaybackPOST \
  's/argusNonce/randUint32()/; s/ladonNonce/randUint32()/; s/body, &ent)$/body, entropy)/' \
  '/^delete(headers, "x-medusa")$/d'
# ArgusHeader takes the body the way SignPlaybackPOST does; the AID, which
# SignPlaybackPOST works out between the two, it is given.
repeats ArgusHeader playback.go SignPlaybackPOST \
  's/^return argusHeader(query, bodyMD5, ts, nonce, aid, deviceID, installID)$/headers["x-argus"] = argusHeader(query, bodyMD5, ts, randUint32(), aid, queryValue(query, "device_id"), queryValue(query, "iid"))/' \
  '/^aid := playbackAID(query)$/d'
# AssembleMedusaV5Fixed builds the input and assembles the header the way
# signRequest does.
repeats AssembleMedusaV5Fixed request.go signRequest \
  '/^in, ok := newMedusaV5Input(query, body, ts)$/!d; s/.*/if medusaIn, ok = newMedusaV5Input(query, body, khronos); ok {/'
grep -q 'assembleMedusaV5(medusaIn, deviceID, env, ent.medusaRandom())' "$up/internal/protocol/sign/request.go" || {
  echo "export.go: signRequest no longer calls assembleMedusaV5(medusaIn, deviceID, env, ent.medusaRandom())"
  status=1
}
exit $status
