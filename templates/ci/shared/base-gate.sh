# The rule gate runs the base branch's factory-ci.sh (`base`, set before), never the change's (council round 3, SOL-15).
script="$(mktemp)"
git fetch --quiet origin "+refs/heads/$base:refs/remotes/origin/$base" && git show "origin/$base:.factory/ci/factory-ci.sh" > "$script" && FACTORY_BASE="$base" bash "$script" proven-rules
