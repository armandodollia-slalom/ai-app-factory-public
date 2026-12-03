# A change behind the target branch (`gate_base`, set before) is gated as it would merge, as pull-request CI tests it
# (dogfood c48: a ticket's branch that forked before a rule's adapter was locked failed with "its locked adapter is
# missing"): the target branch is merged into this checkout, and the merge commit never leaves the runner. A change that
# conflicts with it fails here.
if git rev-parse --verify --quiet "$gate_base^{commit}" >/dev/null && ! git merge-base --is-ancestor "$gate_base" HEAD; then
  git -c user.name="AI app factory" -c user.email=factory@localhost merge --quiet --no-edit --no-verify "$gate_base" || { git merge --abort; echo "The change conflicts with $gate_base: merge $gate_base into it, then push." >&2; exit 1; }
fi
# The rule gate against the target branch: the toolchains its approved rules pin, the owner's approval records read with
# the tracker's token, then the gate with no credential left in its environment (no process may hold one while a step of
# the gate runs; `exec` leaves no shell holding it either).
gate_approvals="$(mktemp)"
factory rules install-toolchains --base "$gate_base" && factory rules approvals --base "$gate_base" --out "$gate_approvals" && exec env $(factory rules credentials --base "$gate_base") factory rules gate --base "$gate_base" --approvals "$gate_approvals"
