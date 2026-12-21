#!/bin/bash
# Double-click to open the Dreidas AI Training Dashboard in your browser.
cd "$(dirname "$(readlink "$0" 2>/dev/null || echo "$0")")" 2>/dev/null || cd "$(dirname "$0")" || exit 1
if ./training dashboard; then
  echo
  echo "The dashboard is open in your browser. You can close this window."
else
  echo
  echo "The dashboard could not be opened. Ask the Training Coach in Claude, or send a screenshot of this window to the engineering team."
  read -r -n 1 -p "Press any key to close this window." _
fi
