#!/usr/bin/env bash
# Download OpenStreetMap data for Maharashtra from Geofabrik.
#
#   tools/download-osm.sh            -> data/maharashtra.osm.pbf
#
# Geofabrik does not publish a per-state extract for India. Maharashtra is in
# the "Western Zone" extract (Maharashtra, Gujarat, Goa, Dadra & Nagar Haveli
# and Daman & Diu, ~210 MB). This script downloads that, verifies its MD5, and,
# if osmium-tool is installed, clips it to Maharashtra's bounding box.
# Without osmium it keeps the full zone and prints the OSM_BBOX to use instead.

set -euo pipefail

BASE_URL="https://download.geofabrik.de/asia/india"
ZONE="western-zone"
# Maharashtra bounding box: minLon,minLat,maxLon,maxLat
MH_BBOX="72.6,15.6,80.9,22.1"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA="$ROOT/data"
ZONE_FILE="$DATA/$ZONE-latest.osm.pbf"
OUT="$DATA/maharashtra.osm.pbf"

mkdir -p "$DATA"

echo "Downloading $ZONE extract from Geofabrik..."
if command -v curl >/dev/null 2>&1; then
  curl -fL --retry 3 -C - -o "$ZONE_FILE" "$BASE_URL/$ZONE-latest.osm.pbf"
  curl -fsSL -o "$ZONE_FILE.md5" "$BASE_URL/$ZONE-latest.osm.pbf.md5"
elif command -v wget >/dev/null 2>&1; then
  wget -c -O "$ZONE_FILE" "$BASE_URL/$ZONE-latest.osm.pbf"
  wget -q -O "$ZONE_FILE.md5" "$BASE_URL/$ZONE-latest.osm.pbf.md5"
else
  echo "Need curl or wget." >&2
  exit 1
fi

echo "Verifying checksum..."
expected="$(cut -d' ' -f1 "$ZONE_FILE.md5")"
if command -v md5sum >/dev/null 2>&1; then
  actual="$(md5sum "$ZONE_FILE" | cut -d' ' -f1)"
else
  actual="$(md5 -q "$ZONE_FILE")" # macOS
fi
if [ "$expected" != "$actual" ]; then
  echo "Checksum mismatch ($actual != $expected). Delete $ZONE_FILE and retry." >&2
  exit 1
fi

if command -v osmium >/dev/null 2>&1; then
  echo "Clipping to Maharashtra ($MH_BBOX) with osmium..."
  osmium extract --overwrite -s complete_ways -b "$MH_BBOX" "$ZONE_FILE" -o "$OUT"
  echo
  echo "Done: $OUT"
  echo "Start the server with:"
  echo "  OSM_PBF=data/maharashtra.osm.pbf npm start"
else
  echo
  echo "osmium-tool not found, so the full Western Zone was kept: $ZONE_FILE"
  echo "The server can clip it while parsing. Start it with:"
  echo "  OSM_PBF=data/$ZONE-latest.osm.pbf OSM_BBOX=$MH_BBOX npm start"
  echo "(or install osmium-tool: apt install osmium-tool / brew install osmium-tool, and re-run this)"
fi
echo
echo "For a fast dev loop, clip to one city instead, e.g. Pune:"
echo "  OSM_BBOX=73.70,18.40,74.05,18.70"
