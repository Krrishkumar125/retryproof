#!/usr/bin/env bash
# Rebuilds the submission cover and slides from assets/src with headless Chrome.
# Run npm run scorecard first so the numbers come from results/scorecard.json.
set -euo pipefail
cd "$(dirname "$0")/../assets"
CHROME="${CHROME:-google-chrome}"
"$CHROME" --headless=new --no-sandbox --disable-gpu --hide-scrollbars --window-size=1280,720 --screenshot=cover-16x9.png "file://$PWD/src/cover.html"
"$CHROME" --headless=new --no-sandbox --disable-gpu --no-pdf-header-footer --print-to-pdf=retryproof-slides.pdf "file://$PWD/src/slides.html"
