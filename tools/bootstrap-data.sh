#!/usr/bin/env bash
# First-run road data: download an OpenStreetMap extract and build the road
# network cache the server loads, clipped to one area.
#
#   tools/bootstrap-data.sh                  # Pune (default bbox)
#   OSM_BBOX=72.6,15.6,80.9,22.1 tools/bootstrap-data.sh   # all of Maharashtra
#   FORCE=1 tools/bootstrap-data.sh          # rebuild even if a cache exists
#
# Environment (all optional):
#   OSM_BBOX         minLon,minLat,maxLon,maxLat to keep (default Pune:
#                    73.70,18.40,74.05,18.70). Bigger areas need more memory
#                    and time: Pune builds in about a minute in ~300 MB,
#                    all of Maharashtra takes several minutes and ~2 GB.
#   OSM_EXTRACT_URL  .osm.pbf to download (default: Geofabrik India Western
#                    Zone, ~210 MB: Maharashtra, Gujarat, Goa, DNH & DD)
#   DATA_DIR         where the extract is stored (default ./data)
#   OSM_CACHE        cache to write (default ./network-cache.json; the server
#                    reads the same variable)
#   OSM_SIMPLIFY_M   collinear-vertex tolerance in metres (default 2)
#   KEEP_EXTRACT=0   delete the downloaded extract after a successful build
#                    (saves ~210 MB on small volumes)
#   FORCE=1          rebuild even when OSM_CACHE already exists
#
# Uses osmium-tool to clip first when it is installed (faster, less memory);
# otherwise the server's own loader clips while parsing.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OSM_BBOX="${OSM_BBOX:-73.70,18.40,74.05,18.70}"
OSM_EXTRACT_URL="${OSM_EXTRACT_URL:-https://download.geofabrik.de/asia/india/western-zone-latest.osm.pbf}"
DATA_DIR="${DATA_DIR:-$ROOT/data}"
OSM_CACHE="${OSM_CACHE:-$ROOT/network-cache.json}"
KEEP_EXTRACT="${KEEP_EXTRACT:-1}"
FORCE="${FORCE:-0}"

if [[ ! "$OSM_BBOX" =~ ^-?[0-9.]+,-?[0-9.]+,-?[0-9.]+,-?[0-9.]+$ ]]; then
  echo "OSM_BBOX must be minLon,minLat,maxLon,maxLat (got: $OSM_BBOX)" >&2
  exit 2
fi
if [ -f "$OSM_CACHE" ] && [ "$FORCE" != "1" ]; then
  echo "Road network cache already exists: $OSM_CACHE (FORCE=1 to rebuild)."
  exit 0
fi
command -v node >/dev/null 2>&1 || { echo "node is required" >&2; exit 1; }

mkdir -p "$DATA_DIR"
EXTRACT="$DATA_DIR/$(basename "${OSM_EXTRACT_URL%%\?*}")"

# fetch URL OUT: download with resume; a small redirect cap so a redirect
# loop fails fast instead of after 50 hops.
fetch() {
  if command -v curl >/dev/null 2>&1; then
    curl -fL --max-redirs 10 --retry 3 --retry-delay 5 -C - -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget --max-redirect=10 -c -O "$2" "$1"
  else
    echo "Need curl or wget to download the extract." >&2
    return 127
  fi
}
fetch_text() { # URL -> stdout
  if command -v curl >/dev/null 2>&1; then curl -fsSL --max-redirs 10 "$1"; else wget -q --max-redirect=10 -O - "$1"; fi
}

echo "==> Downloading $OSM_EXTRACT_URL"
echo "    to $EXTRACT (resumes a partial download)"
if ! fetch "$OSM_EXTRACT_URL" "$EXTRACT"; then
  # Geofabrik's "-latest" alias sometimes breaks (for example a redirect
  # loop). Its region page also lists dated copies (name-YYMMDD.osm.pbf):
  # take the newest one instead.
  rm -f "$EXTRACT"
  case "$OSM_EXTRACT_URL" in
    *-latest.osm.pbf)
      BASE_URL="${OSM_EXTRACT_URL%-latest.osm.pbf}"
      NAME="$(basename "$BASE_URL")"
      echo "==> The -latest link failed; looking for a dated extract on $BASE_URL.html"
      DATED="$(fetch_text "$BASE_URL.html" | grep -oE "${NAME}-[0-9]{6}\.osm\.pbf" | sort -u | sort -r | head -n 3 || true)"
      [ -n "$DATED" ] || { echo "No dated extract found on $BASE_URL.html" >&2; exit 1; }
      OK=0
      for f in $DATED; do
        OSM_EXTRACT_URL="$(dirname "$BASE_URL")/$f"
        EXTRACT="$DATA_DIR/$f"
        echo "==> Downloading $OSM_EXTRACT_URL"
        if fetch "$OSM_EXTRACT_URL" "$EXTRACT"; then OK=1; break; fi
        rm -f "$EXTRACT"
      done
      [ "$OK" = "1" ] || { echo "Could not download any dated extract either." >&2; exit 1; }
      ;;
    *) echo "Download failed: $OSM_EXTRACT_URL" >&2; exit 1 ;;
  esac
fi
MD5_OK=0
fetch_text "$OSM_EXTRACT_URL.md5" > "$EXTRACT.md5" 2>/dev/null && [ -s "$EXTRACT.md5" ] && MD5_OK=1 || rm -f "$EXTRACT.md5"

if [ "$MD5_OK" = "1" ]; then
  echo "==> Verifying checksum"
  expected="$(cut -d' ' -f1 "$EXTRACT.md5")"
  if command -v md5sum >/dev/null 2>&1; then actual="$(md5sum "$EXTRACT" | cut -d' ' -f1)"
  else actual="$(md5 -q "$EXTRACT")"; fi
  if [ "$expected" != "$actual" ]; then
    echo "Checksum mismatch; the download is corrupt. Delete $EXTRACT and re-run." >&2
    exit 1
  fi
else
  echo "    (no .md5 published next to the extract; skipping checksum)"
fi

PBF="$EXTRACT"
if command -v osmium >/dev/null 2>&1; then
  CLIPPED="$DATA_DIR/area.osm.pbf"
  echo "==> Clipping to $OSM_BBOX with osmium"
  osmium extract --overwrite -s complete_ways -b "$OSM_BBOX" "$EXTRACT" -o "$CLIPPED"
  PBF="$CLIPPED"
fi

echo "==> Building road network for bbox $OSM_BBOX"
OSM_PBF="$PBF" OSM_BBOX="$OSM_BBOX" OSM_CACHE="$OSM_CACHE" OSM_SIMPLIFY_M="${OSM_SIMPLIFY_M:-2}" \
  node "$ROOT/tools/build-network.js"

if [ "$KEEP_EXTRACT" = "0" ]; then
  rm -f "$EXTRACT" "$EXTRACT.md5"
  echo "    removed the downloaded extract (KEEP_EXTRACT=0)"
fi

echo
echo "Done. Start the server with:  npm start"
echo "(it loads $OSM_CACHE; OSM_PBF is not needed from now on)"
