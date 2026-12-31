import { execFile, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { rawProcessEnv } from '../server/providers/store.ts';

const run = promisify(execFile);

const options = { skip: process.platform === 'win32' };
test('configured library restores originals when the second open exhausts ulimit -n 64', options,
  t => exhaustDescriptors(t, 'restore'));
test('single-descriptor rollback removes a multi-chunk tail and allows retry', options,
  t => exhaustDescriptors(t, 'restore-long'));
test('configured library retains backups if the preference changes during single-descriptor rollback', options,
  t => exhaustDescriptors(t, 'stale'));

test('single-descriptor rollback stops at a short write if the unwritten bytes change', options,
  t => exhaustDescriptors(t, 'edit'));
test('single-descriptor rollback preserves edits to bytes already verified after a short write', options,
  t => exhaustDescriptors(t, 'mid-read'));
test('single-descriptor rollback stops at a short write if the preference changes', options,
  t => exhaustDescriptors(t, 'switch'));

const mappedOptions = { skip: process.platform !== 'linux' || spawnSync('python3', ['--version']).status !== 0 };
test('single-descriptor rollback preserves a mapped edit before the first write', mappedOptions,
  t => exhaustDescriptors(t, 'mapped'));
test('single-descriptor rollback preserves a mapped edit before a short-write retry', mappedOptions,
  t => exhaustDescriptors(t, 'mapped-retry'));
test('single-descriptor rollback preserves a mapped edit in the scanned tail before truncation', mappedOptions,
  t => exhaustDescriptors(t, 'mapped-tail'));

async function exhaustDescriptors(t: TestContext, mode: 'restore' | 'restore-long' | 'stale' | 'edit' | 'mid-read' | 'switch' | 'mapped' | 'mapped-retry' | 'mapped-tail') {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media library-emfile-')));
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

    const [root, mode] = process.argv.slice(1);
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
    if (mode === 'stale' || mode === 'switch') await writeFile(configPath + '.next', JSON.stringify({ ...config, revision: 2 }));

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
    const tail = mode === 'mapped-tail';
    const original1 = Buffer.alloc(tail ? cut : 1024 * 1024, 1);
    const original2 = Buffer.from('library-original-2');
    const next1 = Buffer.alloc(mode === 'restore-long' ? 3 * 1024 * 1024 : 1024 * 1024, 2);
    const expected = Buffer.from(next1);
    const next2 = Buffer.from('library-replacement-2');
    await writeFile(first, original1);
    await writeFile(second, original2);

    const writer = new LibraryWriter(location, undefined, {
      OPENTV_TEST_MODE: '1', OPENTV_LIBRARY_LOCKS_DIR: locksDir,
    });
    const outputs = [next1, next2].map(buffer => ({ mimeType: 'image/png', buffer }));
    const held = [];
    let switched = false;
    let short = false;
    let edited = false;
    const mapped = mode.startsWith('mapped');
    let editor, lines;
    let scans = 0;
    async function startEditor() {
      // Dirty the page without changing its contents before publication records its timestamps.
      editor = spawn('python3', ['-u', '-c', [
        'import mmap, sys',
        'f = open(sys.argv[1], "r+b")',
        'm = mmap.mmap(f.fileno(), 0, mmap.MAP_SHARED)',
        'm[70000] = m[70000]',
        'print("ready")',
        'sys.stdin.readline()',
        'm[70000:70004] = b"EDIT"',
        'print("edited")',
        'sys.stdin.readline()', // Keep the pipes open under descriptor pressure.
      ].join('; '), first]);
      lines = createInterface({ input: editor.stdout })[Symbol.asyncIterator]();
      assert.equal((await lines.next()).value, 'ready');
    }
    const realOpen = fs.open;
    const hook = mock.method(fs, 'open', async (target, flags, ...args) => {
      if (target === second && flags === 'r+' && !held.length) {
        assert.deepEqual(await readFile(first), next1);
        if (mode === 'edit' || mode === 'mid-read') held.push(await realOpen(first, 'r+'));
        await assert.rejects(async () => {
          for (;;) held.push(await realOpen(first, 'r'));
        }, { code: 'EMFILE' });
      }
      const handle = await realOpen(target, flags, ...args);
      if (tail && !held.length && target === first && flags === 'r+') {
        // The page only exists once publication extends the file.
        const write = handle.write.bind(handle);
        handle.write = async (...args) => {
          const result = await write(...args);
          if (args[3] + result.bytesWritten === next1.length) await startEditor();
          return result;
        };
      }
      if (mode === 'stale' && held.length && target === first && !switched) {
        // Switch after the guarded open checks the preference, with no spare FD.
        await fs.rename(configPath + '.next', configPath);
        switched = true;
      }
      if (mode !== 'stale' && held.length && target === first && flags === 'r+') {
        if (mode === 'mid-read' || mapped) {
          const read = handle.read.bind(handle);
          handle.read = async (buffer, offset, length, position) => {
            // Skip the initial whole-file check and edit an already scanned page.
            if (!edited && position === 3 * cut && (mode === 'mapped' ? ++scans === 2 : short)) {
              if (mapped) {
                const before = await handle.stat({ bigint: true });
                editor.stdin.write('go\\n');
                assert.equal((await lines.next()).value, 'edited');
                const after = await handle.stat({ bigint: true });
                assert.equal(after.mtimeNs, before.mtimeNs);
                assert.equal(after.ctimeNs, before.ctimeNs);
                const probe = Buffer.alloc(4);
                await held[0].read(probe, 0, 4, 70000);
                assert.equal(probe.toString(), 'EDIT');
              } else {
                await held[0].write('EDIT', 70000);
                // Make the timestamp change deterministic even within one filesystem tick.
                await held[0].utimes(1, 1);
              }
              edited = true;
              expected.write('EDIT', 70000);
            }
            return read(buffer, offset, length, position);
          };
        }
        if (mode === 'mapped') return handle;
        const write = handle.write.bind(handle);
        handle.write = async (buffer, offset, length, position) => {
          if (short) return write(buffer, offset, length, position);
          const result = await write(buffer, offset, cut, position);
          assert.equal(result.bytesWritten, cut);
          original1.copy(expected, 0, 0, cut);
          if (mode === 'edit') {
            await held[0].write('EDIT', 70000);
            expected.write('EDIT', 70000);
          } else if (mode === 'switch') {
            await fs.rename(configPath + '.next', configPath);
          }
          short = true;
          return result;
        };
      }
      return handle;
    });

    syncBuiltinESMExports();
    let failure;
    try {
      if (mapped && !tail) await startEditor();
      await assert.rejects(writer.run(() => saveLocalMedia({ model: 'mock', outputs }, first)), error => {
        failure = error;
        return error.code === 'EMFILE';
      });
      assert.ok(held.length);
    } finally {
      editor?.kill();
      hook.mock.restore();
      syncBuiltinESMExports();
      for (const handle of held) await handle.close();
    }
    assert.deepEqual(await readFile(second), original2);
    if (mapped) assert.ok(edited);
    if (mode !== 'mapped') assert.ok(mode === 'stale' ? switched : short);
    if (!mode.startsWith('restore')) {
      const actual = await readFile(first);
      if (mapped || mode === 'edit' || mode === 'mid-read') assert.equal(actual.toString('ascii', 70000, 70004), 'EDIT');
      assert.equal(actual[cut], next1[cut]);
      assert.deepEqual(actual, expected);
      assert.match(failure.message, /rollback failed.*backups/i);
      const stage = (await readdir(libraryDir)).find(name => name.startsWith('.opentv-media-'));
      assert.ok(stage);
      assert.deepEqual(await readFile(join(libraryDir, stage, '0.old')), original1);
      assert.deepEqual(await readFile(join(libraryDir, stage, '1.old')), original2);
    } else {
      assert.deepEqual(await readFile(first), original1);
      assert.doesNotMatch(failure.message, /rollback failed/i);
      assert.deepEqual((await readdir(libraryDir)).sort(), ['frame-2.png', 'frame.png']);

      await writer.run(() => failure.retrySave());
      assert.deepEqual(await readFile(first), next1);
      assert.deepEqual(await readFile(second), next2);
      assert.deepEqual((await readdir(libraryDir)).sort(), ['frame-2.png', 'frame.png']);
    }
  `;
  await run('sh', [
    '-c', 'ulimit -n 64 && exec "$0" --experimental-strip-types --input-type=module -e "$1" "$2" "$3"',
    process.execPath, childScript, dir, mode,
  ], { timeout: 30_000, env: { ...rawProcessEnv(), HOME: isolatedHome, USERPROFILE: isolatedHome } });
}
