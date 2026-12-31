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

function save(previous: CanvasDocument, snapshot: CanvasDocument) {
  const { nodes, edges } = snapshot;
  const context = orderSaveContext(previous, nodes, edges);
  const result = retainOrderState(nodes[0], previous.nodes[0].data, true, false, context);
  return { ...snapshot, nodes: [result, ...nodes.slice(1)] };
}

for (const kind of ['image', 'video'] as const) for (const count of [1, 2, 4]) {
  test(kind + ' legacy lookup, recovery and grouped history with ' + count + ' outputs', () => {
    const { initial, links: [route, direct, second, ancestor], edit } = connectionHistory(kind);
    const result = initial.nodes[0];
    const takes = Array.from({ length: count }, (_, i) => take(String(i)));
    Object.assign(result.data, { takeHistory: takes, outputAssets: takes.at(-1)!.outputAssets });
    const routed = edit(initial, route);
    const connected = edit(routed, ancestor);
    const detached = edit(connected, route);
    const fresh = edit(detached, { ...route, id: 'fresh' });
    const added = edit(edit(initial, ancestor), route);
    const text = structuredClone(added);
    text.nodes[2].data.prompt = 'edited before autosave';
    text.nodes = markInputsStale(text.nodes, text.edges, ['pending'], 'changed', 'now').nodes;
    const linked = edit(initial, direct);
    const settings = structuredClone(linked);
    settings.nodes[0].data.seed = 42;
    const deleted = edit(settings, direct);
    deleted.nodes = deleted.nodes.filter(node => node.id !== 'a');
    const without = (id: string) => ({ ...initial, nodes: initial.nodes.filter(node => node.id !== id) });

    // Enumerate every intermediate autosave. Main clears settled lookups,
    // retains shorter-history warnings and accepts clean Undo snapshots.
    for (const [history, known] of [
      [[routed, connected, detached, fresh], (mask: number) => !(mask & 2)],
      [[without('a'), initial, edit(initial, ancestor), added, text], (mask: number) => !!(mask & 4)],
      [[without('pending'), initial, routed, connected], (mask: number) => !!(mask & 2)],
      [[initial, routed, connected, edit(connected, second)], (mask: number) => !!(mask & 1)],
      [[initial, linked, settings, deleted], () => true],
    ] as const) {
      const last = history.at(-1)!;
      for (let mask = 0; mask < 2 ** (history.length - 2); mask++) {
        let stored = history[0];
        for (const [index, step] of history.slice(1, -1).entries()) {
          if (mask & (1 << index)) stored = save(stored, step);
        }
        stored = save(stored, last);
        const cleared = { ...last.nodes[0].data, stale: false, staleReason: undefined, staleSince: undefined };
        const lookup = (data: CanvasNode['data']) => ({ ...last, nodes: [{ ...result, data }, ...last.nodes.slice(1)] });
        const settled = save(stored, lookup(cleared));
        const trace = JSON.stringify({ mask, edges: last.edges, nodes: last.nodes.map(node => node.id) });
        assert.equal(settled.nodes[0].data.stale, known(mask), trace);
        assert.deepEqual(settled.nodes[0].data.takeHistory, takes);
        const changedHistory = lookup({ ...cleared, takeHistory: [take('older'), ...takes] });
        assert.equal(save(stored, changedHistory).nodes[0].data.stale, false, trace);
        for (const [cursor, undo] of history.entries()) {
          const restored = save(settled, undo);
          assert.equal(!!restored.nodes[0].data.stale, !!undo.nodes[0].data.stale);
          for (const redo of history.slice(cursor + 1)) {
            assert.equal(!!save(restored, redo).nodes[0].data.stale, !!redo.nodes[0].data.stale);
          }
        }
        const takeHistory = [...takes, take('recovered')];
        const recovered = lookup({ ...stored.nodes[0].data, activeTakeIndex: count - 1, takeHistory });
        for (const patch of [{}, { status: 'running' }, { status: 'error' }, { errorMessage: 'failed' },
          { errorCode: 'rate_limited' }, { label: 'renamed' }, { prompt: 'concurrent' }] as const) {
          const { data } = save(recovered, lookup({ ...cleared, ...patch })).nodes[0];
          assert.partialDeepStrictEqual(data, {
            stale: true, staleReason: 'changed', staleSince: 'now', takeHistory, activeTakeIndex: count - 1,
          });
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
        const merged = save(previous, snapshot);
        const { stale, staleBaseInputs } = merged.nodes[0].data;
        const trace = steps + ' save@' + cursor;
        assert.equal(!!stale, !!snapshot.nodes[0].data.stale, trace);
        const key = JSON.stringify([merged.edges, stale, staleBaseInputs]);
        if (seen.has(key)) continue;
        seen.add(key);
        saved.set(merged, trace);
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
