#!/usr/bin/env bash
# The eShop CI proof inside the container (eshop-ci.test.mjs starts it): /work/factory is the factory's files,
# /work/eshop eShop's (git archive). A fresh HOME, so the NuGet cache and config are empty; no MAUI workload. Installs the
# factory's packages, the pinned Roslyn language server by the dotnet pack's own `ci` lines (nuget.org only), then runs
# probe.mjs.
set -euo pipefail
export HOME=/work/home DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 FACTORY_HOME=/work/factory
rm -rf "$HOME" && mkdir -p "$HOME"
echo "dotnet $(dotnet --version), node $(node --version), $(bwrap --version), workloads: $(dotnet workload list | grep -c -E '^[a-z]' || true)"
echo "NuGet cache before: $(ls "$HOME/.nuget/packages" 2>/dev/null | wc -l) packages"
cd /work/factory
npm ci --ignore-scripts --no-audit --no-fund --loglevel=error
# The dotnet pack's own CI install lines (toolchain.mjs serverLines, what `factory rules install-toolchains` gives CI).
node --input-type=module -e "import { loadPacks } from './scripts/factory/lib/detect.mjs'; import { serverLines } from './scripts/rules/lib/toolchain.mjs'; console.log(serverLines(loadPacks('.').find((p) => p.id === 'dotnet')).join('\n'))" > "$HOME/install-lines.sh"
bash -euo pipefail "$HOME/install-lines.sh" >/dev/null
echo "NuGet cache after the Roslyn install: $(ls "$HOME/.nuget/packages")"
ESHOP_COPY=/work/eshop node --test --test-reporter=spec scripts/rules/test/fixtures/eshop-ci/probe.mjs
