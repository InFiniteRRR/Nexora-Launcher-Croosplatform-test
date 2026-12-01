const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough, Readable } = require('node:stream');
const zlib = require('node:zlib');
const Module = require('node:module');
const test = require('node:test');

function makeSkinPng() {
  function chunk(type, data) {
    const typeBuffer = Buffer.from(type);
    const body = Buffer.concat([typeBuffer, data]);
    let crc = 0xffffffff;
    for (const byte of body) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    const header = Buffer.alloc(4);
    header.writeUInt32BE(data.length);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([header, body, checksum]);
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(64, 0);
  header.writeUInt32BE(64, 4);
  header[8] = 8;
  header[9] = 6;
  const pixels = Buffer.alloc(64 * (1 + 64 * 4));
  for (let y = 0; y < 64; y += 1) {
    const row = y * (1 + 64 * 4);
    pixels[row] = 0;
    for (let x = 0; x < 64; x += 1) {
      pixels.set([90, 140, 200, 255], row + 1 + x * 4);
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('profile creation, mod management, folder opening, and launch status use the chosen profile', async () => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dawn-launcher-ipc-'));
  const handlers = new Map();
  const openedPaths = [];
  const installedManifests = [];
  const skinUploads = [];
  const searchRequests = [];
  const archiveEntries = [
    { fileName: 'manifest.json', uncompressedSize: Buffer.byteLength(JSON.stringify({
      manifestType: 'minecraftModpack',
      name: 'Local Pack',
      version: '2.0',
      minecraft: { version: '1.20.1', modLoaders: [{ id: 'fabric-0.15.7', primary: true }] },
      files: [],
    })) },
    { fileName: 'icon.png', uncompressedSize: 68 },
    { fileName: 'overrides/config/pack-test.cfg', uncompressedSize: 9 },
  ];
  const modrinthIndex = JSON.stringify({
    formatVersion: 1,
    game: 'minecraft',
    name: 'Local Modrinth Pack',
    versionId: '2.1',
    summary: 'Local fixture',
    files: [],
    dependencies: { minecraft: '1.21.4', 'fabric-loader': '0.16.0' },
  });
  const modrinthOverrides = 'renderDistance:12';
  const modrinthEntries = [
    { fileName: 'modrinth.index.json', uncompressedSize: Buffer.byteLength(modrinthIndex) },
    { fileName: 'overrides/options.txt', uncompressedSize: Buffer.byteLength(modrinthOverrides) },
  ];
  const worldArchiveBytes = Buffer.from('mock world archive');
  const worldArchiveSha1 = crypto.createHash('sha1').update(worldArchiveBytes).digest('hex');
  const worldData = Buffer.from('mock level data');
  const worldRegion = Buffer.from('mock region data');
  const worldArchiveEntries = [
    { fileName: 'Adventure Map/level.dat', uncompressedSize: worldData.length },
    { fileName: 'Adventure Map/region/r.0.0.mca', uncompressedSize: worldRegion.length },
  ];
  const archiveContent = new Map([
    ['manifest.json', Buffer.from(JSON.stringify({
      manifestType: 'minecraftModpack',
      name: 'Local Pack',
      version: '2.0',
      minecraft: { version: '1.20.1', modLoaders: [{ id: 'fabric-0.15.7', primary: true }] },
      files: [],
    }))],
    ['icon.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/r1sAAAAASUVORK5CYII=', 'base64')],
    ['overrides/config/pack-test.cfg', Buffer.from('pack-data')],
    ['modrinth.index.json', Buffer.from(modrinthIndex)],
    ['overrides/options.txt', Buffer.from(modrinthOverrides)],
    ['Adventure Map/level.dat', worldData],
    ['Adventure Map/region/r.0.0.mca', worldRegion],
  ]);
  let selectedImportPath = '';
  let launchOptions;
  let child;
  let modBytes = Buffer.from('profile-local-mod');
  let modSha1 = crypto.createHash('sha1').update(modBytes).digest('hex');
  const assetBytes = Buffer.from('profile-local-resource-pack');
  const assetSha1 = crypto.createHash('sha1').update(assetBytes).digest('hex');
  const originalFetch = global.fetch;
  const originalLoad = Module._load;

  const electron = {
    app: {
      getPath: () => dataRoot,
      isPackaged: false,
      whenReady: () => Promise.resolve(),
      on() {},
      quit() {},
    },
    BrowserWindow: class {
      constructor() {
        this.webContents = { send() {} };
      }
      isDestroyed() { return false; }
      loadURL() {}
      loadFile() {}
      static getAllWindows() { return []; }
    },
    nativeImage: {
      createFromBuffer: (bytes) => ({
        isEmpty: () => false,
        getSize: () => ({ width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }),
        resize: () => ({ toJPEG: () => Buffer.from('preview-jpeg') }),
      }),
    },
    dialog: {
      showOpenDialog: async () => selectedImportPath
        ? ({ canceled: false, filePaths: [selectedImportPath] })
        : ({ canceled: true, filePaths: [] }),
      showMessageBox: async () => ({ response: 0 }),
    },
    ipcMain: { handle: (name, callback) => handlers.set(name, callback) },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (value) => Buffer.from(value),
      decryptString: (value) => value.toString('utf8'),
    },
    shell: {
      openPath: async (folder) => { openedPaths.push(folder); return ''; },
      openExternal: async () => {},
    },
  };
  const core = {
    MinecraftFolder: { from: (root) => ({ root, getLogConfig: (id) => path.join(root, 'assets', 'log_configs', id) }) },
    Version: {
      parse: async (_minecraft, id) => ({
        id,
        minecraftVersion: '1.21.1',
        javaVersion: { majorVersion: 21 },
        libraries: [],
        logging: {
          client: {
            file: { id: 'client-1.21.xml', url: 'https://launcher.mojang.com/log.xml', size: 2, sha1: 'ab'.repeat(20) },
          },
        },
      }),
    },
    launch: async (options) => {
      launchOptions = options;
      child = new EventEmitter();
      child.pid = 415;
      child.killed = false;
      child.exitCode = null;
      child.signalCode = null;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {
        child.killed = true;
        process.nextTick(() => {
          child.exitCode = 0;
          child.signalCode = 'SIGTERM';
          child.emit('close', 0, 'SIGTERM');
        });
        return true;
      };
      process.nextTick(() => child.emit('spawn'));
      return child;
    },
  };
  const installer = {
    createDefaultNodeInstallRuntime: () => ({}),
    executeInstallManifest: async (manifest) => { installedManifests.push(manifest); },
    getVersionList: async () => ({ versions: [{ id: '1.21.1', type: 'release' }] }),
    resolveAssetMetadataInstallManifest: () => ({ schemaVersion: 1, tasks: [] }),
    resolveAssetObjectInstallFiles: async () => [],
    resolveLibraryInstallFiles: () => [],
    resolveMinecraftJarInstallFile: () => undefined,
    resolveMinecraftVersionJsonInstallFile: () => ({ path: 'versions/1.21.1/1.21.1.json' }),
    createFabricInstallWorkflow: (options) => ({ version: `${options.minecraftVersion}-fabric-loader-${options.version}` }),
    executeInstallWorkflow: async (workflow) => workflow.version,
  };
  const gameRuntime = require('./game-runtime.cjs');
  const microsoftAuth = require('./microsoft-auth.cjs');

  global.fetch = async (input, options = {}) => {
    const url = new URL(input);
    if (url.hostname === 'api.modrinth.com' && url.pathname === '/v2/search') {
      searchRequests.push(url);
      if (url.searchParams.get('facets')?.includes('all_project_types:datapack')) {
        return { ok: true, json: async () => ({ hits: [{
          project_id: 'datapack-project',
          title: 'Test Data Pack',
          categories: ['datapack'],
        }] }) };
      }
      return { ok: true, json: async () => ({ hits: [{ project_id: 'test-project', title: 'Test Mod' }] }) };
    }
    if (url.hostname === 'api.modrinth.com' && url.pathname === '/v2/project/datapack-project') {
      return { ok: true, json: async () => ({ project_type: 'mod', categories: ['datapack'] }) };
    }
    if (url.hostname === 'api.modrinth.com' && url.pathname === '/v2/project/datapack-project/version') {
      return { ok: true, json: async () => [{
        id: 'datapack-v1',
        version_number: '1.0',
        game_versions: ['1.21.1'],
        loaders: ['datapack'],
        files: [{
          filename: 'test-data-pack.zip',
          url: 'https://cdn.modrinth.com/data/datapack-project/v1/test-data-pack.zip',
          size: assetBytes.length,
          hashes: { sha1: assetSha1 },
          primary: true,
        }],
      }] };
    }
    if (url.hostname === 'api.modrinth.com' && url.pathname === '/v2/project/resource-pack-project') {
      return { ok: true, json: async () => ({ project_type: 'resourcepack' }) };
    }
    if (url.hostname === 'api.modrinth.com' && url.pathname === '/v2/project/resource-pack-project/version') {
      return { ok: true, json: async () => [{
        id: 'resource-pack-v1',
        version_number: '1.0',
        game_versions: ['1.21.1'],
        files: [{
          filename: 'resource-pack.zip',
          url: 'https://cdn.modrinth.com/data/resource-pack-project/v1/resource-pack.zip',
          size: assetBytes.length,
          hashes: { sha1: assetSha1 },
          primary: true,
        }],
      }] };
    }
    if (url.hostname === 'api.modrinth.com' && url.pathname === '/v2/project/shader-pack-project') {
      return { ok: true, json: async () => ({ project_type: 'shader' }) };
    }
    if (url.hostname === 'api.modrinth.com' && url.pathname === '/v2/project/shader-pack-project/version') {
      return { ok: true, json: async () => [{
        id: 'shader-pack-v1',
        version_number: '1.0',
        game_versions: ['1.21.1'],
        files: [{
          filename: 'shader-pack.zip',
          url: 'https://cdn.modrinth.com/data/shader-pack-project/v1/shader-pack.zip',
          size: assetBytes.length,
          hashes: { sha1: assetSha1 },
          primary: true,
        }],
      }] };
    }
    if (url.hostname === 'api.curseforge.com' && url.pathname === '/v1/mods/search') {
      assert.equal(options.headers['x-api-key'], 'test-key');
      assert.equal(url.searchParams.get('classId'), '17');
      return { ok: true, json: async () => ({ data: [{
        id: 501,
        name: 'Adventure Map',
        summary: 'A test world',
        downloadCount: 123,
      }] }) };
    }
    if (url.hostname === 'api.curseforge.com' && url.pathname === '/v1/mods/501') {
      return { ok: true, json: async () => ({ data: { id: 501, name: 'Adventure Map', classId: 17 } }) };
    }
    if (url.hostname === 'api.curseforge.com' && url.pathname === '/v1/mods/501/files') {
      assert.equal(url.searchParams.get('gameVersion'), '1.21.1');
      return { ok: true, json: async () => ({ data: [{
        id: 502,
        gameVersions: ['1.21.1'],
        fileName: 'adventure-map.zip',
        fileLength: worldArchiveBytes.length,
        downloadUrl: 'https://edge.forgecdn.net/files/502/adventure-map.zip',
        hashes: [{ algo: 1, value: worldArchiveSha1 }],
      }] }) };
    }
    if (url.hostname === 'api.crafty.gg' && url.pathname === '/api/v2/servers') {
      return { ok: true, json: async () => ({
        success: true,
        meta: { total: 1, current_page: Number(url.searchParams.get('page') || 1), last_page: 1 },
        data: [{
          id: 'server-1',
          name: 'Test Server',
          ip: 'play.example.net',
          status: 'online',
          players_online: 12,
          players_max: 100,
          tags: [{ name: 'Survival' }],
        }],
      }) };
    }
    if (url.hostname === 'api.modrinth.com' && url.pathname.endsWith('/version')) {
      return { ok: true, json: async () => [
        {
          id: 'version-v2',
          version_number: '2.0',
          game_versions: ['1.21.1'],
          loaders: ['fabric'],
          files: [{
            filename: 'test-mod-v2.jar',
            url: 'https://cdn.modrinth.com/data/test/v2/test-mod-v2.jar',
            size: modBytes.length,
            hashes: { sha1: modSha1 },
            primary: true,
          }],
        },
        {
          id: 'version-v1',
          version_number: '1.0',
          game_versions: ['1.21.1'],
          loaders: ['fabric'],
          files: [{
            filename: 'test-mod.jar',
            url: 'https://cdn.modrinth.com/data/test/v1/test-mod.jar',
            size: modBytes.length,
            hashes: { sha1: modSha1 },
            primary: true,
          }],
        },
      ] };
    }
    if (url.hostname === 'cdn.modrinth.com') {
      return { ok: true, url: String(url), body: Readable.from([url.pathname.endsWith('.zip') ? assetBytes : modBytes]) };
    }
    if (url.hostname === 'edge.forgecdn.net') {
      return { ok: true, url: String(url), body: Readable.from([worldArchiveBytes]) };
    }
    throw new Error(`Unexpected test request: ${url.href}`);
  };
  Module._load = function(request, parent, isMain) {
    if (request === 'electron') return electron;
    if (request === '@xmcl/core') return core;
    if (request === '@xmcl/installer') return installer;
    if (request === '@xmcl/unzip') {
      return {
        open: async (source) => ({ source, close() {} }),
        readAllEntries: async (archive) => archive.source.endsWith('fixture.zip')
          ? archiveEntries
          : archive.source.endsWith('fixture.mrpack') ? modrinthEntries
            : archive.source.endsWith('world.zip') ? worldArchiveEntries : [],
        readEntry: async (_archive, entry) => archiveContent.get(entry.fileName),
      };
    }
    if (request === './microsoft-auth.cjs' && parent?.filename.endsWith(`${path.sep}main.cjs`)) {
      return {
        ...microsoftAuth,
        refreshMinecraftProfile: async (credentials, clientId) => ({
          accessToken: 'fresh-minecraft-token',
          profile: { id: 'microsoft-account', name: 'SignedPlayer' },
          credentials: { refreshToken: 'rotated-refresh-token', clientId: clientId || credentials.clientId },
        }),
        uploadSkin: async (accessToken, filename, variant) => {
          skinUploads.push({ accessToken, filename, variant });
          return { state: 'ACTIVE' };
        },
      };
    }
    if (request === './game-runtime.cjs' && parent?.filename.endsWith(`${path.sep}main.cjs`)) {
      return {
        ...gameRuntime,
        chooseJavaRuntime: async (_explicit, _candidates, major) => ({ path: 'test-java', major }),
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    require('./main.cjs');
    let savedState = await handlers.get('state:save')(null, {
      accounts: [{ id: 'offline-1', name: 'OfflineTester', type: 'offline' }],
      instances: [],
      selectedAccountId: 'offline-1',
      selectedInstanceId: '',
      settings: { theme: 'dark', memory: 4096, javaPath: '', curseForgeApiKey: 'test-key' },
    });
    assert.equal(savedState.settings.accentColor, '#55b9ff');
    savedState = await handlers.get('state:save')(null, {
      ...savedState,
      settings: { ...savedState.settings, accentColor: '#74c7ed' },
    });
    assert.equal(savedState.settings.accentColor, '#74c7ed');
    await assert.rejects(() => handlers.get('state:save')(null, {
      ...savedState,
      settings: { ...savedState.settings, accentColor: 'blue' },
    }), /Accent color must be a six-digit hexadecimal color/);
    await assert.rejects(() => handlers.get('state:save')(null, {
      ...savedState,
      settings: { ...savedState.settings, launcherTransparency: 90 },
    }), /transparency must be between 0 and 40/);

    const launcherSkinSource = path.join(dataRoot, 'launcher-skin-source.png');
    const launcherSkinBytes = makeSkinPng();
    await fs.writeFile(launcherSkinSource, launcherSkinBytes);
    selectedImportPath = launcherSkinSource;
    let launcherSkinState = await handlers.get('launcher:skin-add')();
    assert.equal(launcherSkinState.settings.launcherSkinFile, 'launcher-skin.png');
    assert.equal(launcherSkinState.settings.launcherSkinVariant, 'classic');
    assert.equal(launcherSkinState.settings.launcherSkinPreviewDataUrl, `data:image/png;base64,${launcherSkinBytes.toString('base64')}`);
    assert.deepEqual(await fs.readFile(path.join(dataRoot, 'launcher-skin.png')), launcherSkinBytes);
    assert.equal(skinUploads.length, 0);

    launcherSkinState = await handlers.get('launcher:skin-variant')(null, 'slim');
    assert.equal(launcherSkinState.settings.launcherSkinVariant, 'slim');
    assert.equal(skinUploads.length, 0);
    const persistedLauncherState = JSON.parse(await fs.readFile(path.join(dataRoot, 'launcher-state.json'), 'utf8'));
    assert.equal(persistedLauncherState.settings.launcherSkinFile, 'launcher-skin.png');
    assert.equal(persistedLauncherState.settings.launcherSkinVariant, 'slim');
    assert.equal(Object.hasOwn(persistedLauncherState.settings, 'launcherSkinPreviewDataUrl'), false);

    launcherSkinState = await handlers.get('launcher:skin-remove')();
    assert.equal(launcherSkinState.settings.launcherSkinFile, '');
    assert.equal(launcherSkinState.settings.launcherSkinPreviewDataUrl, '');
    assert.equal(await fs.access(path.join(dataRoot, 'launcher-skin.png')).then(() => true, () => false), false);
    await assert.rejects(() => handlers.get('launcher:skin-variant')(null, 'classic'), /Add a launcher skin/);
    const backgroundBytes = makeSkinPng();
    const backgroundSource = path.join(dataRoot, 'custom-background.png');
    await fs.writeFile(backgroundSource, backgroundBytes);
    selectedImportPath = backgroundSource;
    const backgroundSelection = await handlers.get('launcher:background-select')();
    assert.equal(backgroundSelection.canceled, false);
    assert.equal(backgroundSelection.width, 64);
    assert.match(backgroundSelection.previewDataUrl, /^data:image\/jpeg;base64,/);
    let backgroundState = await handlers.get('launcher:background-apply')(null, backgroundSelection.selectionId);
    assert.equal(backgroundState.settings.launcherBackgroundFile, 'launcher-background.png');
    assert.equal(backgroundState.settings.launcherBackgroundPreviewDataUrl, `data:image/png;base64,${backgroundBytes.toString('base64')}`);
    assert.deepEqual(await fs.readFile(path.join(dataRoot, 'launcher-background.png')), backgroundBytes);
    const storedAppearance = JSON.parse(await fs.readFile(path.join(dataRoot, 'launcher-state.json'), 'utf8'));
    assert.equal(storedAppearance.settings.launcherBackgroundFile, 'launcher-background.png');
    assert.equal(Object.hasOwn(storedAppearance.settings, 'launcherBackgroundPreviewDataUrl'), false);
    backgroundState = await handlers.get('launcher:background-reset')();
    assert.equal(backgroundState.settings.launcherBackgroundFile, '');
    assert.equal(await fs.access(path.join(dataRoot, 'launcher-background.png')).then(() => true, () => false), false);
    await assert.rejects(
      () => handlers.get('launcher:background-apply')(null, backgroundSelection.selectionId),
      /Choose a background image/,
    );
    selectedImportPath = '';

    await assert.rejects(() => handlers.get('instance:create')(null, {
      name: 'Missing version',
      version: '',
      loader: 'vanilla',
      accountId: 'offline-1',
    }), /Select a valid Minecraft release/);
    const profile = await handlers.get('instance:create')(null, {
      name: 'Fabric Test',
      version: '1.21.1',
      loader: 'fabric',
      loaderVersion: '0.16.0',
      accountId: 'offline-1',
      memory: 4096,
      javaPath: '',
      skinVariant: 'classic',
    });
    const otherProfile = await handlers.get('instance:create')(null, {
      name: 'Vanilla Test',
      version: '1.21.1',
      loader: 'vanilla',
      accountId: 'offline-1',
      memory: 4096,
      javaPath: '',
      skinVariant: 'classic',
    });

    const serverResults = await handlers.get('server:search')(null, 'example', 1);
    assert.equal(serverResults.servers[0].address, 'play.example.net');
    assert.equal(serverResults.total, 1);
    const popularDataPacks = await handlers.get('profile:mod-search')(null, profile.id, 'modrinth', '', 'datapack');
    assert.equal(popularDataPacks[0].projectType, 'datapack');
    const worldResults = await handlers.get('profile:mod-search')(null, profile.id, 'curseforge', 'adventure', 'world');
    assert.equal(worldResults[0].projectType, 'world');

    const results = await handlers.get('profile:mod-search')(null, profile.id, 'modrinth', 'test mod');
    assert.equal(results[0].id, 'test-project');
    const popularMods = await handlers.get('profile:mod-search')(null, profile.id, 'modrinth', '');
    assert.equal(popularMods[0].projectType, 'mod');
    assert.equal(searchRequests.at(-1).searchParams.has('query'), false);
    assert.equal(searchRequests.at(-1).searchParams.get('index'), 'downloads');
    const popularResourcePacks = await handlers.get('profile:asset-search')(null, profile.id, 'resourcepacks', '');
    const popularShaders = await handlers.get('profile:asset-search')(null, profile.id, 'shaderpacks', '');
    const popularModpacks = await handlers.get('profile:modpack-search')(null, profile.id, '');
    assert.equal(popularResourcePacks[0].projectType, 'resourcepack');
    assert.equal(popularShaders[0].projectType, 'shader');
    assert.equal(popularModpacks[0].projectType, 'modpack');
    for (const [request, projectType] of [
      [searchRequests.at(-3), 'resourcepack'],
      [searchRequests.at(-2), 'shader'],
      [searchRequests.at(-1), 'modpack'],
    ]) {
      assert.equal(request.searchParams.has('query'), false);
      assert.equal(request.searchParams.get('index'), 'downloads');
      assert.deepEqual(JSON.parse(request.searchParams.get('facets')), [
        [`project_type:${projectType}`], ['versions:1.21.1'],
      ]);
    }
    await assert.rejects(
      () => handlers.get('profile:mod-search')(null, profile.id, 'curseforge', ''),
      /at least 2 characters/,
    );
    let state = await handlers.get('profile:mod-install')(null, profile.id, 'modrinth', 'test-project');
    assert.deepEqual(state.instances.find((item) => item.id === profile.id).modFiles, ['test-mod-v2.jar']);
    assert.deepEqual(state.instances.find((item) => item.id === otherProfile.id).modFiles, []);
    assert.equal(state.instances.find((item) => item.id === profile.id).modItems[0].remoteVersionId, 'version-v2');

    const assetResults = await handlers.get('profile:asset-search')(null, profile.id, 'resourcepacks', 'faithful');
    assert.equal(assetResults[0].projectType, 'resourcepack');
    state = await handlers.get('profile:asset-install')(null, profile.id, 'resourcepacks', 'resource-pack-project');
    assert.deepEqual(state.instances.find((item) => item.id === profile.id).resourcePackFiles, ['resource-pack.zip']);
    assert.deepEqual(state.instances.find((item) => item.id === otherProfile.id).resourcePackFiles, []);
    assert.equal(await fs.readFile(path.join(dataRoot, 'instances', profile.id, 'resourcepacks', 'resource-pack.zip'), 'utf8'), assetBytes.toString());
    const shaderResults = await handlers.get('profile:asset-search')(null, profile.id, 'shaderpacks', 'complementary');
    assert.equal(shaderResults[0].projectType, 'shader');
    state = await handlers.get('profile:asset-install')(null, profile.id, 'shaderpacks', 'shader-pack-project');
    assert.deepEqual(state.instances.find((item) => item.id === profile.id).shaderPackFiles, ['shader-pack.zip']);
    assert.deepEqual(state.instances.find((item) => item.id === otherProfile.id).shaderPackFiles, []);

    state = await handlers.get('profile:mod-toggle')(null, profile.id, 'test-mod-v2.jar');
    assert.deepEqual(state.instances.find((item) => item.id === profile.id).modFiles, ['test-mod-v2.jar.disabled']);
    state = await handlers.get('profile:mod-toggle')(null, profile.id, 'test-mod-v2.jar.disabled');
    assert.deepEqual(state.instances.find((item) => item.id === profile.id).modFiles, ['test-mod-v2.jar']);

    await handlers.get('profile:open-folder')(null, profile.id, 'mods');
    assert.equal(openedPaths[0], path.join(dataRoot, 'instances', profile.id, 'mods'));
    assert.equal(await fs.readFile(openedPaths[0] + path.sep + 'test-mod-v2.jar', 'utf8'), 'profile-local-mod');

    const modVersions = await handlers.get('profile:mod-versions')(null, profile.id, 'test-mod-v2.jar');
    assert.deepEqual(modVersions.map((item) => item.id), ['version-v2', 'version-v1']);
    state = await handlers.get('profile:mod-version-install')(null, profile.id, 'test-mod-v2.jar', 'version-v1');
    assert.deepEqual(state.instances.find((item) => item.id === profile.id).modFiles, ['test-mod.jar']);
    assert.equal(await fs.readFile(path.join(openedPaths[0], 'test-mod.jar'), 'utf8'), 'profile-local-mod');
    assert.equal(await fs.access(path.join(openedPaths[0], 'test-mod-v2.jar')).then(() => true, () => false), false);

    const replacementModPath = path.join(dataRoot, 'replacement.jar');
    await fs.writeFile(replacementModPath, 'replacement-mod');
    selectedImportPath = replacementModPath;
    state = await handlers.get('profile:mod-replace')(null, profile.id, 'test-mod.jar');
    assert.equal(await fs.readFile(path.join(openedPaths[0], 'test-mod.jar'), 'utf8'), 'replacement-mod');
    assert.equal(state.instances.find((item) => item.id === profile.id).managedMods?.['test-mod.jar'], undefined);

    const resourcePackDirectory = path.join(dataRoot, 'instances', profile.id, 'resourcepacks');
    await fs.mkdir(resourcePackDirectory, { recursive: true });
    await fs.writeFile(path.join(resourcePackDirectory, 'resource-pack.zip'), 'archive');
    state = await handlers.get('profile:asset-toggle')(null, profile.id, 'resourcepacks', 'resource-pack.zip');
    assert.deepEqual(state.instances.find((item) => item.id === profile.id).resourcePackFiles, ['resource-pack.zip.disabled']);
    state = await handlers.get('profile:asset-toggle')(null, profile.id, 'resourcepacks', 'resource-pack.zip.disabled');
    assert.deepEqual(state.instances.find((item) => item.id === profile.id).resourcePackFiles, ['resource-pack.zip']);

    await assert.rejects(
      () => handlers.get('game:launch')(null, profile.id, 'offline-1', { host: 'bad host', port: 25565 }),
      /valid Minecraft server address/,
    );
    await handlers.get('game:launch')(null, profile.id, 'offline-1', { host: 'mc.example.net', port: 25570 });
    assert.equal(launchOptions.gamePath, path.join(dataRoot, 'instances', profile.id));
    assert.equal(launchOptions.resourcePath, launchOptions.gamePath);
    assert.equal(launchOptions.version, '1.21.1-fabric-loader-0.16.0');
    assert.equal(launchOptions.gameProfile.name, 'OfflineTester');
    assert.deepEqual(launchOptions.server, { ip: 'mc.example.net', port: 25570 });
    assert.equal((await handlers.get('game:status:get')()).status, 'running');
    assert.equal(typeof (await handlers.get('game:status:get')()).startedAt, 'number');
    await assert.rejects(
      () => handlers.get('profile:mod-replace')(null, profile.id, 'test-mod.jar'),
      /Stop Minecraft before replacing an installed mod/,
    );
    assert.ok(installedManifests.some((manifest) =>
      manifest.tasks.some((task) => task.id === 'minecraft-logging-config' &&
        task.files[0].path.endsWith(path.join('log_configs', 'client-1.21.xml')))));

    await handlers.get('game:stop')();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await handlers.get('game:status:get')()).status, 'idle');

    state = await handlers.get('profile:world-install-project')(null, profile.id, '501');
    const installedWorldPath = path.join(dataRoot, 'instances', profile.id, 'saves', 'Adventure Map');
    assert.equal(state.instances.find((item) => item.id === profile.id).version, '1.21.1');
    assert.equal(await fs.readFile(path.join(installedWorldPath, 'level.dat'), 'utf8'), worldData.toString());
    assert.equal(await fs.readFile(path.join(installedWorldPath, 'region', 'r.0.0.mca'), 'utf8'), worldRegion.toString());
    assert.deepEqual(await handlers.get('profile:worlds:get')(null, profile.id), [
      { name: 'Adventure Map', folder: 'Adventure Map' },
    ]);
    await handlers.get('profile:datapack-install-project')(null, profile.id, 'Adventure Map', 'datapack-project');
    assert.equal(
      await fs.readFile(path.join(installedWorldPath, 'datapacks', 'test-data-pack.zip'), 'utf8'),
      assetBytes.toString(),
    );

    selectedImportPath = path.join(dataRoot, 'fixture.zip');
    await fs.writeFile(selectedImportPath, 'mock archive');
    state = await handlers.get('profile:modpack-install')(null, profile.id);
    const installedPackProfile = state.instances.find((item) => item.id === profile.id);
    assert.equal(installedPackProfile.version, '1.20.1');
    assert.equal(installedPackProfile.loader, 'fabric');
    assert.equal(installedPackProfile.loaderVersion, '0.15.7');
    assert.equal(installedPackProfile.modpackName, 'Local Pack');
    assert.equal(installedPackProfile.modpackDescription, 'CurseForge 2.0');
    assert.ok(installedPackProfile.modpackIconDataUrl.startsWith('data:image/png;base64,'));
    assert.equal(await fs.readFile(path.join(dataRoot, 'instances', profile.id, 'config', 'pack-test.cfg'), 'utf8'), 'pack-data');
    assert.equal(await fs.access(path.join(dataRoot, 'instances', otherProfile.id, 'config', 'pack-test.cfg')).then(() => true, () => false), false);

    selectedImportPath = path.join(dataRoot, 'fixture.mrpack');
    await fs.writeFile(selectedImportPath, 'mock archive');
    state = await handlers.get('profile:modpack-install')(null, profile.id);
    const installedModrinthPack = state.instances.find((item) => item.id === profile.id);
    assert.equal(installedModrinthPack.version, '1.21.4');
    assert.equal(installedModrinthPack.loader, 'fabric');
    assert.equal(installedModrinthPack.modpackName, 'Local Modrinth Pack');
    assert.equal(installedModrinthPack.modpackDescription, 'Local fixture');
    assert.equal(await fs.readFile(path.join(dataRoot, 'instances', profile.id, 'options.txt'), 'utf8'), modrinthOverrides);
    assert.equal(await fs.access(path.join(dataRoot, 'instances', otherProfile.id, 'options.txt')).then(() => true, () => false), false);

    await assert.rejects(() => handlers.get('profile:skin-apply')(null, otherProfile.id), /Connect a Microsoft account/);
    const skinBytes = Buffer.alloc(24);
    skinBytes.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
    skinBytes.write('IHDR', 12, 'ascii');
    skinBytes.writeUInt32BE(64, 16);
    skinBytes.writeUInt32BE(64, 20);
    const skinDirectory = path.join(dataRoot, 'instances', profile.id, 'skins');
    await fs.mkdir(skinDirectory, { recursive: true });
    await fs.writeFile(path.join(skinDirectory, 'test-skin.png'), skinBytes);
    const stateBeforeSkin = await handlers.get('state:get')();
    stateBeforeSkin.accounts.push({ id: 'microsoft-account', name: 'SignedPlayer', type: 'microsoft' });
    stateBeforeSkin.instances.find((item) => item.id === profile.id).accountId = 'microsoft-account';
    stateBeforeSkin.instances.find((item) => item.id === profile.id).hasSkin = true;
    stateBeforeSkin.instances.find((item) => item.id === profile.id).activeSkinFile = 'test-skin.png';
    stateBeforeSkin.instances.find((item) => item.id === profile.id).skinVariant = 'slim';
    await handlers.get('state:save')(null, stateBeforeSkin);
    await fs.writeFile(path.join(dataRoot, 'account-credentials.bin'), JSON.stringify({
      'microsoft-account': { refreshToken: 'old-refresh-token', clientId: 'test-client-id' },
    }));
    state = await handlers.get('profile:skin-apply')(null, profile.id);
    assert.equal(skinUploads.length, 1);
    assert.equal(skinUploads[0].accessToken, 'fresh-minecraft-token');
    assert.equal(skinUploads[0].filename, path.join(skinDirectory, 'test-skin.png'));
    assert.equal(skinUploads[0].variant, 'slim');
    const rotatedCredentials = JSON.parse((await fs.readFile(path.join(dataRoot, 'account-credentials.bin'))).toString('utf8'));
    assert.equal(rotatedCredentials['microsoft-account'].refreshToken, 'rotated-refresh-token');
    const signedOutState = await handlers.get('account:signout')(null, 'microsoft-account');
    assert.equal(signedOutState.accounts.find((account) => account.id === 'microsoft-account').signedOut, true);
    assert.equal(signedOutState.selectedAccountId, '');
    const signedOutCredentials = JSON.parse((await fs.readFile(path.join(dataRoot, 'account-credentials.bin'))).toString('utf8'));
    assert.equal(signedOutCredentials['microsoft-account'], undefined);
    await assert.rejects(
      () => handlers.get('game:launch')(null, profile.id, 'microsoft-account'),
      /Sign in to this Microsoft account again before launching Minecraft/,
    );
  } finally {
    global.fetch = originalFetch;
    Module._load = originalLoad;
    await fs.rm(dataRoot, { recursive: true, force: true });
  }
});
