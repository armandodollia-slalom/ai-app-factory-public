"""Sums this agent session's token usage per spike phase.

Reads the Claude Code session transcript (one JSON object per line; assistant lines carry
`message.usage` and `timestamp`) and the phase boundaries in log/timeline.txt.
Usage: python3 -I scripts/usage-by-phase.py <transcript.jsonl> log/timeline.txt
"""
import json, sys
from datetime import datetime

def ts(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00"))

transcript, timeline = sys.argv[1], sys.argv[2]
marks = []
for line in open(timeline):
    t, rest = line.split(" ", 1)
    marks.append((ts(t), rest.strip()))

rows, seen = [], set()
for line in open(transcript):
    try:
        o = json.loads(line)
    except ValueError:
        continue
    m = o.get("message") or {}
    u = m.get("usage")
    if o.get("type") != "assistant" or not u:
        continue
    mid = m.get("id")
    if mid in seen:          # one API response can be split over several lines
        continue
    seen.add(mid)
    rows.append((ts(o["timestamp"]), u))

def window(name, a, b):
    sel = [u for t, u in rows if (a is None or t >= a) and (b is None or t < b)]
    tot = {k: sum(u.get(k, 0) or 0 for u in sel) for k in
           ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens")}
    mins = ((b or rows[-1][0]) - (a or rows[0][0])).total_seconds() / 60
    # claude-opus-5-5 list prices, $ per million tokens (claude-api skill, cached 2026-11-03):
    # input 4, output 20, cache read 0.20; cache write = input x 2 for the 1-hour TTL this
    # session uses (x 1.25 for the 5-minute TTL gives the lower bound).
    cost_hi = (tot['input_tokens'] * 4 + tot['cache_creation_input_tokens'] * 8
               + tot['cache_read_input_tokens'] * 0.20 + tot['output_tokens'] * 20) / 1e6
    cost_lo = cost_hi - tot['cache_creation_input_tokens'] * 3 / 1e6
    print(f"{name:34s} calls={len(sel):3d} minutes={mins:5.1f} in={tot['input_tokens']:7d} "
          f"cache_write={tot['cache_creation_input_tokens']:8d} cache_read={tot['cache_read_input_tokens']:10d} "
          f"out={tot['output_tokens']:6d} usd={cost_lo:5.2f}-{cost_hi:5.2f}")

def at(prefix):
    for t, r in marks:
        if r.startswith(prefix):
            return t
    raise SystemExit("no mark " + prefix)

print(f"transcript: {rows[0][0].isoformat()} .. {rows[-1][0].isoformat()}, {len(rows)} API calls")
windows = [
    ("0 read tickets, pick rule, installs", None, at("phaseL lean: start")),
    ("L1 Lean model + proofs", at("phaseL lean: start"), at("phaseL lean: proofs accepted")),
    ("L2 Lean executable", at("phaseL lean: proofs accepted"), at("phaseL lean: exe built")),
    ("L3 C# differential harness+mutants", at("phaseL lean: exe built"), at("phaseL lean: differential")),
    ("D Dafny (proofs, C#, 5 targets)", at("phaseL lean: differential"), at("phaseD dafny: 5 targets")),
    ("V Verus", at("phaseD dafny: 5 targets"), at("phaseV verus")),
    ("Ae Aeneas (extract + proof)", at("phaseV verus"), at("phaseAe")),
    ("W after Aeneas (cleanup, record)", at("phaseAe"), at("council round 1 fixes: start")),
    ("C1 council round 1 fixes", at("council round 1 fixes: start"), at("council round 1 fixes: done")),
    ("between C1 and C2 (report, wait)", at("council round 1 fixes: done"), at("council round 2 fixes: start")),
    ("C2 council round 2 fixes", at("council round 2 fixes: start"), at("council round 2 fixes: done")),
    ("between C2 and C3 (report, wait)", at("council round 2 fixes: done"), at("council round 3 fixes: start")),
    ("C3 council evidence fixes", at("council round 3 fixes: start"), at("council round 3 fixes: done")),
    ("between C3 and round 2 (report, wait)", at("council round 3 fixes: done"), at("council round 2 (acceptance F6) fixes: start")),
    ("R2 council round 2 fixes (all three members)", at("council round 2 (acceptance F6) fixes: start"), at("council round 2 (all members) fixes: done")),
    ("between R2 and R3 (report, wait)", at("council round 2 (all members) fixes: done"), at("council round 3 (acceptance F7) fixes: start")),
    ("R3a council round 3 fixes (acceptance F7, M3)", at("council round 3 (acceptance F7) fixes: start"), at("council round 3 (acceptance F7) fixes: done")),
    ("between R3a and R3b (report, wait)", at("council round 3 (acceptance F7) fixes: done"), at("council round 3 (correctness) fixes: start")),
    ("R3b council round 3 fixes (correctness)", at("council round 3 (correctness) fixes: start"), at("council round 3 (correctness) fixes: done")),
    ("R3c council round 3 fixes (evidence: T11, T12, T13)", at("council round 3 (correctness) fixes: done"), at("council round 3 (evidence) fixes: done")),
    ("after R3c (report)", at("council round 3 (evidence) fixes: done"), None),
]
for w in windows:
    window(*w)
window("TOTAL", None, None)
