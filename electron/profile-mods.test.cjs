const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');

const {
  assertModFilename,
  downloadProfileAsset,
  downloadModpackArchive,
  downloadModFile,
  findCurseForgeFile,
  findCurseForgeVersions,
  findCurseForgeWorldArchive,
  findModrinthAssetFile,
  findModrinthFile,
  findModrinthModpackFile,
  findModrinthVersions,
  modFilename,
  profileAssetFilename,
  searchCurseForge,
  searchCurseForgeWorlds,
  searchModrinth,
} = require('./profile-mods.cjs');

const profile = { version: '1.21.1', loader: 'fabric' };

test('Modrinth search filters by selected profile version and loader', async () => {
  let requested;
  const result = await searchModrinth(profile, 'sodium', async (url) => {
    requested = new URL(url);
    return { ok: true, json: async () => ({ hits: [{ project_id: 'p1', title: 'Sodium' }] }) };
  });
  assert.equal(requested.searchParams.get('query'), 'sodium');
  assert.deepEqual(JSON.parse(requested.searchParams.get('facets')), [
    ['project_type:mod'], ['versions:1.21.1'], ['categories:fabric'],
  ]);
  assert.equal(result[0].id, 'p1');
});

test('Modrinth can browse popular content without a query and filters it by project type', async () => {
  let popularRequest;
  await searchModrinth(profile, '', async (url) => {
    popularRequest = new URL(url);
    return { ok: true, json: async () => ({ hits: [] }) };
  });
  assert.equal(popularRequest.searchParams.has('query'), false);
  assert.equal(popularRequest.searchParams.get('index'), 'downloads');
  assert.deepEqual(JSON.parse(popularRequest.searchParams.get('facets')), [
    ['project_type:mod'], ['versions:1.21.1'], ['categories:fabric'],
  ]);

  for (const projectType of ['modpack', 'resourcepack', 'shader']) {
    let request;
    await searchModrinth(profile, '', async (url) => {
      request = new URL(url);
      return { ok: true, json: async () => ({ hits: [] }) };
    }, projectType);
    assert.equal(request.searchParams.has('query'), false);
    assert.equal(request.searchParams.get('index'), 'downloads');
    assert.deepEqual(JSON.parse(request.searchParams.get('facets')), [
      [`project_type:${projectType}`], ['versions:1.21.1'],
    ]);
  }
});

test('Modrinth data-pack search filters projects and resolves datapack loader ZIPs', async () => {
  let searchRequest;
  const searchResults = await searchModrinth(profile, '', async (url) => {
    searchRequest = new URL(url);
    return { ok: true, json: async () => ({ hits: [
      { project_id: 'datapack-project', title: 'Data Pack', categories: ['datapack'] },
      { project_id: 'not-a-datapack', title: 'Mod', categories: ['fabric'] },
    ] }) };
  }, 'datapack');
  assert.equal(searchRequest.searchParams.get('index'), 'downloads');
  assert.deepEqual(JSON.parse(searchRequest.searchParams.get('facets')), [
    ['all_project_types:datapack'], ['versions:1.21.1'],
  ]);
  assert.deepEqual(searchResults.map((item) => item.id), ['datapack-project']);
  assert.equal(searchResults[0].projectType, 'datapack');

  const bytes = Buffer.from('data pack zip');
  const sha512 = crypto.createHash('sha512').update(bytes).digest('hex');
  const file = await findModrinthAssetFile('datapack-project', profile, 'datapack', async (input) => {
    const url = new URL(input);
    if (url.pathname === '/v2/project/datapack-project') {
      return { ok: true, json: async () => ({ project_type: 'mod', categories: ['datapack'] }) };
    }
    return { ok: true, json: async () => [{
      id: 'datapack-v1',
      game_versions: ['1.21.1'],
      loaders: ['datapack'],
      files: [{
        filename: 'example-data-pack.zip',
        url: 'https://cdn.modrinth.com/data/dp/versions/v1/example-data-pack.zip',
        size: bytes.length,
        hashes: { sha512 },
        primary: true,
      }],
    }] };
  });
  assert.equal(file.filename, 'example-data-pack.zip');
  await assert.rejects(() => findModrinthAssetFile('datapack-project', profile, 'datapack', async (input) => {
    const url = new URL(input);
    return url.pathname === '/v2/project/datapack-project'
      ? { ok: true, json: async () => ({ project_type: 'mod', categories: ['fabric'] }) }
      : { ok: true, json: async () => [] };
  }), /does not match/);
});

test('Modrinth profile assets require the right project type, compatible ZIP, trusted host and checksum', async () => {
  const bytes = Buffer.from('verified resource pack');
  const sha512 = crypto.createHash('sha512').update(bytes).digest('hex');
  const file = {
    id: 'resource-pack-v1',
    filename: 'resource-pack.zip',
    url: 'https://cdn.modrinth.com/data/pack/versions/v1/resource-pack.zip',
    size: bytes.length,
    hashes: { sha512 },
    source: 'modrinth',
  };
  const fetchImpl = async (input) => {
    const url = new URL(input);
    if (url.pathname === '/v2/project/pack') {
      return { ok: true, json: async () => ({ project_type: 'resourcepack' }) };
    }
    if (url.pathname === '/v2/project/pack/version') {
      return { ok: true, json: async () => [{
        id: 'resource-pack-v1',
        version_number: '1.0',
        game_versions: ['1.21.1'],
        files: [{ ...file, primary: true }],
      }] };
    }
    return { ok: true, url: String(url), body: Readable.from([bytes]) };
  };
  const resolved = await findModrinthAssetFile('pack', profile, 'resourcepack', fetchImpl);
  assert.equal(resolved.filename, 'resource-pack.zip');
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'dawn-profile-asset-test-'));
  try {
    const destination = path.join(temporaryDirectory, 'resource-pack.zip');
    await downloadProfileAsset(resolved, destination, fetchImpl);
    assert.deepEqual(await fs.readFile(destination), bytes);
    await assert.rejects(() => findModrinthAssetFile('pack', profile, 'shader', fetchImpl), /does not match/);
    await assert.rejects(() => downloadProfileAsset({
      ...resolved, url: 'https://example.com/resource-pack.zip',
    }, path.join(temporaryDirectory, 'untrusted.zip'), fetchImpl), /untrusted download URL/);
    await assert.rejects(() => downloadProfileAsset({
      ...resolved, hashes: { sha512: '0'.repeat(128) },
    }, path.join(temporaryDirectory, 'bad-checksum.zip'), fetchImpl), /verification/);
  } finally {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
  assert.equal(profileAssetFilename('../CON.zip'), 'pack-CON.zip');
});

test('Modrinth install resolves a compatible file and validates its download', async () => {
  const bytes = Buffer.from('mod bytes');
  const sha1 = crypto.createHash('sha1').update(bytes).digest('hex');
  const fetchImpl = async (input) => {
    const url = String(input);
    if (url.includes('/version?')) {
      const request = new URL(url);
      assert.equal(request.searchParams.get('game_versions'), '["1.21.1"]');
      assert.equal(request.searchParams.get('loaders'), '["fabric"]');
      return { ok: true, json: async () => [{ version_number: '1.0', game_versions: ['1.21.1'], loaders: ['fabric'], files: [{
        filename: 'sodium.jar', url: 'https://cdn.modrinth.com/data/p1/versions/v1/sodium.jar',
        size: bytes.length, hashes: { sha1 },
      }] }] };
    }
    return { ok: true, url, body: Readable.from([bytes]) };
  };
  const file = await findModrinthFile('p1', profile, fetchImpl);
  const result = await downloadModFile(file, fetchImpl);
  assert.equal(result.filename, 'sodium.jar');
  assert.deepEqual(result.data, bytes);
});

test('Modrinth versions are limited to the selected game and loader and support exact selection', async () => {
  const bytes = Buffer.from('mod bytes');
  const sha1 = crypto.createHash('sha1').update(bytes).digest('hex');
  const response = [
    { id: 'fabric-new', version_number: '2.0', game_versions: ['1.21.1'], loaders: ['fabric'], files: [{
      filename: 'mod-2.jar', url: 'https://cdn.modrinth.com/data/p1/v2/mod-2.jar',
      size: bytes.length, hashes: { sha1 }, primary: true,
    }] },
    { id: 'forge-version', version_number: '3.0', game_versions: ['1.21.1'], loaders: ['forge'], files: [{
      filename: 'mod-forge.jar', url: 'https://cdn.modrinth.com/data/p1/v3/mod-forge.jar',
      size: bytes.length, hashes: { sha1 }, primary: true,
    }] },
    { id: 'old-game', version_number: '1.0', game_versions: ['1.20.1'], loaders: ['fabric'], files: [{
      filename: 'mod-old.jar', url: 'https://cdn.modrinth.com/data/p1/v1/mod-old.jar',
      size: bytes.length, hashes: { sha1 }, primary: true,
    }] },
  ];
  const fetchImpl = async () => ({ ok: true, json: async () => response });
  const versions = await findModrinthVersions('p1', profile, fetchImpl);
  assert.deepEqual(versions, [{ id: 'fabric-new', version: '2.0', filename: 'mod-2.jar' }]);
  const selected = await findModrinthFile('p1', profile, fetchImpl, 'fabric-new');
  assert.equal(selected.versionId, 'fabric-new');
  assert.equal(selected.filename, 'mod-2.jar');
  await assert.rejects(() => findModrinthFile('p1', profile, fetchImpl, 'forge-version'), /No compatible Modrinth file/);
});

test('Modrinth modpack search and verified archive download support selected profiles', async () => {
  const bytes = Buffer.from('mrpack archive bytes');
  const sha512 = crypto.createHash('sha512').update(bytes).digest('hex');
  const fetchImpl = async (input) => {
    const url = new URL(input);
    if (url.hostname === 'api.modrinth.com') {
      if (url.pathname === '/v2/search') {
        return { ok: true, json: async () => ({ hits: [{ project_id: 'pack1', title: 'Pack One' }] }) };
      }
      return { ok: true, json: async () => [{ version_number: '2.0', game_versions: ['1.21.1'], files: [{
        filename: 'pack.mrpack',
        url: 'https://cdn.modrinth.com/data/pack1/versions/v2/pack.mrpack',
        size: bytes.length,
        hashes: { sha512 },
        primary: true,
      }] }] };
    }
    return { ok: true, url: String(url), body: Readable.from([bytes]) };
  };
  const search = await searchModrinth({ ...profile, loader: 'vanilla' }, 'pack', fetchImpl, 'modpack');
  assert.equal(search[0].projectType, 'modpack');
  const file = await findModrinthModpackFile('pack1', profile, fetchImpl);
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'dawn-modpack-download-test-'));
  try {
    const archivePath = path.join(temporaryDirectory, 'pack.mrpack');
    await downloadModpackArchive(file, archivePath, fetchImpl);
    assert.deepEqual(await fs.readFile(archivePath), bytes);
  } finally {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test('CurseForge requires a key and queries the selected loader/version', async () => {
  await assert.rejects(() => searchCurseForge(profile, 'sodium', ''), /API key/);
  let requested;
  const results = await searchCurseForge(profile, 'sodium', 'test-key', async (url, options) => {
    requested = new URL(url);
    assert.equal(options.headers['x-api-key'], 'test-key');
    return { ok: true, json: async () => ({ data: [{ id: 12, name: 'Sodium' }] }) };
  });
  assert.equal(requested.searchParams.get('gameVersion'), '1.21.1');
  assert.equal(requested.searchParams.get('modLoaderType'), '4');
  assert.equal(results[0].id, '12');
});

test('CurseForge world search uses the Maps class and resolves a version-matched archive', async () => {
  const seen = [];
  const fetchImpl = async (input, options) => {
    const url = new URL(input);
    seen.push(url);
    assert.equal(options.headers['x-api-key'], 'test-key');
    if (url.pathname === '/v1/mods/search') {
      return { ok: true, json: async () => ({ data: [{ id: 501, name: 'Adventure Map', summary: 'A world', downloadCount: 123 }] }) };
    }
    if (url.pathname === '/v1/mods/501') {
      return { ok: true, json: async () => ({ data: { classId: 17 } }) };
    }
    if (url.pathname === '/v1/mods/501/files') {
      return { ok: true, json: async () => ({ data: [{
        id: 502,
        gameVersions: ['1.21.1'],
        fileName: 'adventure-map.zip',
        fileLength: 25,
        downloadUrl: 'https://edge.forgecdn.net/files/502/map.zip',
        hashes: [{ algo: 1, value: 'a'.repeat(40) }],
      }] }) };
    }
    throw new Error(`Unexpected CurseForge URL: ${url}`);
  };
  const searchResults = await searchCurseForgeWorlds({ version: '1.21.1', loader: 'vanilla' }, 'adventure', 'test-key', fetchImpl);
  assert.equal(searchResults[0].projectType, 'world');
  assert.equal(seen[0].searchParams.get('classId'), '17');
  assert.equal(seen[0].searchParams.get('gameVersion'), '1.21.1');
  assert.equal(seen[0].searchParams.has('modLoaderType'), false);
  const archive = await findCurseForgeWorldArchive('501', '1.21.1', 'test-key', fetchImpl);
  assert.equal(archive.filename, 'adventure-map.zip');
  assert.equal(archive.source, 'curseforge');
  await assert.rejects(() => searchCurseForgeWorlds({ version: '1.21.1', loader: 'vanilla' }, '', 'test-key', fetchImpl), /between 2 and 80/);
});

test('CurseForge versions are filtered for the profile and can be resolved by exact file ID', async () => {
  const files = [
    { id: 100, displayName: '1.2 Fabric', fileName: 'mod-1.2.jar', gameVersions: ['1.21.1'], modLoaderType: 4 },
    { id: 101, displayName: '1.2 Forge', fileName: 'mod-forge.jar', gameVersions: ['1.21.1'], modLoaderType: 1 },
    { id: 102, displayName: 'Old Minecraft', fileName: 'mod-old.jar', gameVersions: ['1.20.1'], modLoaderType: 4 },
  ];
  const fetchImpl = async () => ({ ok: true, json: async () => ({ data: files }) });
  const versions = await findCurseForgeVersions('12', profile, 'test-key', fetchImpl);
  assert.deepEqual(versions, [{ id: '100', version: '1.2 Fabric', filename: 'mod-1.2.jar' }]);
  const selected = await findCurseForgeFile('12', profile, 'test-key', fetchImpl, '100');
  assert.equal(selected.versionId, '100');
  assert.equal(selected.filename, 'mod-1.2.jar');
  await assert.rejects(() => findCurseForgeFile('12', profile, 'test-key', fetchImpl, '101'), /No compatible CurseForge file/);
});

test('mod filenames are safe for isolated Windows profile folders', () => {
  assert.equal(modFilename('../CON.jar'), 'mod-CON.jar');
  assert.equal(assertModFilename('safe-mod.jar'), 'safe-mod.jar');
  for (const filename of ['../evil.jar', 'bad.jar.disabled.exe', 'CON.jar', 'bad?.jar']) {
    assert.throws(() => assertModFilename(filename), /Invalid mod file/);
  }
});

test('mod downloads reject redirects outside the service CDN and checksum mismatches', async () => {
  const bytes = Buffer.from('mod bytes');
  const sha1 = crypto.createHash('sha1').update(bytes).digest('hex');
  const file = {
    filename: 'test.jar', url: 'https://cdn.modrinth.com/data/p/v/test.jar',
    size: bytes.length, hashes: { sha1 }, source: 'modrinth',
  };
  await assert.rejects(() => downloadModFile(file, async (url) => ({
    ok: true, url: 'https://localhost/test.jar', body: Readable.from([bytes]),
  })), /untrusted address/);
  await assert.rejects(() => downloadModFile({ ...file, hashes: { sha1: '0'.repeat(40) } }, async (url) => ({
    ok: true, url: String(url), body: Readable.from([bytes]),
  })), /verification/);
});
