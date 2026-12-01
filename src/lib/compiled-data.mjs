import { randomUUID } from 'node:crypto';
import { access, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BASELINE_COMPILED_DIR = fileURLToPath(new URL('../../data/compiled', import.meta.url));
export const RUNTIME_COMPILED_DIR = fileURLToPath(new URL('../../var/compiled', import.meta.url));

export async function resolveGraphDir() {
  try {
    await access(join(RUNTIME_COMPILED_DIR, 'graph.json'));
    return RUNTIME_COMPILED_DIR;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return BASELINE_COMPILED_DIR;
  }
}

export async function atomicWriteCompiledFile(path, contents) {
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, contents);
    await rename(temporaryPath, path);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}
