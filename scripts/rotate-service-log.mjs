import { appendFileSync, createReadStream, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const [, , logPath] = process.argv;
const maxBytes = Number(process.env.SERVICE_LOG_MAX_BYTES ?? 10 * 1024 * 1024);
const archives = Number(process.env.SERVICE_LOG_ARCHIVES ?? 5);
if (![maxBytes, archives].every((value) => Number.isSafeInteger(value) && value > 0)) {
  throw new Error('SERVICE_LOG_MAX_BYTES and SERVICE_LOG_ARCHIVES must be positive integers');
}

function renameIfPresent(from, to) {
  try {
    renameSync(from, to);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

const logDir = dirname(logPath);
const archivePrefix = `${basename(logPath)}.`;
for (const name of readdirSync(logDir)) {
  if (!name.startsWith(archivePrefix)) continue;
  const suffix = name.slice(archivePrefix.length);
  if (/^[1-9]\d*$/.test(suffix) && Number(suffix) > archives) {
    unlinkSync(join(logDir, name));
  }
}

let size = statSync(logPath, { throwIfNoEntry: false })?.size ?? 0;
const input = createReadStream(null, { fd: 0 });
for await (const line of createInterface({ input, crlfDelay: Infinity })) {
  const entry = `${line}\n`;
  const bytes = Buffer.byteLength(entry);
  if (size > 0 && size + bytes > maxBytes) {
    for (let index = archives; index > 1; index--) {
      renameIfPresent(`${logPath}.${index - 1}`, `${logPath}.${index}`);
    }
    renameIfPresent(logPath, `${logPath}.1`);
    size = 0;
  }
  appendFileSync(logPath, entry, { mode: 0o640 });
  size += bytes;
}
