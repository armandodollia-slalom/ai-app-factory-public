# The target branch's toolchain.sh (never the change's; `toolchain_ref`, set before) installs tools only. It runs from an
# empty folder with the variables that locate the checkout unset, so it cannot build the change even by accident: the CI
# system checked the change out before this job started (on GitHub the toolchain runs before the change is fetched).
if git cat-file -e "$toolchain_ref:.factory/ci/toolchain.sh" 2>/dev/null; then
  away=$(mktemp -d); here=$(pwd)
  git show "$toolchain_ref:.factory/ci/toolchain.sh" > "$away/toolchain.sh"
  checkout_vars='CI_PROJECT_DIR CI_BUILDS_DIR BUILD_SOURCESDIRECTORY BUILD_REPOSITORY_LOCALPATH SYSTEM_DEFAULTWORKINGDIRECTORY PIPELINE_WORKSPACE GITHUB_WORKSPACE WORKSPACE CIRCLE_WORKING_DIRECTORY BITBUCKET_CLONE_DIR'
  located=$(export -p | sed 's/^declare -x /export /' | grep -E "^export ($(echo $checkout_vars | tr ' ' '|'))=" || true)
  unset $checkout_vars
  cd "$away" && . "$away/toolchain.sh"
  cd "$here" && eval "$located"
fi
