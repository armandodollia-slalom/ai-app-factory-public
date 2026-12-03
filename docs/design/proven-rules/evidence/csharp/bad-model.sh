#!/usr/bin/env bash
# A broken model process for the harness's own test: correct answers, then one extra line,
# then exit 17. The differential test must reject the run (exit 3), not report "no difference".
here=$(cd "$(dirname "$0")" && pwd)
"$here/../build/model/.lake/build/bin/ordermodel"
echo "S extra line"
exit 17
