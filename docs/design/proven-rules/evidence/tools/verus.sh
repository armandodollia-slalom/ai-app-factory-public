#!/usr/bin/env bash
# verus with the local Rust 1.100.0 toolchain: tools/verus.sh <verus args>
here=$(cd "$(dirname "$0")" && pwd)
RUSTUP_HOME="$here/rustup" exec "$here/verus-dl/verus-arm64-macos/verus" "$@"
