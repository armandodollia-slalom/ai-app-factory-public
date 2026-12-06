// AC 8's data change, shared by the evaluator and the page tests: a copy of the flow with a new phase (Design) holding a new
// step (sketch) on the single-ticket path, right after the entry route.
export function withDesignPhase(flow) {
  const copy = structuredClone(flow);
  copy.phases.splice(2, 0, { id: 'design', label: 'Design', lane: 'In Progress', help: 'A design step.' });
  copy.nodes.push({ id: 'sketch', label: 'Sketch', kind: 'agent', phase: 'design', desc: 'Sketches the change.', doc: 'ai-pipeline/README.md', settings: ['council.members'] });
  const i = copy.edges.findIndex((e) => e.from === 'entry' && e.when?.is === 'singleFlow');
  const next = copy.edges[i].to;
  copy.edges.splice(i, 1, { ...copy.edges[i], to: 'sketch' }, { from: 'sketch', to: next });
  return { copy, next };
}
