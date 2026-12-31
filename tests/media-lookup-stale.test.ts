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
