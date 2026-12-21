#!/bin/bash
# Double-click once on a new Mac (an engineer can do this with Trainer D). See START_HERE.md.
cd "$(dirname "$0")" || exit 1
/bin/bash setup/setup-mac.sh
status=$?
[ $status -ne 0 ] && echo && echo "Setup stopped with an error (above). Send a screenshot of this window to the engineering team."
read -r -n 1 -p "Press any key to close this window." _
exit $status
