# The rule gate against the target branch (`gate_base`, set before): the toolchains its approved rules pin, the owner's
# approval records read with the tracker's token, then the gate with no credential left in its environment (no process
# may hold one while a step of the gate runs; `exec` leaves no shell holding it either).
gate_approvals="$(mktemp)"
factory rules install-toolchains --base "$gate_base" && factory rules approvals --base "$gate_base" --out "$gate_approvals" && exec env $(factory rules credentials --base "$gate_base") factory rules gate --base "$gate_base" --approvals "$gate_approvals"
