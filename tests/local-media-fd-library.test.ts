import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs, { mkdir, mkdtemp, readFile, readdir, realpath, rm, statfs, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { saveLocalMedia } from '../server/providers/local-media-save.ts';
import { rawProcessEnv } from '../server/providers/store.ts';

const run = promisify(execFile);

const options = { skip: process.platform === 'win32' };
test('direct save keeps both originals and allows retry on EMFILE', options,
  t => exhaustDescriptors(t, 'direct'));
test('direct rollback accepts 64 KiB destination reads and allows retry after a second write failure', options,
  t => exhaustDescriptors(t, 'short-read'));
test('configured library keeps both originals and allows retry when the second open exhausts ulimit -n 64', options,
  t => exhaustDescriptors(t, 'clean'));
test('configured library rolls back with no free descriptors after publication', options,
  t => exhaustDescriptors(t, 'rollback'));
test('configured library retains backups when the preference changes at exhaustion', options,
  t => exhaustDescriptors(t, 'stale'));
test('configured library retains backups when the preference is edited in place', options,
  t => exhaustDescriptors(t, 'in-place'));
test('configured library retains backups when the root is replaced', options,
  t => exhaustDescriptors(t, 'replaced'));

test('a mixed three-file batch restores a partial last write without reopening any file', options, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media mixed-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const [first, second, third] = ['frame.png', 'frame-2.png', 'frame-3.png'].map(name => join(dir, name));
  const original = Buffer.alloc(100, 1);
  await writeFile(second, original);
  await writeFile(third, original);
  const outputs = [2, 3, 4].map(value => ({ buffer: Buffer.alloc(100, value), mimeType: 'image/png' }));
  let publishing = false;
  let reopens = 0;
  let partial = false;
  const { open, rename } = fs;
  t.mock.method(fs, 'rename', async (...args: Parameters<typeof rename>) => {
    await rename(...args);
    if (args[1] === first) publishing = true;
  });
  t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    if (publishing) {
      reopens++;
      throw Object.assign(new Error('descriptor limit'), { code: 'ENFILE' });
    }
    const handle = await open(...args);
    if (args[0] === third) {
      const write = handle.write.bind(handle);
      t.mock.method(handle, 'write', async (data: Buffer, offset: number, length: number, position: number) => {
        if (data !== outputs[2].buffer) return write(data, offset, length, position);
        if (offset) throw Object.assign(new Error('write failed'), { code: 'EIO' });
        partial = true;
        return write(data, offset, 37, position);
      });
    }
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  await assert.rejects(saveLocalMedia({ modelId: 'local', providerId: 'local', outputs }, first), { code: 'EIO' });
  assert.ok(partial);
  assert.equal(reopens, 0);
  assert.deepEqual(await readFile(second), original);
  assert.deepEqual(await readFile(third), original);
  assert.deepEqual((await readdir(dir)).sort(), ['frame-2.png', 'frame-3.png']);
});

const mappedOptions = { skip: process.platform !== 'linux' || spawnSync('python3', ['--version']).status !== 0 };
test('descriptor exhaustion preserves shared mappings and recoverable originals', mappedOptions, async t => {
  const covered = new Set<number>();
  for (const base of new Set([tmpdir(), '/tmp', '/dev/shm'])) {
    const info = await statfs(base).catch(error => {
      if (error.code !== 'ENOENT' && error.code !== 'EACCES') throw error;
    });
    if (!info || covered.has(info.type)) continue;
    const root = await mkdtemp(join(base, 'media-mapped-')).catch(error => {
      if (base === tmpdir() || !['EROFS', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    });
    if (!root) continue;
    t.after(() => rm(root, { recursive: true, force: true }));
    covered.add(info.type);
    for (const size of ['shorter', 'equal', 'longer']) {
      // On tmpfs the shorter save stops before rollback is reachable.
      const points = ['exhaustion', 'held'];
      if (size !== 'shorter' || info.type !== 0x01021994) points.push('compare', 'write', 'retry');
      if (size === 'longer') points.push('tail', 'identity', 'truncate');
      for (const point of points) {
        await t.test(`mapped edit at ${point} with ${size} replacement on fs 0x${info.type.toString(16)}`,
          sub => exhaustDescriptors(sub, size, point, root));
      }
    }
  }
});

async function exhaustDescriptors(t: TestContext, mode: string, point = '', base = tmpdir()) {
  const dir = await realpath(await mkdtemp(join(base, 'media library-emfile-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const isolatedHome = join(dir, 'home');
  const locksDir = join(dir, 'locks');
  await mkdir(isolatedHome, { recursive: true });
  await mkdir(locksDir, { recursive: true });
  const childScript = `
    import assert from 'node:assert/strict';
    import { spawn } from 'node:child_process';
    import { createInterface } from 'node:readline';
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
    import { join } from 'node:path';
    import { mock } from 'node:test';
    import { identifyLibrary, LibraryWriter } from './server/projects/library-lock.ts';
    import { saveLocalMedia } from './server/providers/local-media-save.ts';

    const [root, mode, point] = process.argv.slice(1);
    const changed = ['stale', 'in-place', 'replaced'].includes(mode);
    const direct = mode === 'direct' || mode === 'short-read';
    const libraryDir = join(root, 'projects');
    const locksDir = join(root, 'locks');
    const configPath = join(root, 'projects-location.json');
    await mkdir(libraryDir, { recursive: true });
    const identity = identifyLibrary(libraryDir);
    const config = {
      schemaVersion: 1,
      revision: 1,
      active: { path: libraryDir, id: identity.id, volumeId: identity.volumeId },
      knownRoots: [],
    };
    await writeFile(configPath, JSON.stringify(config));
    if (mode === 'stale') await writeFile(configPath + '.next', JSON.stringify({ ...config, revision: 2 }));

    const location = {
      ok: true,
      dir: libraryDir,
      source: 'config',
      configPath,
      revision: 1,
      activeId: identity.id,
      volumeId: identity.volumeId,
      knownRoots: [],
      overriddenByEnv: false,
    };

    const first = join(libraryDir, 'frame.png');
    const second = join(libraryDir, 'frame-2.png');
    const cut = 64 * 1024;
    const tail = ['tail', 'identity', 'truncate'].includes(point);
    const original1 = Buffer.alloc(mode === 'shorter' ? 20 * cut : mode === 'longer' ? 8 * cut : 16 * cut, 1);
    const original2 = Buffer.from('library-original-2');
    const next1 = Buffer.alloc(16 * cut, 2);
    const expected = Buffer.from(next1);
    const editOffset = tail ? original1.length + 4096 : 70000;
    const next2 = Buffer.from('library-replacement-2');
    await writeFile(first, original1);
    await writeFile(second, original2);

    const writer = new LibraryWriter(location, undefined, {
      OPENTV_TEST_MODE: '1', OPENTV_LIBRARY_LOCKS_DIR: locksDir,
    });
    const outputs = [next1, next2].map(buffer => ({ mimeType: 'image/png', buffer }));
    const held = [];
    let edited = false;
    let editor, lines;
    let comparedTail = false;
    let mutations = 0;
    let shortReads = 0;
    async function startEditor() {
      // Dirty the page without changing its contents before publication records its timestamps.
      editor = spawn('python3', ['-u', '-c', [
        'import mmap, sys',
        'f = open(sys.argv[1], "r+b")',
        'm = mmap.mmap(f.fileno(), 0, mmap.MAP_SHARED)',
        'off = int(sys.argv[2]); m[off] = m[off]',
        'print("ready")',
        'sys.stdin.readline()',
        'm[off:off+4] = b"EDIT"',
        'print("edited")',
        'sys.stdin.readline()', // Keep the pipes open under descriptor pressure.
      ].join('; '), first, String(editOffset)]);
      lines = createInterface({ input: editor.stdout })[Symbol.asyncIterator]();
      assert.equal((await lines.next()).value, 'ready');
    }
    async function edit() {
      if (edited) return;
      editor.stdin.write('go\\n');
      assert.equal((await lines.next()).value, 'edited');
      const probe = Buffer.alloc(4);
      await held[0].read(probe, 0, 4, editOffset);
      assert.equal(probe.toString(), 'EDIT');
      expected.write('EDIT', editOffset);
      edited = true;
    }
    const realLstat = fs.lstat;
    mock.method(fs, 'lstat', async (target, ...args) => {
      if (point === 'identity' && comparedTail && target === first) await edit();
      return realLstat(target, ...args);
    });
    const realOpen = fs.open;
    async function exhaust() {
      await assert.rejects(async () => {
        for (;;) held.push(await realOpen(first, 'r'));
      }, { code: 'EMFILE' });
      if (point === 'exhaustion' || point === 'held') await edit();
    }
    // Keep the reserve-reopen races on the sequential path.
    let forceSequential = Boolean(point) && point !== 'held';
    mock.method(fs, 'open', async (target, flags, ...args) => {
      if (forceSequential && target === first && flags === 'r+') {
        forceSequential = false;
        throw Object.assign(new Error('descriptor limit'), { code: 'ENFILE' });
      }
      if ((point === 'held' || changed || mode === 'short-read' || mode === 'rollback') && target === second && flags === 'r+') {
        const handle = await realOpen(target, flags, ...args);
        handle.write = async () => {
          assert.deepEqual(await readFile(first), next1);
          if (mode === 'stale') await fs.rename(configPath + '.next', configPath);
          if (mode === 'in-place') await writeFile(configPath, JSON.stringify({ ...config, revision: 2 }));
          await exhaust();
          if (mode === 'replaced') {
            await fs.rename(libraryDir, libraryDir + '.moved');
            await mkdir(libraryDir);
          }
          throw Object.assign(new Error('write failed'), { code: changed || point === 'held' ? 'EMFILE' : 'EIO' });
        };
        return handle;
      }
      if (target === second && flags === 'r+' && !held.length) {
        if (point) assert.deepEqual(await readFile(first), next1);
        else assert.deepEqual(await readFile(first), original1);
        await exhaust();
      }
      const handle = await realOpen(target, flags, ...args);
      if (target !== first || flags !== 'r+') return handle;
      const write = handle.write.bind(handle);
      const read = handle.read.bind(handle);
      const truncate = handle.truncate.bind(handle);
      handle.read = async (buffer, offset, length, position) => {
        if (direct && length > cut) {
          shortReads++;
          length = cut;
        }
        const result = await read(buffer, offset, length, position);
        if (length > cut && position === 0 && point === 'compare') await edit();
        if (tail && length > cut && position === original1.length) {
          comparedTail = true;
          if (point === 'tail') await edit();
        }
        return result;
      };
      handle.write = async (buffer, offset, length, position) => {
        if (!held.length) {
          const result = await write(buffer, offset, length, position);
          if (point && position + result.bytesWritten === next1.length) await startEditor();
          return result;
        }
        mutations++;
        if (point === 'retry' && !position) return write(buffer, offset, cut, position);
        if (point === 'write' || point === 'retry') await edit();
        return write(buffer, offset, length, position);
      };
      handle.truncate = async size => {
        if (!held.length) return truncate(size);
        mutations++;
        if (point === 'truncate') await edit();
        return truncate(size);
      };
      return handle;
    });
    syncBuiltinESMExports();
    const save = () => saveLocalMedia({ model: 'mock', outputs }, first);
    let failure;
    try {
      if (mode === 'shorter' && (await fs.statfs(first)).type === 0x01021994) {
        // The guard must leave the mapped inode untouched even before any writes.
        await startEditor();
        const statfs = fs.statfs;
        mock.method(fs, 'statfs', async target => {
          held.push(await realOpen(first, 'r'));
          await edit();
          return statfs(target);
        });
        syncBuiltinESMExports();
        await assert.rejects(writer.run(save), error => /cannot safely shorten/i.test(error.cause.message));
        assert.ok(edited);
        original1.write('EDIT', editOffset);
        assert.deepEqual(await readFile(first), original1);
        assert.deepEqual(await readFile(second), original2);
      } else {
        await assert.rejects(direct ? save() : writer.run(save), error => {
          failure = error;
          return error.code === (mode === 'short-read' || mode === 'rollback' ? 'EIO' : 'EMFILE');
        });
        assert.ok(held.length);
        // If rollback stopped before the old hook, the mapping must still be live.
        if (point && !edited) await edit();
      }
    } finally {
      editor?.kill();
      mock.restoreAll();
      syncBuiltinESMExports();
      for (const handle of held) await handle.close();
    }
    if (mode === 'replaced') {
      assert.deepEqual(await readdir(libraryDir), []);
      await fs.rmdir(libraryDir);
      await fs.rename(libraryDir + '.moved', libraryDir);
    }
    assert.deepEqual(await readFile(second), original2);
    if (direct || mode === 'clean' || mode === 'rollback') {
      if (mode === 'clean' || mode === 'direct') assert.equal(mutations, 0);
      if (mode === 'short-read') assert.ok(shortReads > 0);
      assert.doesNotMatch(failure.message, /rollback failed/i);
      assert.ok((await readFile(first)).equals(original1));
      assert.deepEqual((await readdir(libraryDir)).sort(), ['frame-2.png', 'frame.png']);
      if (direct) await failure.retrySave();
      else await writer.run(() => failure.retrySave());
      assert.deepEqual(await readFile(first), next1);
      assert.deepEqual(await readFile(second), next2);
      assert.deepEqual((await readdir(libraryDir)).sort(), ['frame-2.png', 'frame.png']);
    } else if (failure) {
      const actual = await readFile(first);
      if (point) assert.equal(actual.toString('ascii', editOffset, editOffset + 4), 'EDIT');
      assert.equal(mutations, 0);
      assert.deepEqual(actual, expected);
      assert.match(failure.message, /rollback failed.*backups/i);
      const stage = (await readdir(libraryDir)).find(name => name.startsWith('.opentv-media-'));
      assert.ok(stage && failure.message.includes(stage));
      assert.deepEqual(await readFile(join(libraryDir, stage, '0.old')), original1);
      assert.deepEqual(await readFile(join(libraryDir, stage, '1.old')), original2);
    }
  `;
  await run('sh', [
    '-c', 'ulimit -n 64 && exec "$0" --experimental-strip-types --input-type=module -e "$1" "$2" "$3" "$4"',
    process.execPath, childScript, dir, mode, point,
  ], { timeout: 30_000, env: { ...rawProcessEnv(), HOME: isolatedHome, USERPROFILE: isolatedHome } });
}
