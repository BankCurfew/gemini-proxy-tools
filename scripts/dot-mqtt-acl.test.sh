#!/usr/bin/env bash
# dot-mqtt-acl.test.sh — T5030 §5/§6 on the REAL broker, after admin adds the users + ACL rows. Run by security at step 2.
#   needs XDG logins: ~/.oracle/mqtt-credentials/xdg/{dot-bridge,dot-designer}/  (+ any non-dot user as OTHER, default line-cli)
# Checks: (1) dot-designer → oracle/dot/request/dot-designer reaches the bridge user (positive control)
#         (2) dot-designer → oracle/dot/request/dot-bridge (someone else's name) is DROPPED by the ACL
#         (3) OTHER (not in the dot ACL) → oracle/dot/request/dot-designer is DROPPED
#         (4) OTHER cannot read oracle/dot/reply/dot-designer/#
# Exit 0 all pass · 1 a check failed · 3 UNTESTED (a login missing) — never 0 without the positive control.
set -uo pipefail
X=${DOT_XDG_ROOT:-$HOME/.oracle/mqtt-credentials/xdg}; OTHER=${OTHER:-line-cli}; H=127.0.0.1; P=${MQTT_PORT:-1883}
for u in dot-bridge dot-designer "$OTHER"; do [ -r "$X/$u/mosquitto_sub" ] || { echo "UNTESTED: no login for $u in $X · fix: admin adds $u (Admin-Oracle scripts/t2906-mqtt-add-user.sh) with an XDG login + the T5030 ACL rows"; exit 3; }; done
as() { local u=$1; shift; XDG_CONFIG_HOME="$X/$u" "$@"; }
fail=0; tag="acl-$$-$RANDOM"
expect() {   # expect <label> <want 1|0> <sub-user> <sub-topic> <pub-user> <pub-topic>
  local out; out=$(mktemp)
  as "$3" mosquitto_sub -h $H -p $P -t "$4" -C 1 -W 4 > "$out" 2>/dev/null & local sp=$!
  sleep 1; as "$5" mosquitto_pub -h $H -p $P -t "$6" -m "{\"probe\":\"$tag\"}" 2>/dev/null
  wait $sp 2>/dev/null; local got=0; grep -q "$tag" "$out" && got=1; rm -f "$out"
  if [ "$got" = "$2" ]; then echo "PASS $1"; else echo "FAIL $1 (got=$got want=$2)"; fail=1; fi
}
expect "1 positive: own request topic reaches the bridge"   1 dot-bridge "oracle/dot/request/+" dot-designer "oracle/dot/request/dot-designer"
expect "2 spoof: writing another user's request topic"     0 dot-bridge "oracle/dot/request/+" dot-designer "oracle/dot/request/dot-bridge"
expect "3 outsider: non-dot user writes a request"         0 dot-bridge "oracle/dot/request/+" "$OTHER"     "oracle/dot/request/dot-designer"
expect "4 outsider: non-dot user reads designer's replies" 0 "$OTHER"   "oracle/dot/reply/dot-designer/#" dot-bridge "oracle/dot/reply/dot-designer/x1"
exit $fail
