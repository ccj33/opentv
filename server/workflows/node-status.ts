import { isDeepStrictEqual } from 'node:util';
import { findDownstreamNodeIds, STALE_TRIGGER_KEYS } from '../../shared/canvas-graph.ts';
import type { CanvasDocument, CanvasEdge, CanvasNode, CanvasNodeData, NodeStatus, WorkflowJob } from '../../shared/types.ts';

export const transientExecutionKeys = new Set([
  'status', 'lastJobId', 'videoOrderCheck', 'lastDurationMs', 'errorMessage', 'errorCode', 'rejectedImage', 'batchWarning',
  'stale', 'staleReason', 'staleSince',
]);

function sameMediaSelection(previous: CanvasNodeData, incoming: CanvasNodeData) {
  const selected = previous.takeHistory?.at(previous.activeTakeIndex ?? -1);
  const outputs = previous.outputAssets ?? [];
  return selected && previous.lastJobId === incoming.lastJobId &&
    selected.id === incoming.takeHistory?.at(incoming.activeTakeIndex ?? -1)?.id &&
    outputs.length === (incoming.outputAssets?.length ?? 0) &&
    outputs.every((asset, index) => asset.id === incoming.outputAssets?.[index]?.id);
}

// Older editors and interrupted drafts have no historyRestore flag. Undo changes
// inputs on the node or an ancestor, even if recovery also appended a take.
function changedMediaInputs(previous: Map<string, CanvasNode>, nodes: CanvasNode[], before: CanvasEdge[], edges: CanvasEdge[]) {
  const changed = nodes.filter(node => {
    const prior = previous.get(node.id);
    return !prior || STALE_TRIGGER_KEYS.some(key => !isDeepStrictEqual(prior.data[key], node.data[key]));
  }).map(node => node.id);
  const oldEdges = new Map(before.map(edge => [edge.id, edge]));
  for (const edge of edges) {
    const old = oldEdges.get(edge.id);
    if (old?.target === edge.target) {
      oldEdges.delete(edge.id);
      if (old.source === edge.source && old.sourceHandle === edge.sourceHandle && old.targetHandle === edge.targetHandle) continue;
    }
    changed.push(edge.target);
  }
  for (const edge of oldEdges.values()) changed.push(edge.target);
  return new Set([...changed, ...findDownstreamNodeIds(edges, changed)]);
}

export function orderSaveContext(existing: CanvasDocument, nodes: CanvasNode[], edges: CanvasEdge[]) {
  const existingById = new Map(existing.nodes.map(node => [node.id, node]));
  // Only compare the graphs when a save would clear a warning, once per canvas.
  let changed: Set<string> | undefined;
  function inputsChanged(id: string) {
    changed ??= changedMediaInputs(existingById, nodes, existing.edges, edges);
    return changed.has(id);
  }
  return { existingById, inputsChanged };
}

export function retainOrderState(incoming: CanvasNode, previous: CanvasNodeData, mediaBatches: boolean, historyRestore = false,
  inputsChanged?: (id: string) => boolean) {
  const { batchWarning, videoOrderCheck, status, errorMessage, errorCode } = previous;
  const { data } = incoming;
  const settledMedia = mediaBatches && (incoming.type === 'image' || incoming.type === 'video') &&
    (status === 'completed' || status === 'error');
  const history = previous.takeHistory;
  const sent = data.takeHistory;
  // Undo can restore a different selection from before recovery appended a take.
  // Resolve an implicit selection against that snapshot before extending it.
  const restored = settledMedia && history && sent && sent.length > 0 && history.length > sent.length &&
    sent.every((take, index) => take.id === history[index].id)
    ? { takeHistory: history, activeTakeIndex: data.activeTakeIndex ?? sent.length - 1 }
    : undefined;
  // A lookup in an older renderer can write running, error or completed for the same selection.
  if (settledMedia && sameMediaSelection(previous, data)) {
    const orderChanged = data.status !== status || data.errorMessage !== errorMessage || data.errorCode !== errorCode;
    return { ...incoming, data: { ...data, status, errorMessage, errorCode, batchWarning, videoOrderCheck,
      ...(previous.stale && !data.stale && !historyRestore && (orderChanged || !inputsChanged?.(incoming.id)) && {
        stale: true, staleReason: previous.staleReason, staleSince: previous.staleSince,
      }),
      ...restored } };
  }
  if (!restored && data.batchWarning === batchWarning && data.videoOrderCheck === videoOrderCheck) return incoming;
  return { ...incoming, data: { ...data, batchWarning, videoOrderCheck, ...restored } };
}

export function classifyNodeStatusPatch(extra: Partial<CanvasNodeData>) {
  for (const key of Object.keys(extra)) {
    if (key !== 'adaptFrameReview' && !transientExecutionKeys.has(key)) return 'node_output';
  }
  return 'transient';
}

function hasNodeOutput(node: CanvasNode): boolean {
  return Boolean(
    (node.data.outputAssets && node.data.outputAssets.length > 0) ||
      (typeof node.data.outputText === 'string' && node.data.outputText.length > 0),
  );
}

export function settledIdleStatus(node: CanvasNode): NodeStatus {
  return hasNodeOutput(node) ? 'completed' : 'idle';
}

export function staleErrorUpdates(nodes: CanvasNode[], planned: (id: string) => boolean) {
  const updates = new Map<string, { status: (node: CanvasNode) => NodeStatus; extra: Partial<CanvasNodeData> }>();
  for (const { id, data } of nodes) {
    if (!planned(id) || !(data.status === 'error' || data.errorMessage || data.errorCode)) continue;
    updates.set(id, {
      status: node => node.data.status === 'error' ? settledIdleStatus(node) : node.data.status,
      extra: { errorMessage: undefined },
    });
  }
  return updates;
}

export function finishUnstartedJob(existingJob: WorkflowJob, frameError: string | undefined, cancelledMessage: string): WorkflowJob {
  return {
    ...existingJob,
    status: frameError ? 'error' : 'cancelled',
    progress: 100,
    queueAhead: undefined,
    queueReason: undefined,
    videoDispatch: undefined,
    error: frameError,
    message: frameError ?? cancelledMessage,
    finishedAt: new Date().toISOString(),
  };
}
