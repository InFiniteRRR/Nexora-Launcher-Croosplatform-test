const assert = require('node:assert/strict');
const test = require('node:test');

const { safeWorldArchivePath, safeWorldDirectoryName } = require('./world-archive.cjs');

test('world archive paths reject traversal, absolute paths and Windows device names', () => {
  assert.equal(safeWorldArchivePath('My World/region/r.0.0.mca'), 'My World/region/r.0.0.mca');
  for (const filename of ['../outside/level.dat', 'C:\\outside\\level.dat', '/root/level.dat', 'world/CON.txt', 'world/bad?.dat']) {
    assert.throws(() => safeWorldArchivePath(filename), /unsafe file path/);
  }
});

test('world directory names are safe for Windows saves folders', () => {
  assert.equal(safeWorldDirectoryName('My Adventure: Part 1'), 'My Adventure_ Part 1');
  assert.equal(safeWorldDirectoryName('CON'), 'World-CON');
  assert.equal(safeWorldDirectoryName('...'), 'World-Map');
});
