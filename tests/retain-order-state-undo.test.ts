import assert from 'node:assert/strict';
import test from 'node:test';
import { orderSaveContext, retainOrderState } from '../server/workflows/node-status.ts';
import { markInputsStale } from '../shared/canvas-graph.ts';
import type { CanvasDocument, CanvasNode } from '../shared/types.ts';

function take(id: string) {
  return {
    id,
    createdAt: '2026-12-29T00:00:00.000Z',
    prompt: id,
    outputAssets: [{ id: `asset-${id}`, kind: 'image' as const, name: `${id}.png`, relativePath: `${id}.png`, mimeType: 'image/png', createdAt: '2026-12-29T00:00:00.000Z' }],
  };
}

test('retainOrderState keeps recovered takes when undoing a selection change', () => {
  const t1 = take('t1');
  const t2 = take('t2');
  const recovered = take('t3');
  const previous = {
    label: 'Image',
    nodeType: 'image' as const,
    status: 'completed' as const,
    lastJobId: 'job-2',
    activeTakeIndex: 1,
    outputAssets: t2.outputAssets,
    takeHistory: [t1, t2, recovered],
  };
  const undoSnapshot: CanvasNode = {
    id: 'n1',
    type: 'image',
    position: { x: 0, y: 0 },
    data: {
      label: 'Image',
      nodeType: 'image',
      status: 'completed',
      lastJobId: 'job-2',
      activeTakeIndex: 0,
      outputAssets: t1.outputAssets,
      takeHistory: [t1, t2],
    },
  };
  const next = retainOrderState(undoSnapshot, previous, true);
  assert.deepEqual(next.data.takeHistory?.map(t => t.id), ['t1', 't2', 't3']);
  assert.equal(next.data.activeTakeIndex, 0);
  assert.deepEqual(next.data.outputAssets, t1.outputAssets);
});

test('retainOrderState preserves intentional empty takeHistory clears', () => {
  const t1 = take('t1');
  const previous = {
    label: 'Image',
    nodeType: 'image' as const,
    status: 'completed' as const,
    activeTakeIndex: 0,
    outputAssets: t1.outputAssets,
    takeHistory: [t1],
  };
  const cleared: CanvasNode = {
    id: 'n1',
    type: 'image',
    position: { x: 0, y: 0 },
    data: { label: 'Image', nodeType: 'image', status: 'idle', takeHistory: [], staleBaseInputs: 'old' },
  };
  const next = retainOrderState(cleared, previous, true);
  assert.deepEqual(next.data.takeHistory, []);
  assert.equal(next.data.staleBaseInputs, undefined);
});

function connectionHistory(kind: 'image' | 'video') {
  const selected = take('selected');
  const position = { x: 0, y: 0 };
  const result: CanvasNode = { id: 'result', type: kind, position, data: {
    nodeType: kind, label: 'Result', status: 'completed', takeHistory: [selected], outputAssets: selected.outputAssets,
  } };
  const pending: CanvasNode = { id: 'pending', type: 'image', position,
    data: { nodeType: 'image', label: 'Pending', status: 'idle' } };
  const sources = ['a', 'b'].map((id): CanvasNode => ({ id, type: 'text', position,
    data: { nodeType: 'text', label: id, prompt: id, status: 'idle' } }));
  const links = [pending, ...sources].map(({ id }) => ({ id, source: id, target: result.id }));
  links.push({ id: 'ancestor', source: 'a', target: pending.id });
  const initial: CanvasDocument = { id: 'canvas', projectId: 'project', name: '', createdAt: '', updatedAt: '',
    nodes: [result, pending, ...sources], edges: [] };

  function edit(before: CanvasDocument, link: typeof links[number]) {
    const remove = before.edges.includes(link);
    const edges = remove ? before.edges.filter(edge => edge !== link) : [...before.edges, link];
    const nodes = link.source === pending.id ? before.nodes
      : markInputsStale(before.nodes, edges, [link.target], 'changed', 'now').nodes;
    return { ...before, nodes, edges };
  }
  return { initial, links, edit };
}

for (const kind of ['image', 'video'] as const) {
  test(kind + ' shorter-history lookups preserve warnings through new unfinished branches', () => {
    const { initial, links: [route, , second, ancestor], edit } = connectionHistory(kind);
    for (const created of [false, true]) {
      const start = created ? { ...initial, nodes: initial.nodes.filter(node => node.id !== route.source) } : initial;
      for (const edits of [[route, ancestor], [route, ancestor, second]]) {
        const changed = edits.reduce(edit, initial);
        const { nodes, edges } = changed;
        const saved = retainOrderState(nodes[0], start.nodes[0].data, true, false, orderSaveContext(start, nodes, edges));
        const takeHistory = [...saved.data.takeHistory!, take('recovered')];
        const previous = { ...saved.data, activeTakeIndex: 0, takeHistory };
        const recovered = { ...changed, nodes: [{ ...saved, data: previous }, ...nodes.slice(1)] };
        for (const patch of [{}, { status: 'running' }, { status: 'error' }, { errorMessage: 'failed' },
          { errorCode: 'rate_limited' }, { label: 'renamed' }, { prompt: 'concurrent' }] as const) {
          const lookup = { ...initial.nodes[0], data: { ...initial.nodes[0].data, stale: false, ...patch } };
          const context = orderSaveContext(recovered, [lookup, ...nodes.slice(1)], edges);
          const { data } = retainOrderState(lookup, previous, true, false, context);
          assert.partialDeepStrictEqual(data, {
            stale: true, staleReason: 'changed', staleSince: 'now', takeHistory, activeTakeIndex: 0,
          }, JSON.stringify({ created, edits: edits.length, patch }));
        }
      }
    }
  });
}

for (const kind of ['image', 'video'] as const) test(kind + ' legacy autosaves preserve clean Undo and Redo snapshots', () => {
  const { initial, links, edit } = connectionHistory(kind);
  // Any cursor is reachable by grouped Undo/Redo. Close over saves at every
  // cursor until repeating the cycle can't produce a new stored warning.
  function explore(history: CanvasDocument[], stored: CanvasDocument, path: string, depth: number) {
    const saved = new Map([[stored, path]]);
    const seen = new Set<string>();
    for (const [previous, steps] of saved) {
      for (const [cursor, snapshot] of history.entries()) {
        const { nodes, edges } = snapshot;
        const context = orderSaveContext(previous, nodes, edges);
        const merged = retainOrderState(nodes[0], previous.nodes[0].data, true, false, context);
        const trace = steps + ' save@' + cursor;
        assert.equal(!!merged.data.stale, !!nodes[0].data.stale, trace);
        const key = JSON.stringify([edges, merged.data.staleBaseInputs]);
        if (seen.has(key)) continue;
        seen.add(key);
        saved.set({ ...snapshot, nodes: [merged, ...nodes.slice(1)] }, trace);
      }
    }
    if (depth === 4) return;
    if (depth === 3) {
      // Also disconnect a populated source after building an unfinished
      // branch in either order. The first three links can share one save.
      const last = history.at(-1)!;
      const [route, , , ancestor] = links;
      if (history[0].edges.length || last.edges.length !== 3 ||
          !last.edges.includes(route) || !last.edges.includes(ancestor)) return;
      const source = last.edges.find(edge => edge !== route && edge !== ancestor)!;
      const next = [...history, edit(last, source)];
      for (const [previous, steps] of saved) explore(next, previous, steps + ' -' + source.id, depth + 1);
      return;
    }
    for (const [cursor, before] of history.entries()) {
      for (const link of links) {
        const remove = before.edges.includes(link);
        const next = [...history.slice(0, cursor + 1), edit(before, link)];
        const step = ' ' + (remove ? '-' : '+') + link.id + '@' + cursor;
        for (const [previous, steps] of saved) explore(next, previous, steps + step, depth + 1);
      }
    }
  }
  // Start with every subset of the two populated links, pending link and ancestor.
  for (let mask = 0; mask < 2 ** links.length; mask++) {
    const edges = links.filter((_, index) => mask & (1 << index));
    const start = { ...initial, edges };
    explore([start], start, 'start=' + edges.map(edge => edge.id).join(','), 0);
  }
});
