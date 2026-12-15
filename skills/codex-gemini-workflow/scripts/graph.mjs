import { END, START, StateGraph } from '@langchain/langgraph';
import { limit } from './contracts.mjs';
import { createNodes, waitForDesktop } from './nodes.mjs';
import { workflowState } from './state.mjs';

// A separate engine fuse. Five complete business rounds (including reviews)
// and both desktop boundaries fit well below this per-invocation budget.
export const recursionLimit = 40;

function routeStop(state) {
  if (state.task.mode === 'delegate') {
    const question = state.status === 'blocked' && state.reason === 'decision_required';
    return question || ['completed', 'needs_review'].includes(state.status) ? 'followup' : END;
  }
  if (state.status === 'ready_for_acceptance') return 'acceptance';
  if (state.roundsUsed < limit) {
    if (state.status === 'needs_review') return 'needs_review';
    if (state.status === 'blocked' && state.reason === 'decision_required') return 'decision';
  }
  return END;
}

export function buildGraph(runtime, checkpointer) {
  const nodes = createNodes(runtime);
  const graph = new StateGraph(workflowState);
  for (const [name, node] of Object.entries(nodes)) graph.addNode(name, node);
  for (const kind of ['acceptance', 'decision', 'needs_review', 'followup']) {
    graph.addNode(kind, waitForDesktop(kind))
      .addConditionalEdges(kind, s => s.status ? END : s.roundsUsed ? 'execute' : 'plan', [END, 'execute', 'plan']);
  }
  return graph
    .addEdge(START, 'baseline')
    .addConditionalEdges('baseline', s => s.status ? END : s.task.mode === 'delegate' ? 'execute' : 'plan',
      [END, 'plan', 'execute'])
    .addConditionalEdges('plan', s => s.status ? routeStop(s) : 'execute', [END, 'decision', 'execute'])
    .addConditionalEdges('execute', s => s.status ? END : 'inspect', [END, 'inspect'])
    .addConditionalEdges('inspect', s => s.status ? routeStop(s) : 'review',
      [END, 'decision', 'needs_review', 'review', 'followup'])
    .addConditionalEdges('review', s => {
      if (s.status) return routeStop(s);
      return s.assessment.status === 'rework' ? 'execute' : 'verify';
    }, [END, 'decision', 'execute', 'verify'])
    .addConditionalEdges('verify', routeStop, [END, 'acceptance'])
    .compile({ checkpointer });
}
