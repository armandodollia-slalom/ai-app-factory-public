# The base branch the change targets (filled into every CI setup by `factory render`: one source): FACTORY_BASE, else
# the CI system's own (Jenkins, Bitbucket), else the remote's default branch, else main.
base="${FACTORY_BASE:-${CHANGE_TARGET:-${BITBUCKET_PR_DESTINATION_BRANCH:-}}}"
if [ -z "$base" ]; then base="$(git symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##' || true)"; fi
base="${base:-main}"
