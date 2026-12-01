const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_WORLD_ENTRIES = 20000;
const MAX_WORLD_SIZE = 2 * 1024 * 1024 * 1024;
const MAX_WORLD_FILE_SIZE = 250 * 1024 * 1024;

function safeWorldArchivePath(filename) {
  if (typeof filename !== 'string') throw new Error('World archive contains an invalid file path.');
  const normalized = filename.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = normalized.split('/');
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) ||
    parts.some((part) => !part || part === '.' || part === '..' ||
      /[<>:"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new Error(`World archive contains an unsafe file path: ${filename}`);
  }
  return parts.join('/');
}

function safeWorldDirectoryName(name) {
  let value = typeof name === 'string'
    ? name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').trim().slice(0, 80)
    : '';
  if (!value || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)) value = `World-${value || 'Map'}`;
  return value;
}

async function extractWorldArchive(archivePath, savesDirectory, worldName) {
  const { open, readAllEntries, readEntry } = require('@xmcl/unzip');
  const archive = await open(archivePath, { lazyEntries: true, autoClose: false });
  let entries;
  try {
    entries = await readAllEntries(archive);
    if (entries.length > MAX_WORLD_ENTRIES) throw new Error('This world archive contains too many files.');
    let totalSize = 0;
    const files = entries.flatMap((entry) => {
      if (typeof entry.fileName !== 'string' || entry.fileName.endsWith('/')) return [];
      const relative = safeWorldArchivePath(entry.fileName);
      if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize < 0 ||
        entry.uncompressedSize > MAX_WORLD_FILE_SIZE) {
        throw new Error(`World archive contains an invalid or oversized file: ${entry.fileName}`);
      }
      totalSize += entry.uncompressedSize;
      if (totalSize > MAX_WORLD_SIZE) throw new Error('This world archive expands beyond the safe 2 GB limit.');
      return [{ entry, relative }];
    });
    const levelFiles = files.filter(({ relative }) => /(?:^|\/)level\.dat$/i.test(relative));
    if (levelFiles.length !== 1) throw new Error('This archive must contain exactly one Minecraft world with a level.dat file.');
    const wrapper = path.posix.dirname(levelFiles[0].relative);
    const prefix = wrapper === '.' ? '' : `${wrapper}/`;
    const savesRoot = await fs.realpath(savesDirectory);
    const staging = path.join(savesRoot, `.dawn-world-${crypto.randomUUID()}`);
    await fs.mkdir(staging, { recursive: false });
    try {
      for (const { entry, relative } of files) {
        if (prefix && !relative.startsWith(prefix)) continue;
        const destinationRelative = prefix ? relative.slice(prefix.length) : relative;
        if (!destinationRelative) continue;
        const safeRelative = safeWorldArchivePath(destinationRelative);
        const destination = path.join(staging, ...safeRelative.split('/'));
        const content = await readEntry(archive, entry);
        if (content.length !== entry.uncompressedSize) {
          throw new Error(`World archive file size is invalid: ${entry.fileName}`);
        }
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await fs.writeFile(destination, content, { flag: 'wx' });
      }
      const stagedLevel = await fs.stat(path.join(staging, 'level.dat')).catch(() => undefined);
      if (!stagedLevel?.isFile()) throw new Error('The downloaded archive is missing the Minecraft world data.');

      const baseName = safeWorldDirectoryName(worldName);
      let destinationName = baseName;
      let suffix = 2;
      let destination;
      while (true) {
        try {
          destination = path.join(savesRoot, destinationName);
          await fs.mkdir(destination);
          break;
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
          destinationName = `${baseName} (${suffix++})`;
        }
      }
      try {
        const stagedEntries = await fs.readdir(staging);
        for (const entry of stagedEntries) {
          await fs.rename(path.join(staging, entry), path.join(destination, entry));
        }
      } catch (error) {
        await fs.rm(destination, { recursive: true, force: true });
        throw error;
      }
      return destinationName;
    } finally {
      await fs.rm(staging, { recursive: true, force: true });
    }
  } finally {
    archive.close();
  }
}

module.exports = { extractWorldArchive, safeWorldArchivePath, safeWorldDirectoryName };
