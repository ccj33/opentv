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
function orderInputs(nodes: CanvasNode[], edges: CanvasEdge[], next?: {
  links: (target: string) => CanvasEdge[];
  added: Map<string, number>;
  byId: Map<string, CanvasNode>;
}) {
  const byId = new Map(nodes.map(node => [node.id, node]));
  let incoming: Map<string, CanvasEdge[]> | undefined;
  function links(target: string) {
    incoming ??= Map.groupBy(edges, edge => edge.target);
    return incoming.get(target) ?? [];
  }
  const routing = next?.links ?? links;
  const node = (id: string) => byId.get(id) ?? next?.byId.get(id);
  // The editor appends edges in edit order. A newly connected unfinished
  // branch was clean with the inputs it had when it reached the result.
  function inputsAtConnection(target: string, index?: number) {
    if (!next || index === undefined) return links(target);
    const earlier = next.links(target).filter(edge => (next.added.get(edge.id) ?? Infinity) < index);
    return earlier.length ? [...links(target), ...earlier] : links(target);
  }
  function branchInputs(root: string, selected: string, branches: Map<string, number | undefined>) {
    const inputs: unknown[] = [];
    const ids = new Set([root]);
    for (const target of ids) {
      const data = node(target)?.data;
      if (data && (target === selected || hasConnectionContent(data))) {
        inputs.push([target, ...STALE_TRIGGER_KEYS.map(key => data[key])]);
      }
      for (const edge of inputsAtConnection(target, branches.get(target))) {
        const source = node(edge.source);
        if (!source || !hasConnectionContent(source.data)) continue;
        ids.add(edge.source);
        inputs.push([edge.id, edge.source, target, edge.sourceHandle, edge.targetHandle]);
      }
      // Compare the same unfinished routes even when their connection
      // and an edit behind them share the first autosave.
      for (const edge of routing(target)) {
        const source = node(edge.source);
        // A branch created in this save still needs a baseline.
        if (source && !hasConnectionContent(source.data) && !branches.has(edge.source)) {
          branches.set(edge.source, next?.added.get(edge.id));
        }
      }
    }
    return hash('sha256', JSON.stringify(inputs));
  }
  // Each unfinished node starts an optional branch. Its own settings and
  // connection supply no input, but populated inputs behind it still matter.
  function digest(id: string) {
    const branches = new Map<string, number | undefined>();
    const selected = branchInputs(id, id, branches);
    if (!branches.size) return selected;
    const inputs: Record<string, string> = { selected };
    for (const root of branches.keys()) inputs[hash('sha256', root)] = branchInputs(root, id, branches);
    return inputs;
  }
  return { byId, digest, links };
}

// The selected take always needs the same populated inputs. Compare inputs
// behind unfinished nodes only while those branches are connected in both.
function sameInputs(before: CanvasNodeData['staleBaseInputs'], after: string | Record<string, string>) {
  if (!before) return false;
  const base = typeof before === 'string' ? { selected: before } : before;
  if (typeof after === 'string') return base.selected === after;
  return base.selected === after.selected &&
    Object.entries(after).every(([key, digest]) => !(key in base) || base[key] === digest);
}

export function orderSaveContext(existing: CanvasDocument, nodes: CanvasNode[], edges?: CanvasEdge[]) {
  const after = orderInputs(nodes, edges ?? existing.edges);
  const added = new Map(edges?.map((edge, index) => [edge.id, index]));
  for (const edge of existing.edges) added.delete(edge.id);
  const before = orderInputs(existing.nodes, existing.edges, { ...after, added });
  return { edges, existingById: before.byId, before: before.digest, after: after.digest };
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
    // A full save can include both a connect and disconnect before legacy Undo.
    let base = stale ? previous.staleBaseInputs : undefined;
    let keep = stale && !data.stale && !historyRestore;
    if (context && keep) {
      // A lookup may change status or lag behind recovered history while
      // carrying edits. Returning to the clean inputs still proves Undo.
      const after = context.after(id);
      keep = !sameInputs(base, after) && (orderChanged || !!restored || sameInputs(context.before(id), after));
    } else if (context && !stale && data.stale) {
      const before = context.before(id);
      if (context.edges || !sameInputs(before, context.after(id))) base = before;
    }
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
