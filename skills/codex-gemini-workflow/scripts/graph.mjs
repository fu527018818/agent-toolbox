import { END, START, StateGraph } from '@langchain/langgraph';
import { createNodes, waitForDesktop } from './nodes.mjs';
import { workflowState } from './state.mjs';

// Each invocation makes at most one Gemini call. Only the App can continue.
function routeResult(state) {
  if (state.status === 'planned') return 'plan_ready';
  if (state.status === 'blocked' && state.reason === 'decision_required') return 'followup';
  return ['completed', 'needs_review'].includes(state.status) ? 'followup' : END;
}

export function buildGraph(runtime, checkpointer) {
  const graph = new StateGraph(workflowState);
  for (const [name, node] of Object.entries(createNodes(runtime))) graph.addNode(name, node);
  for (const kind of ['plan_ready', 'followup']) {
    graph.addNode(kind, waitForDesktop(kind))
      .addConditionalEdges(kind, s => s.status ? END : 'dispatch', [END, 'dispatch']);
  }
  return graph
    .addEdge(START, 'baseline')
    .addConditionalEdges('baseline', s => s.status ? END : 'dispatch', [END, 'dispatch'])
    .addConditionalEdges('dispatch', s => s.status ? END : 'inspect', [END, 'inspect'])
    .addConditionalEdges('inspect', routeResult, [END, 'plan_ready', 'followup'])
    .compile({ checkpointer });
}
