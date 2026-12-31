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

// Read each saved graph independently. Unfinished nodes pass through their
// ancestors, but their own defaults and edge IDs are not generation inputs.
function orderInputs(nodes: CanvasNode[], edges: CanvasEdge[]) {
  const byId = new Map(nodes.map(node => [node.id, node]));
  let incoming: Map<string, CanvasEdge[]> | undefined;
  function snapshot(id: string) {
    incoming ??= Map.groupBy(edges, edge => edge.target);
    const inputs: unknown[] = [];
    const unfinished: unknown[] = [];
    const ids = new Set([id]);
    for (const target of ids) {
      const data = byId.get(target)?.data;
      if (!data) continue;
      if (target === id || hasConnectionContent(data)) {
        inputs.push([target, ...STALE_TRIGGER_KEYS.map(key => data[key])]);
      }
      for (const edge of incoming.get(target) ?? []) {
        const source = byId.get(edge.source);
        if (!source) continue;
        ids.add(source.id);
        if (hasConnectionContent(source.data)) {
          inputs.push([edge.id, source.id, target, edge.sourceHandle, edge.targetHandle]);
        } else {
          unfinished.push([source.id, target]);
        }
      }
    }
    return { digest: hash('sha256', JSON.stringify(inputs)), unfinished: JSON.stringify(unfinished) };
  }
  return { byId, snapshot };
}

export function orderSaveContext(existing: CanvasDocument, nodes: CanvasNode[], edges?: CanvasEdge[]) {
  const before = orderInputs(existing.nodes, existing.edges);
  const after = orderInputs(nodes, edges ?? existing.edges);
  return { existingById: before.byId, before: before.snapshot, after: after.snapshot };
}

export function retainOrderState(incoming: CanvasNode, previous: CanvasNodeData, mediaBatches: boolean, historyRestore = false,
  context?: ReturnType<typeof orderSaveContext>) {
  const { batchWarning, videoOrderCheck, status, errorMessage, errorCode, stale } = previous;
  const { id, type, data } = incoming;
  const settledMedia = mediaBatches && (type === 'image' || type === 'video') &&
    (status === 'completed' || status === 'error');
  const history = previous.takeHistory;
  const sent = data.takeHistory;
  // Undo can restore a different selection from before recovery appended a take.
  // Resolve an implicit selection against that snapshot before extending it.
  const restored = settledMedia && history && sent?.length && history.length > sent.length &&
    sent.every((take, index) => take.id === history[index].id)
    ? { takeHistory: history, activeTakeIndex: data.activeTakeIndex ?? sent.length - 1 }
    : undefined;
  let order;
  // A lookup in an older renderer can write running, error or completed for the same selection.
  if (settledMedia && sameMediaSelection(previous, data)) {
    const orderChanged = data.status !== status || data.errorMessage !== errorMessage || data.errorCode !== errorCode;
    let base = stale && typeof previous.staleBaseInputs === 'string' ? previous.staleBaseInputs : undefined;
    let unchanged = false;
    if (context && (base || (!stale && data.stale))) {
      const before = context.before(id);
      const after = context.after(id);
      // A changed unfinished route can hide a clean intermediate edit that
      // never reached the server. Don't infer its inputs from edge order.
      if (before.unfinished !== after.unfinished) base = undefined;
      else if (!stale && before.digest !== after.digest) base = before.digest;
      else if (base && history && sent) {
        unchanged = before.digest === after.digest && after.digest !== base &&
          history.length === sent.length && sent.every((take, index) => take.id === history[index].id);
      }
    }
    const keep = stale && !data.stale && !historyRestore && (orderChanged || restored || unchanged);
    order = { status, errorMessage, errorCode,
      staleBaseInputs: data.stale || keep ? base : undefined,
      ...(keep && { stale, staleReason: previous.staleReason, staleSince: previous.staleSince }),
    };
  } else if (!data.stale && data.staleBaseInputs) {
    order = { staleBaseInputs: undefined };
  } else if (!restored && data.batchWarning === batchWarning && data.videoOrderCheck === videoOrderCheck) {
    return incoming;
  }
  return { ...incoming, data: { ...data, batchWarning, videoOrderCheck, ...order, ...restored } };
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
