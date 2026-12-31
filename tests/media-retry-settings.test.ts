import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setup } from './fixtures/media-retry.ts';
import { loadCanvasStore } from './helpers/canvas-store.ts';

for (const [kind, field, before, after] of [
  ['image', 'resolution', '1K', '2K'],
  ['video', 'resolution', '720p', '1080p'],
  ['video', 'durationSec', 5, 10],
] as const) {
  test(kind + ' ' + field + ' survives a settled lookup and Run Stale Nodes', async t => {
    const f = await setup(t, kind, 1);
    const [id, cid, shot] = f.args;
    const url = f.url.split('/nodes/')[0];
    const read = () => f.store.getCanvas(id, cid);
    await f.store.updateNode(...f.args, { data: { [field]: before } });
    if (kind === 'image') {
      // Older projects can have several outputs without a batch count.
      await f.store.updateNode(...f.args, { data: { batchCount: undefined } });
      const providers = f.studio.providers;
      const generate = providers.generateImage.bind(providers);
      t.mock.method(providers, 'generateImage', async (input: Parameters<typeof generate>[0]) => {
        const result = await generate(input);
        return { ...result, outputs: [...result.outputs, ...result.outputs] };
      }, { times: 1 });
    }
    const generated = await f.submit();
    assert.equal(generated.status, 200, await generated.text());
    const original = await read();
    if (kind === 'image') {
      assert.equal(original.nodes[0].data.batchCount, undefined);
      assert.equal(original.nodes[0].data.outputAssets?.length, 2);
    }
    const { useAppStore, canvasSaves } = await loadCanvasStore(t);
    const send = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (input: string, init?: RequestInit) =>
      typeof input === 'string' && input.startsWith('/api/') ? f.app.request(input, init) : send(input, init));
    const key = id + ':' + cid;
    const headers = { 'content-type': 'application/json' };
    useAppStore.setState({
      activeProjectId: id, activeCanvasId: cid, canvases: { [key]: original }, pushToast: () => {},
      bootstrapped: true, modelsLoaded: true, modelsStatus: 'ready',
      projects: [await f.store.getProject(id)], accountStatus: await f.studio.providers.getAccountStatus(),
      models: (await f.studio.providers.listModelsWithWarnings()).models,
      providers: await f.studio.providers.listProviders(), requestConfirmation: async () => true,
      refreshProjects: async () => {}, refreshProjectAssets: async () => {},
    });
    const editor = useAppStore.getState();
    editor.updateNode(shot, { [field]: after }, true, true);
    assert.ok(await canvasSaves.flushAll());
    assert.equal((await read()).nodes[0].data.stale, true);
    editor.updateNode(shot, { [field]: before }, true, true);
    assert.ok(await canvasSaves.flushAll());
    assert.equal((await read()).nodes[0].data.stale, false, 'reverting reuses the take');
    await editor.runStaleNodes();
    assert.equal(f.keys().length, 1);
    editor.updateNode(shot, { [field]: after }, true, true);
    assert.ok(await canvasSaves.flushAll());
    await f.view();
    const edited = await read();
    const { staleReason, staleSince } = edited.nodes[0].data;
    const nodes = structuredClone(edited.nodes);
    Object.assign(nodes[0].data, { stale: false, staleReason: undefined, staleSince: undefined });
    const saved = await f.app.request(url, { method: 'PUT', headers,
      body: JSON.stringify({ nodes, expectedRevision: edited.revision }) });
    assert.equal(saved.status, 200, await saved.text());
    const reopened = await read();
    assert.equal(f.keys().length, 1);
    assert.deepEqual(reopened.nodes[0].data.takeHistory, original.nodes[0].data.takeHistory);
    assert.partialDeepStrictEqual(reopened.nodes[0].data, { stale: true, staleReason, staleSince, [field]: after });
    useAppStore.setState({ canvases: { [key]: reopened } });
    await editor.runStaleNodes();
    assert.equal(f.keys().length, 2);
    const body = JSON.parse(f.state.requests[1].body);
    assert.equal(kind === 'image' ? body.output?.resolution : body[field === 'durationSec' ? 'duration' : field], after);
    const completed = (await read()).nodes[0].data;
    assert.partialDeepStrictEqual(completed, { stale: false, [field]: after });
    assert.equal(completed.takeHistory?.length, 2);
    assert.deepEqual(completed.takeHistory?.[0], original.nodes[0].data.takeHistory?.[0]);
    assert.equal(completed.takeHistory?.[1][field], after);
  });
}

test('video recovery keeps explicit settings and inherits omitted settings', async t => {
  const f = await setup(t, 'video', 1);
  const [id, cid] = f.args;
  f.state.pollFailure = { status: 401, body: {} };
  assert.ok(!(await f.submit()).ok);
  f.state.pollFailure = undefined;
  const order = (await f.store.getProject(id)).videoOrders![0];
  const { nodes } = await f.store.getCanvas(id, cid);
  nodes[0].data.durationSec = 10;
  delete nodes[0].data.resolution;
  await f.store.updateCanvas(id, cid, { nodes });
  await f.reopen().recoverVideoOrder(id, order.id);
  const data = (await f.store.getCanvas(id, cid)).nodes[0].data;
  assert.equal(f.keys().length, 1);
  assert.partialDeepStrictEqual(data.takeHistory![0], { durationSec: 5, resolution: '1080p' });
  assert.partialDeepStrictEqual(data, { stale: true, durationSec: 10, resolution: '1080p' });
});

for (const indirect of [false, true]) {
  test('Undo ' + (indirect ? 'through an unfinished image' : 'both connection edits before autosave'), async t => {
    const f = await setup(t, 'image', 1);
    const [id, cid, shot] = f.args;
    const read = () => f.store.getCanvas(id, cid);
    assert.equal((await f.submit()).status, 200);
    const { nodes } = await read();
    const position = { x: 0, y: 0 };
    nodes.push({ id: 'text', type: 'text', position,
      data: { label: 'Source', nodeType: 'text', status: 'idle', prompt: 'input' } });
    if (indirect) nodes.push({ id: 'middle', type: 'image', position,
      data: { label: 'Unfinished', nodeType: 'image', status: 'idle' } });
    const edges = indirect ? [{ id: 'link', source: 'middle', target: shot }] : [];
    await f.store.updateCanvas(id, cid, { nodes, edges });
    const { useAppStore, canvasSaves } = await loadCanvasStore(t);
    const send = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (input: string, init?: RequestInit) =>
      typeof input === 'string' && input.startsWith('/api/') ? f.app.request(input, init) : send(input, init));
    const key = id + ':' + cid;
    useAppStore.setState({
      activeProjectId: id, activeCanvasId: cid, canvases: { [key]: await read() }, pushToast: () => {},
      runWorkflow: async () => assert.fail('Undo should leave no stale shots'),
    });
    const editor = useAppStore.getState();
    editor.connectNodes('text', indirect ? 'middle' : shot);
    const connected = editor.getActiveCanvas();
    assert.equal(connected.edges.length, edges.length + 1);
    if (!indirect) editor.deleteEdges([connected.edges[0].id]);
    assert.ok(await canvasSaves.flushAll());
    assert.equal((await read()).nodes[0].data.stale, true);
    editor.undo();
    if (!indirect) editor.undo();
    assert.ok(await canvasSaves.flushAll());
    const reopened = await read();
    assert.deepEqual(reopened.edges, edges);
    assert.equal(reopened.nodes[0].data.stale, false);
    useAppStore.setState({ canvases: { [key]: reopened } });
    await editor.runStaleNodes();
    assert.equal(f.keys().length, 1);
    assert.deepEqual((await read()).nodes[0].data.takeHistory, nodes[0].data.takeHistory);
  });
}
