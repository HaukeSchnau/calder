#!/usr/bin/env bash
# PROTOTYPE: inline reconciler.js into the page, so index.html opens as one file.
set -euo pipefail
cd "$(dirname "$0")"
python3 -I - <<'PY'
src = open("reconciler.js").read().replace("export const", "const")
page = open("page.template.html").read().replace("/*MODULE*/", src)
open("index.html", "w").write(page)
PY
