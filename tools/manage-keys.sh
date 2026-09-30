#!/usr/bin/env bash
# Manage MapMatch API keys over the admin API with curl.
#
#   export MM_ADMIN_KEY=mm_admin_...          # printed by the server at startup
#   export MM_URL=http://127.0.0.1:4173       # optional, this is the default
#
#   tools/manage-keys.sh create device [fleetId] [label]   # POST /api/ingest only
#   tools/manage-keys.sh create fleet  <fleetId> [label]   # read-only, one fleet
#   tools/manage-keys.sh create admin  [label]             # everything
#   tools/manage-keys.sh list                              # masked keys + ids
#   tools/manage-keys.sh revoke <full key | id>
#
# The full key is printed only by "create". Keys live in server memory and
# are lost on restart (except ADMIN_API_KEY / DEVICE_API_KEY, which the server
# re-registers at startup).
#
# Raw curl equivalents:
#   curl -X POST $MM_URL/api/keys -H "Authorization: Bearer $MM_ADMIN_KEY" \
#        -H 'content-type: application/json' \
#        -d '{"role":"fleet","fleetId":"Ride hailing","label":"ops dashboard"}'
#   curl $MM_URL/api/keys -H "Authorization: Bearer $MM_ADMIN_KEY"
#   curl -X DELETE $MM_URL/api/keys/<key-or-id> -H "Authorization: Bearer $MM_ADMIN_KEY"
#
# Using keys:
#   curl -X POST $MM_URL/api/ingest -H "Authorization: Bearer $DEVICE_KEY" \
#        -H 'content-type: application/json' \
#        -d '{"deviceId":"CAB-1","lat":18.52,"lon":73.85,"ts":1790000000000}'
#   curl -N $MM_URL/api/stream -H "Authorization: Bearer $FLEET_KEY"

set -euo pipefail

URL="${MM_URL:-http://127.0.0.1:4173}"
if [ -z "${MM_ADMIN_KEY:-}" ]; then
  echo "Set MM_ADMIN_KEY to an admin key (the server prints one at startup)." >&2
  exit 1
fi
AUTH="Authorization: Bearer $MM_ADMIN_KEY"

# Minimal JSON string escaping for user-supplied values.
js() {
  if [ -z "${1:-}" ]; then printf 'null'; return; fi
  printf '"%s"' "$(printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')"
}

usage() {
  sed -n '4,12p' "$0" | sed 's/^# \{0,1\}//'
  exit 1
}

cmd="${1:-}"
case "$cmd" in
  create)
    role="${2:-}"
    case "$role" in
      device) fleet="${3:-}"; label="${4:-}" ;;
      fleet)
        fleet="${3:-}"; label="${4:-}"
        [ -n "$fleet" ] || { echo "a fleet key needs a fleetId" >&2; exit 1; }
        ;;
      admin) fleet=""; label="${3:-}" ;;
      *) usage ;;
    esac
    body="{\"role\":\"$role\",\"fleetId\":$(js "$fleet"),\"label\":$(js "$label")}"
    curl -sS -X POST "$URL/api/keys" -H "$AUTH" -H 'content-type: application/json' -d "$body"
    echo
    ;;
  list)
    curl -sS "$URL/api/keys" -H "$AUTH"
    echo
    ;;
  revoke)
    target="${2:-}"
    [ -n "$target" ] || usage
    curl -sS -X DELETE "$URL/api/keys/$target" -H "$AUTH"
    echo
    ;;
  *)
    usage
    ;;
esac
