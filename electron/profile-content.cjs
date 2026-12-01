const path = require('node:path');

const allowedRoots = new Set([
  'mods', 'config', 'resourcepacks', 'shaderpacks', 'defaultconfigs',
  'kubejs', 'scripts', 'options.txt', 'optionsof.txt', 'servers.dat',
]);

function safeModpackPath(relativePath) {
  if (typeof relativePath !== 'string') throw new Error('Modpack contains an invalid file path.');
  const normalized = relativePath.replace(/\\/g, '/');
  const parts = normalized.split('/');
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) ||
    parts.some((part) => !part || part === '.' || part === '..' || /[<>:"|?*\x00-\x1f]/.test(part) ||
      /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new Error(`Modpack contains an unsafe file path: ${relativePath}`);
  }
  if (!allowedRoots.has(parts[0].toLowerCase())) {
    throw new Error(`Modpack contains an unsupported file path: ${relativePath}`);
  }
  return parts.join(path.sep);
}

module.exports = { safeModpackPath };
