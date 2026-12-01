const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { safeModpackPath } = require('./profile-content.cjs');

test('Modrinth client files are limited to profile-managed paths', () => {
  assert.equal(safeModpackPath('mods/example.jar'), path.join('mods', 'example.jar'));
  assert.equal(safeModpackPath('config/example.json'), path.join('config', 'example.json'));
  assert.equal(safeModpackPath('options.txt'), 'options.txt');
});

test('Modrinth paths cannot escape or overwrite Minecraft runtime files', () => {
  for (const filename of [
    '../outside.txt',
    'mods/../../outside.jar',
    '..\\outside.txt',
    'C:\\Users\\Player\\outside.txt',
    '/absolute/path',
    'versions/1.21/1.21.json',
    'mods/bad:name.jar',
    'config/trailing-dot.',
    'mods/CON.jar',
  ]) {
    assert.throws(() => safeModpackPath(filename), /unsafe|unsupported/);
  }
});
