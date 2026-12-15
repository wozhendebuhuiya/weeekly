#!/bin/sh
# macOS and Linux. Resolve the project relative to this file, even from Finder.
cd "$(dirname "$0")" || exit 1
if [ "$(uname -s)" = Darwin ]; then
  PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
  export PATH
fi
if ! command -v node >/dev/null 2>&1; then
  echo "Please install Node.js 22+ from nodejs.org or open weeekly.html without Git." >&2
  exit 1
fi
exec node server.mjs --open
