#!/usr/bin/env bash
# dafny with the local z3 4.12.1 on PATH: tools/dafny.sh <dafny args>
here=$(cd "$(dirname "$0")" && pwd)
PATH="$here/venv/bin:$PATH" exec "$here/dafny/dafny" "$@"
