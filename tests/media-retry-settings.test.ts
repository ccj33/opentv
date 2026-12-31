import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { takeFingerprints } from '../server/workflows/run-review.ts';
import { setup } from './fixtures/media-retry.ts';
import { loadCanvasStore } from './helpers/canvas-store.ts';

async function openEditor(t: TestContext, f: Awaited<ReturnType<typeof setup>>) {
  const [id, cid] = f.args;
  const { useAppStore, canvasSaves } = await loadCanvasStore(t);
  const send = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input: string, init?: RequestInit) =>
    typeof input === 'string' && input.startsWith('/api/') ? f.app.request(input, init) : send(input, init));
  const key = id + ':' + cid;
  const reopen = async () => {
    const canvas = await f.store.getCanvas(id, cid);
    useAppStore.setState({ canvases: { [key]: canvas } });
    return canvas;
  };
  await reopen();
  useAppStore.setState({
    activeProjectId: id, activeCanvasId: cid, pushToast: () => {},
    bootstrapped: true, modelsLoaded: true, modelsStatus: 'ready',
    projects: [await f.store.getProject(id)], accountStatus: await f.studio.providers.getAccountStatus(),
    models: (await f.studio.providers.listModelsWithWarnings()).models,
    providers: await f.studio.providers.listProviders(), requestConfirmation: async () => true,
    refreshProjects: async () => {}, refreshProjectAssets: async () => {},
  });
  return { editor: useAppStore.getState(), canvasSaves, reopen };
}

for (const revertImage of [false, true]) {
  test('reverting duration with a ' + (revertImage ? 'reverted' : 'stale') + ' upstream image', async t => {
    const f = await setup(t, 'video', 1);
    const [id, cid, shot] = f.args;
    const { nodes } = await f.store.getCanvas(id, cid);
    nodes[0].data.mode = 'image-to-video';
    nodes.push({ id: 'image', type: 'image', position: { x: 0, y: 0 },
      data: { label: 'Image', status: 'idle', nodeType: 'image', model: 'opendesign:nano-banana-3',
        providerId: 'opendesign-account', prompt: 'frame', mode: 'text-to-image', resolution: '1K', batchCount: 1 } });
    await f.store.updateCanvas(id, cid, { nodes, edges: [{ id: 'link', source: 'image', target: shot }] });
    await f.studio.executor.runWorkflow(id, cid, { all: true });
    assert.equal(f.keys().length, 2);
    const { editor, canvasSaves, reopen } = await openEditor(t, f);
    const original = await reopen();
    editor.updateNode('image', { resolution: '2K' }, true, true);
    assert.ok(await canvasSaves.flushAll());
    editor.updateNode(shot, { durationSec: 10 }, true, true);
    assert.ok(await canvasSaves.flushAll());
    editor.updateNode(shot, { durationSec: 5 }, true, true);
    assert.ok(await canvasSaves.flushAll());
    const edited = await reopen();
    assert.equal(edited.nodes[0].data.stale, true);
    if (revertImage) {
      editor.updateNode('image', { resolution: '1K' }, true, true);
      assert.ok(await canvasSaves.flushAll());
      await reopen();
    }
    await editor.runStaleNodes();
    assert.equal(f.keys().length, revertImage ? 2 : 4);
    const completed = await reopen();
    for (const [i, node] of completed.nodes.entries()) {
      assert.equal(node.data.stale, false);
      assert.equal(node.data.takeHistory?.length, revertImage ? 1 : 2);
      assert.deepEqual(node.data.takeHistory?.[0], original.nodes[i].data.takeHistory?.[0]);
    }
    if (!revertImage) {
      assert.equal(JSON.parse(f.state.requests[2].body).output.resolution, '2K');
      assert.equal(JSON.parse(f.state.requests[3].body).duration, 5);
    }
  });
}

async function interruptVideo(f: Awaited<ReturnType<typeof setup>>) {
  f.state.pollFailure = { status: 401, body: {} };
  assert.ok(!(await f.submit()).ok);
  f.state.pollFailure = undefined;
  return (await f.store.getProject(f.args[0])).videoOrders![0];
}

for (const [setting, initial, edit, revert] of [
  ['resolution', { resolution: undefined }, { durationSec: 10 }, { durationSec: 5 }],
  ['duration', { durationSec: undefined, resolution: '720p' }, { resolution: '1080p' }, { resolution: '720p' }],
  ['both gateway defaults', { durationSec: 8, resolution: '4K' }, undefined, undefined],
] as const) {
  test('recovery reuses the submitted video after inheriting ' + setting, async t => {
    const f = await setup(t, 'video', 1);
    const [id, , shot] = f.args;
    await f.store.updateNode(...f.args, { data: initial });
    const order = await interruptVideo(f);
    const submitted = { durationSec: 5, resolution: '720p' };
    assert.partialDeepStrictEqual(order.take, submitted);
    const { editor, canvasSaves, reopen } = await openEditor(t, f);
    if (edit) {
      editor.updateNode(shot, edit, true, true);
      assert.ok(await canvasSaves.flushAll());
    }
    await f.reopen().recoverVideoOrder(id, order.id);
    const recovered = (await reopen()).nodes[0].data;
    if (revert) {
      assert.partialDeepStrictEqual(recovered, { ...submitted, ...edit, stale: true });
      editor.updateNode(shot, revert, true, true);
      assert.ok(await canvasSaves.flushAll());
    }
    await reopen();
    await editor.runStaleNodes();
    const completed = (await reopen()).nodes[0].data;
    assert.deepEqual([f.keys().length, completed.takeHistory?.length], [1, 1]);
    assert.partialDeepStrictEqual(completed, { ...submitted, stale: false });
    assert.deepEqual(completed.takeHistory, recovered.takeHistory);
  });
}

for (const quick of [true, false]) {
  test('recovered video survives reverting ' + (quick ? 'before autosave' : 'the prompt last'), async t => {
    const f = await setup(t, 'video', 1);
    const [id, , shot] = f.args;
    const order = await interruptVideo(f);
    await f.reopen().recoverVideoOrder(id, order.id);
    const { editor, canvasSaves, reopen } = await openEditor(t, f);
    editor.updateNode(shot, { durationSec: 10, ...(!quick && { prompt: 'edited' }) }, true, true);
    if (!quick) assert.ok(await canvasSaves.flushAll());
    editor.updateNode(shot, { durationSec: 5 }, true, true);
    if (!quick) {
      assert.ok(await canvasSaves.flushAll());
      assert.equal((await reopen()).nodes[0].data.stale, true);
      editor.updateNode(shot, { prompt: 'original' }, true, true);
    }
    assert.ok(await canvasSaves.flushAll());
    await reopen();
    await editor.runStaleNodes();
    assert.equal(f.keys().length, 1);
    assert.deepEqual((await reopen()).nodes[0].data.takeHistory?.map(take => take.id), [order.take.id]);
  });
}

test('reverting a pending duration edit reuses the recovered video after reopening', async t => {
  const f = await setup(t, 'video', 1);
  const [id, , shot] = f.args;
  const order = await interruptVideo(f);
  const { editor, canvasSaves, reopen } = await openEditor(t, f);
  editor.updateNode(shot, { durationSec: 10 }, true, true);
  assert.ok(await canvasSaves.flushAll());
  await f.reopen().recoverVideoOrder(id, order.id);
  const recovered = (await reopen()).nodes[0].data;
  assert.partialDeepStrictEqual(recovered, { durationSec: 10, stale: true });
  assert.equal(recovered.takeHistory?.[0].durationSec, 5);
  assert.ok(order.batch?.inputFingerprint);
  const fingerprints = await takeFingerprints(f.store, id, order.batch.inputFingerprint, recovered.outputAssets!, undefined);
  assert.partialDeepStrictEqual(recovered.takeHistory![0], fingerprints);
  editor.updateNode(shot, { durationSec: 5 }, true, true);
  assert.ok(await canvasSaves.flushAll());
  await reopen();
  await editor.runStaleNodes();
  assert.equal(f.keys().length, 1);
  const completed = (await reopen()).nodes[0].data;
  assert.equal(completed.stale, false);
  assert.equal(completed.takeHistory?.length, 1);
  assert.deepEqual(completed.takeHistory, recovered.takeHistory);
});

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
    const { editor, canvasSaves, reopen } = await openEditor(t, f);
    const headers = { 'content-type': 'application/json' };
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
    const reopened = await reopen();
    assert.equal(f.keys().length, 1);
    assert.deepEqual(reopened.nodes[0].data.takeHistory, original.nodes[0].data.takeHistory);
    assert.partialDeepStrictEqual(reopened.nodes[0].data, { stale: true, staleReason, staleSince, [field]: after });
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
  const order = await interruptVideo(f);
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
