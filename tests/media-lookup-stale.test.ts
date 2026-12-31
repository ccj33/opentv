import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import type { RunReview } from '../shared/run-review.ts';
import type { CanvasDocument, CanvasNode } from '../shared/types.ts';
import { makeValidPng, VALID_MP4_BUFFER } from './fixtures/media.ts';
import { replacement } from './fixtures/media-replacement.ts';
import { setup } from './fixtures/media-retry.ts';
import { loadCanvasStore } from './helpers/canvas-store.ts';

for (const kind of ['image', 'video'] as const) {
  test(kind + ' settled lookup preserves warnings through reload and first Run Stale Nodes', async t => {
    const f = await replacement(t, kind, 4, true);
    const [id, cid, target] = f.args;
    const url = f.url.split('/nodes/')[0];
    const read = () => f.store.getCanvas(id, cid);
    const keys = f.keys();
    const { useAppStore, api, canvasSaves } = await loadCanvasStore(t);
    const save = api.saveCanvas;
    api.saveCanvas = (id: string, canvas: CanvasDocument, client: string) => save(id, canvas, client);
    const send = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (input: string, init?: RequestInit) =>
      input === url ? f.app.request(input, init) : send(input, init));
    const key = id + ':' + cid;
    const runs: string[][] = [];
    useAppStore.setState({ activeProjectId: id, activeCanvasId: cid, pushToast: () => {},
      runWorkflow: async ({ nodeIds }: { nodeIds: string[] }) => { runs.push(nodeIds); } });
    const state = useAppStore.getState();
    const reload = async () => {
      const canvas = await read();
      useAppStore.setState({ canvases: { [key]: canvas } });
      return canvas.nodes[0].data;
    };
    const shot = (await read()).nodes[0];
    const text: CanvasNode = { id: 'text', type: 'text', position: shot.position,
      data: { nodeType: 'text', label: 'Text', status: 'idle', prompt: 'old' } };
    const asset = await f.store.saveAssetBuffer(id, { filename: 'source.png', buffer: makeValidPng(),
      kind: 'image', role: 'reference', mimeType: 'image/png', source: 'uploaded' });
    const image: CanvasNode = { id: 'image', type: 'image', position: shot.position,
      data: { nodeType: 'image', label: 'Image', status: 'completed', prompt: 'source', seed: 0,
        outputAssets: [asset] } };
    for (const [sources, patch] of [
      [[text], { prompt: 'new' }],
      [[image], { seed: 42 }],
      [[image], { negativePrompt: 'blur' }],
      [[image], { resolution: '2K' }],
      [[text, image], { prompt: 'indirect' }],
    ] as const) {
      const nodes = [shot, ...sources, { ...text, id: 'unconnected' }];
      const edges = sources.map((source, i) => ({ id: source.id, source: source.id, target: sources[i + 1]?.id ?? target }));
      await f.store.updateCanvas(id, cid, { nodes, edges });
      await reload();
      const initial = state.getActiveCanvas();
      state.updateNode(sources[0].id, patch, true, true);
      assert.ok(await canvasSaves.flushAll());
      const edited = await read();
      const { stale, staleReason, staleSince } = edited.nodes[0].data;
      assert.ok(stale && staleReason && staleSince);
      Object.assign(edited.nodes[0].data, { stale: false, staleReason: undefined, staleSince: undefined });
      edited.nodes.at(-1)!.data.prompt = 'unrelated edit during lookup';
      // Undoing a connection changes inputs even when no node field changes.
      const disconnected = f.reopen().mergeClientCanvasNodes(await read(), edited.nodes, false, []);
      assert.equal(disconnected[0].data.stale, false);
      // Empty connections and edits supply no inputs. Replacing a populated
      // connection with an empty one still removes the original input.
      const previous = await read();
      const empty: CanvasNode = { ...text, id: 'empty', data: { ...text.data, prompt: '' } };
      const extra = { id: 'empty-link', source: empty.id, target };
      const withEmpty = [...edited.nodes, empty];
      const executor = f.reopen();
      assert.equal(executor.mergeClientCanvasNodes(previous, withEmpty, false, [extra])[0].data.stale, false);
      const connected = [...edges, extra];
      const added = executor.mergeClientCanvasNodes(previous, withEmpty, false, connected);
      assert.equal(added[0].data.stale, false);
      for (const [nodeType, patch] of [['text', { prompt: ' ' }], ['image', { seed: 42 }]] as const) {
        const source = { ...empty, type: nodeType, data: { ...empty.data, nodeType } };
        const before = { ...previous, nodes: [...previous.nodes, source], edges: connected };
        const after = [...edited.nodes, { ...source, data: { ...source.data, ...patch } }];
        assert.partialDeepStrictEqual(executor.mergeClientCanvasNodes(before, after)[0].data, { stale, staleReason, staleSince });
      }
      const response = await f.app.request(url, { method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nodes: edited.nodes, edges, expectedRevision: edited.revision }) });
      assert.equal(response.status, 200, await response.text());
      const saved = await reload();
      assert.equal(saved.stale, stale);
      assert.equal(saved.staleReason, staleReason);
      assert.equal(saved.staleSince, staleSince);
      assert.deepEqual(saved.takeHistory, shot.data.takeHistory);
      assert.equal(saved.activeTakeIndex, shot.data.activeTakeIndex);
      await state.runStaleNodes();
      assert.ok(runs.pop()?.includes(target));

      let beforeUndo = saved;
      if (sources.length === 2) {
        const recovery = kind === 'image' ? await f.submit(await f.choose('recover'))
          : await f.app.request('/api/projects/' + id + '/video-orders/' + f.orderId + '/recover', { method: 'POST' });
        assert.equal(recovery.status, 200, await recovery.text());
        beforeUndo = await reload();
        assert.equal(beforeUndo.takeHistory!.at(-1)?.id, f.takeId);
        // The lookup started before recovery appended a take. Its save also carries a new prompt.
        const recovered = await read();
        const clean = structuredClone(initial.nodes);
        Object.assign(clean[0].data, { status: 'running', stale: false });
        // A late legacy lookup with shorter history still gets main's protection.
        assert.equal(f.reopen().mergeClientCanvasNodes(recovered, clean, false, edges)[0].data.stale, true);
        assert.equal(f.reopen().mergeClientCanvasNodes(recovered, clean, true, edges)[0].data.stale, false);
        edited.nodes[0].data.prompt = 'concurrent edit';
        const late = await f.app.request(url, { method: 'PUT', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ nodes: edited.nodes, edges, expectedRevision: recovered.revision }) });
        assert.equal(late.status, 200, await late.text());
        const reopened = await reload();
        assert.partialDeepStrictEqual(reopened, { stale, staleReason, staleSince, prompt: 'concurrent edit' });
        assert.deepEqual(reopened.takeHistory, beforeUndo.takeHistory);
        await state.runStaleNodes();
        assert.ok(runs.pop()?.includes(target));
        // Only a current editor can explicitly identify Undo across recovery.
        api.saveCanvas = save;
      }
      state.undo();
      assert.ok(await canvasSaves.flushAll());
      const restored = await reload();
      assert.ok(!restored.stale);
      assert.deepEqual(restored.takeHistory, beforeUndo.takeHistory);
      assert.equal(restored.activeTakeIndex, shot.data.activeTakeIndex);
      await state.runStaleNodes();
      assert.deepEqual(runs, []);
      assert.deepEqual(f.keys(), keys);
    }
  });

  for (const count of [2, 4]) test(kind + ' reuses ' + count + ' outputs without batchCount after legacy Undo', async t => {
    const f = await setup(t, kind);
    const [id, cid, target] = f.args;
    const read = () => f.store.getCanvas(id, cid);
    const { nodes } = await read();
    const data = nodes[0].data;
    delete data.batchCount;
    data.seed = count === 2 ? 0 : 42;
    nodes.push({ id: 'text', type: 'text', position: nodes[0].position,
      data: { nodeType: 'text', label: 'Text', status: 'idle', prompt: 'connected' } });
    await f.store.updateCanvas(id, cid, { nodes, edges: [{ id: 'link', source: 'text', target }] });
    let requests = 0;
    const generate = async () => {
      requests++;
      return { model: data.model!, providerId: data.providerId, outputs: Array.from({ length: count }, (_, i) =>
        kind === 'image' ? { buffer: makeValidPng(i + 1), mimeType: 'image/png' }
          : { buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4' }) };
    };
    const unexpected = async (): Promise<never> => { throw new Error('unexpected provider'); };
    // A pre-batch provider could return several outputs from one request.
    const executor = new WorkflowExecutor(new ProjectStore(path.dirname(f.project.rootDir), {}, {}), {
      generateImage: generate, generateVideo: generate, generateText: unexpected, generateAudio: unexpected,
    });
    await executor.runNode(...f.args);
    const original = await read();
    assert.equal(original.nodes[0].data.outputAssets?.length, count);
    const edited = structuredClone(original.nodes);
    edited[1].data.prompt = 'changed';
    edited[0].data.stale = true;
    await f.store.updateCanvas(id, cid, { nodes: edited });
    const restored = f.reopen().mergeClientCanvasNodes(await read(), original.nodes);
    await f.store.updateCanvas(id, cid, { nodes: restored });
    const saved = await read();
    assert.deepEqual(saved.nodes[0].data, original.nodes[0].data);
    const response = await f.app.request(f.url.split('/nodes/')[0] + '/run-review', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nodeIds: [target], expectedRevision: saved.revision }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json() as RunReview).rows[0].state, 'reuse');
    assert.equal(requests, 1);
    assert.deepEqual(f.keys(), []);
  });
}

for (const kind of ['image', 'video'] as const) for (const [client, count] of [
  ['reconnect', 1], ['reconnect', 2], ['reconnect', 4],
  ['legacy', 1], ['legacy', 2], ['draft', 1], ['draft', 2],
  ['shared save', 1], ['shared save', 2], ['draft shared save', 1], ['draft shared save', 2],
  ['shared save', 4], ['draft shared save', 4],
  ['undo all shared save', 1], ['undo all shared save', 2], ['undo all shared save', 4],
  ['draft undo all shared save', 1], ['draft undo all shared save', 2], ['draft undo all shared save', 4],
  ['new links shared save', 1], ['draft new links shared save', 2],
  ['one save', 1], ['draft after one save', 2], ['redo', 2], ['unfinished image', 1],
] as const) {
  test(kind + ' combined Undo via ' + client + ' with batch size ' + count, async t => {
    const f = await setup(t, kind, count);
    const [projectId, canvasId, nodeId] = f.args;
    const url = f.url.split('/nodes/')[0];
    const read = () => f.store.getCanvas(projectId, canvasId);
    const { nodes } = await read();
    nodes.push({ id: 'text', type: 'text', position: nodes[0].position,
      data: { nodeType: 'text', label: 'Source', status: 'idle', prompt: 'upstream' } });
    const reconnect = client === 'reconnect';
    const indirect = client === 'unfinished image' || reconnect;
    const shared = client.endsWith('shared save');
    if (shared) nodes.push({ ...nodes[1], id: 'second' });
    if (indirect || shared) nodes.push({ id: 'empty', type: 'image', position: nodes[0].position,
      data: { nodeType: 'image', label: 'Empty', status: 'idle' } });
    const edges = reconnect ? [{ id: 'original', source: 'empty', target: nodeId }]
      : shared && !client.includes('new links') ? [{ id: 'input', source: 'text', target: 'empty' }] : [];
    await f.store.updateCanvas(projectId, canvasId, { nodes, edges });
    const generated = await f.submit();
    assert.equal(generated.status, 200, await generated.text());
    const original = await read();
    assert.equal(f.keys().length, count);
    assert.equal(original.nodes[0].data.takeHistory?.length, count);
    const { useAppStore, canvasSaves, api, server } = await loadCanvasStore(t);
    const save = api.saveCanvas;
    api.saveCanvas = (id: string, canvas: CanvasDocument, client: string) => save(id, canvas, client);
    const headers = { 'content-type': 'application/json' };
    const send = globalThis.fetch;
    const saves: unknown[] = [];
    t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
      if (input !== url) return send(input, init);
      const result = await f.app.request(url, init);
      assert.equal(result.status, 200);
      saves.push(JSON.parse(String(init?.body)).historyRestore);
      return result;
    });
    const key = projectId + ':' + canvasId;
    useAppStore.setState({
      activeProjectId: projectId, activeCanvasId: canvasId, canvases: { [key]: original },
      pushToast: () => {},
      runWorkflow: async (scope: { nodeIds: string[] }) => {
        const result = await f.app.request(url + '/run?wait=1', { method: 'POST', headers, body: JSON.stringify(scope) });
        assert.equal(result.status, 200, await result.text());
      },
    });
    const state = useAppStore.getState();
    const separate = shared || client === 'legacy' || client === 'draft';
    if (reconnect) {
      state.connectNodes('text', 'empty');
      state.deleteElements([], ['original']);
      state.connectNodes('empty', nodeId);
      assert.notEqual(state.getActiveCanvas().edges.at(-1).id, 'original');
    } else if (indirect) {
      state.connectNodes('empty', nodeId);
      state.connectNodes('text', 'empty');
    } else {
      if (client.includes('new links')) state.connectNodes('text', 'empty');
      if (shared) state.connectNodes('empty', nodeId);
      state.connectNodes(shared ? 'second' : 'text', nodeId);
      if (separate) assert.ok(await canvasSaves.flushAll());
      state.deleteElements([], [state.getActiveCanvas().edges.at(-1).id]);
    }
    assert.ok(await canvasSaves.flushAll());
    const edited = await read();
    assert.equal(edited.nodes[0].data.stale, true);
    const undoAll = reconnect || client.includes('undo all');
    const restoredEdges = undoAll ? original.edges : indirect ? edited.edges.slice(0, 1) : edited.edges;
    if (indirect) {
      const lookup = structuredClone(edited.nodes);
      Object.assign(lookup[0].data, { stale: false, staleReason: undefined, staleSince: undefined });
      const saved = f.reopen().mergeClientCanvasNodes(edited, lookup, false, edited.edges);
      if (reconnect) assert.partialDeepStrictEqual(saved[0].data, edited.nodes[0].data);
      else assert.equal(saved[0].data.stale, false); // No saved clean route before the ancestor edit.
    } else if (shared) {
      assert.deepEqual(edited.edges.map(edge => edge.source), ['text', 'empty']);
    } else {
      assert.deepEqual(edited.edges, original.edges);
    }
    const draft = client.startsWith('draft');
    if (draft) useAppStore.setState({ saveCanvas: async () => {} });
    state.undo();
    if (!indirect || reconnect) state.undo();
    if (undoAll) state.undo();
    if (client === 'redo') {
      assert.ok(await canvasSaves.flushAll());
      state.redo();
      state.redo();
      assert.ok(await canvasSaves.flushAll());
      state.undo();
      state.undo();
    }
    if (draft) {
      // Reopen after Undo updated the local graph but before its PUT.
      const { encodeDraft, decodeDraft } = await server.ssrLoadModule('/src/store/canvasDrafts.ts');
      const draftKey = ['local', f.project.rootDir, projectId, canvasId, 'writer'];
      const { historyPast, historyFuture } = useAppStore.getState();
      const payload = encodeDraft(state.getActiveCanvas(), historyPast[key], historyFuture[key], edited);
      useAppStore.setState({
        saveCanvas: state.saveCanvas, accountStatus: { signedIn: false }, projects: [f.project], canvases: { [key]: edited },
      });
      assert.ok(state.restoreCanvasDraft(draftKey, decodeDraft(draftKey, payload), edited));
    }
    assert.ok(await canvasSaves.flushAll());
    const restored = await read();
    useAppStore.setState({ canvases: { [key]: restored } });
    await state.runStaleNodes();
    assert.deepEqual(saves, Array(separate ? 3 : client === 'redo' ? 4 : 2).fill(undefined));
    assert.deepEqual({ requests: f.keys().length, takes: (await read()).nodes[0].data.takeHistory?.length },
      { requests: count, takes: count });
    assert.deepEqual(restored.edges, restoredEdges);
    assert.deepEqual(restored.nodes, original.nodes);
  });
}

test('real edits survive a settled lookup and regeneration discards the warning baseline', async t => {
  const f = await setup(t, 'image', 1);
  const [projectId, canvasId, target] = f.args;
  const read = () => f.store.getCanvas(projectId, canvasId);
  const { useAppStore } = await loadCanvasStore(t);
  const key = projectId + ':' + canvasId;
  useAppStore.setState({ activeProjectId: projectId, activeCanvasId: canvasId, pushToast: () => {},
    runWorkflow: async ({ nodeIds }: { nodeIds: string[] }) => {
      assert.ok(nodeIds.includes(target));
      assert.equal((await f.submit()).status, 200);
    } });
  assert.equal((await f.submit()).status, 200);
  const { nodes } = await read();
  for (const id of ['text', 'replacement']) nodes.push({ id, type: 'text', position: nodes[0].position,
    data: { nodeType: 'text', label: 'Source', status: 'idle', prompt: id } });
  await f.store.updateCanvas(projectId, canvasId, { nodes });
  for (const edit of ['add', 'source', 'replace', 'remove', 'prompt', 'settings']) {
    const original = await read();
    const { nodes, edges } = structuredClone(original);
    if (edit === 'add') edges.push({ id: 'link', source: 'text', target });
    if (edit === 'source') nodes[1].data.prompt = 'changed';
    if (edit === 'replace') edges[0].source = 'replacement';
    if (edit === 'remove') edges.pop();
    if (edit === 'prompt') nodes[0].data.prompt = 'edited';
    if (edit === 'settings') nodes[0].data.seed = 42;
    const warning = { stale: true, staleReason: 'changed', staleSince: '2026-01-01T00:00:00.000Z' };
    Object.assign(nodes[0].data, warning);
    const edited = f.reopen().mergeClientCanvasNodes(original, nodes, false, edges);
    assert.ok(edited[0].data.staleBaseInputs);
    Object.assign(nodes[0].data, { stale: false, staleReason: undefined, staleSince: undefined });
    const lookup = f.reopen().mergeClientCanvasNodes({ ...original, nodes: edited, edges }, nodes, false, edges);
    await f.store.updateCanvas(projectId, canvasId, { nodes: lookup, edges });
    const reopened = await read();
    assert.partialDeepStrictEqual(reopened.nodes[0].data, warning, edit);
    useAppStore.setState({ canvases: { [key]: reopened } });
    const count = f.keys().length;
    await useAppStore.getState().runStaleNodes();
    const regenerated = (await read()).nodes[0].data;
    assert.equal(f.keys().length, count + 1, edit);
    assert.equal(regenerated.takeHistory?.length, count + 1, edit);
    assert.equal(regenerated.stale, false);
    assert.equal(regenerated.staleBaseInputs, undefined);
  }
});
