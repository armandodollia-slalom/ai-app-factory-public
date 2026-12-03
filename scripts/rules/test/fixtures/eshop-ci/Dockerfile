# The gate of record's setup for the eShop CI proof (eshop-ci.test.mjs): the .NET 10 SDK on Ubuntu, bubblewrap for the
# gate's sandbox, git, and Node 20. No MAUI workload, and an empty NuGet cache.
FROM mcr.microsoft.com/dotnet/sdk:10.0
ARG NODE_VERSION=20.19.4
RUN apt-get update && apt-get install -y --no-install-recommends bubblewrap git xz-utils ca-certificates curl && rm -rf /var/lib/apt/lists/* \
 && arch="$(dpkg --print-architecture)" && case "$arch" in amd64) n=x64 ;; arm64) n=arm64 ;; *) echo "unsupported $arch" && exit 1 ;; esac \
 && curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${n}.tar.xz" | tar -xJ -C /usr/local --strip-components=1 \
 && node --version && bwrap --version
