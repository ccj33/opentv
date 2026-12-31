import { hash } from 'node:crypto';
import { hasConnectionContent, STALE_TRIGGER_KEYS } from '../../shared/canvas-graph.ts';
import type { CanvasDocument, CanvasEdge, CanvasNode, CanvasNodeData, NodeStatus, WorkflowJob } from '../../shared/types.ts';

export const transientExecutionKeys = new Set([
  'status', 'lastJobId', 'videoOrderCheck', 'lastDurationMs', 'errorMessage', 'errorCode', 'rejectedImage', 'batchWarning',
  'stale', 'staleReason', 'staleSince', 'staleBaseInputs',
]);

function sameMediaSelection(previous: CanvasNodeData, incoming: CanvasNodeData) {
  const selected = previous.takeHistory?.at(previous.activeTakeIndex ?? -1);
  const outputs = previous.outputAssets ?? [];
  return selected && previous.lastJobId === incoming.lastJobId &&
    selected.id === incoming.takeHistory?.at(incoming.activeTakeIndex ?? -1)?.id &&
    outputs.length === (incoming.outputAssets?.length ?? 0) &&
    outputs.every((asset, index) => asset.id === incoming.outputAssets?.[index]?.id);
}

// Compare only the selected node and its populated upstream inputs. Keep
// this transient history marker separate from the provider's run fingerprint.
function orderInputs(nodes: CanvasNode[], edges: CanvasEdge[]) {
  const byId = new Map(nodes.map(node => [node.id, node]));
  let incoming: Map<string, CanvasEdge[]> | undefined;
  function digest(id: string) {
    incoming ??= Map.groupBy(edges, edge => edge.target);
    const inputs: unknown[] = [];
    const ids = new Set([id]);
    for (const target of ids) {
      const data = byId.get(target)!.data;
      inputs.push([target, ...STALE_TRIGGER_KEYS.map(key => data[key])]);
      for (const edge of incoming.get(target) ?? []) {
        const source = byId.get(edge.source);
        if (!source || !hasConnectionContent(source.data)) continue;
        inputs.push([edge.id, edge.source, target, edge.sourceHandle, edge.targetHandle]);
        ids.add(edge.source);
      }
    }
    return hash('sha256', JSON.stringify(inputs));
  }
  return { byId, digest };
}

export function orderSaveContext(existing: CanvasDocument, nodes: CanvasNode[], edges: CanvasEdge[]) {
  const before = orderInputs(existing.nodes, existing.edges);
  const after = orderInputs(nodes, edges);
  return { existingById: before.byId, before: before.digest, after: after.digest };
}

export function retainOrderState(incoming: CanvasNode, previous: CanvasNodeData, mediaBatches: boolean, historyRestore = false,
  context?: ReturnType<typeof orderSaveContext>) {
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
    // Legacy Undo and draft saves lack historyRestore. If a connection
    // was added and removed, both Undos can arrive as one unchanged graph.
    let base = previous.stale ? previous.staleBaseInputs : undefined;
    let keepWarning = previous.stale && !data.stale && !historyRestore;
    if (context && ((keepWarning && !orderChanged) || (!previous.stale && data.stale))) {
      const before = context.before(incoming.id);
      const after = context.after(incoming.id);
      if (keepWarning) keepWarning = before === after && base !== after;
      else if (before !== after) base = before;
    }
    return { ...incoming, data: { ...data, status, errorMessage, errorCode, batchWarning, videoOrderCheck,
      staleBaseInputs: data.stale || keepWarning ? base : undefined,
      ...(keepWarning && {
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
