import { open, type FileHandle } from 'node:fs/promises';
import { activeLibraryWriter } from '../projects/library-scope.ts';

type Staged = { target: string } & ({ backup: string } | { next: string });

export type MediaHandles = Awaited<ReturnType<typeof openMediaHandles>>;

// None of these opens create or truncate files. Check each pinned inode and
// the live library again at publication.
export async function openMediaHandles(files: Staged[]) {
  const handles = new Map<string, FileHandle>();
  const writer = activeLibraryWriter();
  const preferenceFile = writer?.preferenceFile;
  let preference: FileHandle | undefined;

  function check() {
    writer?.assertCurrent(preference?.fd);
  }

  async function close() {
    let failure: unknown;
    for (const handle of handles.values()) {
      try { await handle.close(); } catch (error) { failure ??= error; }
    }
    handles.clear();
    const config = preference;
    preference = undefined;
    await config?.close();
    if (failure) throw failure;
  }

  try {
    check();
    for (const file of files) {
      if ('backup' in file) handles.set(file.target, await open(file.target, 'r+'));
      else handles.set(file.next, await open(file.next, 'r'));
    }
    if (preferenceFile) preference = await open(preferenceFile, 'r');
    for (const file of files) {
      if ('backup' in file) handles.set(file.backup, await open(file.backup, 'r'));
    }
    return { handles, check, close };
  } catch (error) {
    await close();
    throw error;
  }
}
