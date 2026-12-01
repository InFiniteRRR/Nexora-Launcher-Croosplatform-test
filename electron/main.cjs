const { app, BrowserWindow, dialog, ipcMain, nativeImage, safeStorage, shell } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { safeModpackPath } = require('./profile-content.cjs');
const {
  assertModFilename,
  downloadProfileAsset,
  downloadModpackArchive,
  downloadModFile,
  findCurseForgeFile,
  findCurseForgeWorldArchive,
  findCurseForgeVersions,
  findModrinthAssetFile,
  findModrinthFile,
  findModrinthVersions,
  findModrinthModpackFile,
  modFilename,
  profileAssetFilename,
  searchCurseForge,
  searchCurseForgeWorlds,
  searchModrinth,
} = require('./profile-mods.cjs');
const { parseServerAddress, searchMinecraftServers } = require('./server-browser.cjs');
const { extractWorldArchive } = require('./world-archive.cjs');
const { inspectBackgroundImage } = require('./launcher-background.cjs');
const { chooseJavaRuntime, parseJavaMajor, requiredJavaMajor } = require('./game-runtime.cjs');
const {
  refreshMinecraftProfile,
  signIn,
  uploadSkin,
} = require('./microsoft-auth.cjs');

const execFileAsync = promisify(execFile);
const INSTANCE_FOLDERS = ['mods', 'resourcepacks', 'shaderpacks', 'config', 'saves', 'screenshots', 'skins'];
const DEFAULT_STATE = {
  accounts: [],
  instances: [],
  selectedAccountId: '',
  selectedInstanceId: '',
  settings: {
    theme: 'dark',
    accentColor: '#55b9ff',
    language: 'en',
    javaPath: '',
    memory: 4096,
    microsoftClientId: process.env.DAWN_MICROSOFT_CLIENT_ID || '',
    curseForgeApiKey: '',
    launcherSkinFile: '',
    launcherSkinVariant: 'classic',
    launcherBackgroundFile: '',
    launcherTransparency: 14,
    launcherBackgroundBrightness: 100,
    launcherBackgroundDim: 42,
  },
};

let mainWindow;
let gameProcess;
let launchInProgress = false;
let gameStopping = false;
let gameStatus = { status: 'idle' };
let stateWriteQueue = Promise.resolve();
let pendingBackgroundSelection;

function statePath() {
  return path.join(app.getPath('userData'), 'launcher-state.json');
}

function credentialPath() {
  return path.join(app.getPath('userData'), 'account-credentials.bin');
}

function launcherSkinPath() {
  return path.join(app.getPath('userData'), 'launcher-skin.png');
}

function launcherBackgroundPath(filename) {
  if (!['launcher-background.png', 'launcher-background.jpg', 'launcher-background.jpeg', 'launcher-background.webp'].includes(filename)) {
    throw new Error('Invalid launcher background image.');
  }
  return path.join(app.getPath('userData'), filename);
}

function instanceRoot(id) {
  if (!/^[a-z0-9-]{1,60}$/.test(id)) throw new Error('Invalid instance ID.');
  return path.join(app.getPath('userData'), 'instances', id);
}

async function ensureInstanceDirectories(id) {
  const root = instanceRoot(id);
  await fs.mkdir(root, { recursive: true });
  await Promise.all(INSTANCE_FOLDERS.map((folder) =>
    fs.mkdir(path.join(root, folder), { recursive: true })));
  return root;
}

function profileImagePath(id, kind) {
  if (!['avatar', 'skin'].includes(kind)) throw new Error('Invalid profile image type.');
  return path.join(instanceRoot(id), kind === 'skin' ? 'skin.png' : 'avatar');
}

function profileSkinPath(id, filename) {
  if (typeof filename !== 'string' || path.basename(filename) !== filename ||
    !/^(?:skin|[A-Za-z0-9 _().-]{1,80})\.png$/i.test(filename)) {
    throw new Error('Invalid skin file.');
  }
  return filename.toLowerCase() === 'skin.png'
    ? path.join(instanceRoot(id), filename)
    : path.join(instanceRoot(id), 'skins', filename);
}

async function listProfileFiles(id, folder, extensionPattern) {
  try {
    const entries = await fs.readdir(path.join(instanceRoot(id), folder), { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && extensionPattern.test(entry.name))
      .map((entry) => entry.name)
      .sort((left, right) => left.localeCompare(right));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function reserveFilename(directory, baseName, extension) {
  let filename = `${baseName}${extension}`;
  let suffix = 2;
  while (await fileExists(path.join(directory, filename))) {
    filename = `${baseName} (${suffix++})${extension}`;
  }
  return filename;
}

async function reserveProfileModFilename(directory, requestedFilename) {
  const requested = modFilename(requestedFilename);
  const stem = path.basename(requested, '.jar');
  let filename = requested;
  let suffix = 2;
  while (await fileExists(path.join(directory, filename)) ||
    await fileExists(path.join(directory, `${filename}.disabled`))) {
    filename = `${stem} (${suffix++}).jar`;
  }
  return filename;
}

async function downloadModpackFile(file, destination) {
  if (!Array.isArray(file.downloads) || file.downloads.length === 0 ||
    !file.hashes || typeof file.hashes.sha1 !== 'string' || !/^[a-f0-9]{40}$/i.test(file.hashes.sha1) ||
    !Number.isSafeInteger(file.fileSize) || file.fileSize < 0 || file.fileSize > 200 * 1024 * 1024) {
    throw new Error(`Modpack file metadata is invalid: ${file.path}`);
  }
  let lastError;
  for (const rawUrl of file.downloads) {
    let url;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new Error(`Modpack contains an invalid download URL for ${file.path}.`);
    }
    if (url.protocol !== 'https:' || url.username || url.password) {
      throw new Error(`Modpack download links must use HTTPS: ${file.path}`);
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(120000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      if (new URL(response.url).protocol !== 'https:') throw new Error('Download redirected away from HTTPS.');
      const chunks = [];
      let downloadedBytes = 0;
      for await (const chunk of response.body) {
        downloadedBytes += chunk.length;
        if (downloadedBytes > file.fileSize || downloadedBytes > 200 * 1024 * 1024) {
          throw new Error(`Downloaded file exceeds the manifest size for ${file.path}.`);
        }
        chunks.push(Buffer.from(chunk));
      }
      if (downloadedBytes !== file.fileSize) {
        throw new Error(`Downloaded size does not match the manifest for ${file.path}.`);
      }
      const data = Buffer.concat(chunks, downloadedBytes);
      const digest = crypto.createHash('sha1').update(data).digest('hex');
      if (digest.toLowerCase() !== file.hashes.sha1.toLowerCase()) {
        throw new Error(`SHA-1 verification failed for ${file.path}.`);
      }
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.writeFile(destination, data, { flag: 'wx' });
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`Could not download modpack file ${file.path}: ${lastError?.message || 'No download URL succeeded.'}`);
}

function assertMinecraftSkin(png) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!png.subarray(0, 8).equals(signature) || png.toString('ascii', 12, 16) !== 'IHDR') {
    throw new Error('Minecraft skins must be a valid PNG image.');
  }
  if (png.length < 24 || png.readUInt32BE(16) !== 64 || ![32, 64].includes(png.readUInt32BE(20))) {
    throw new Error('Skin image dimensions must be 64×64 or 64×32 pixels.');
  }
}

function assertSafeStorage() {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('Secure credential storage is unavailable on this device. Microsoft sign-in cannot be saved safely.');
  }
}

async function readCredentials() {
  assertSafeStorage();
  try {
    const encrypted = await fs.readFile(credentialPath());
    const parsed = JSON.parse(safeStorage.decryptString(encrypted));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Credential store has an invalid format.');
    }
    return parsed;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error(`Could not read encrypted account credentials: ${error.message}`);
  }
}

async function writeCredentials(credentials) {
  assertSafeStorage();
  const filename = credentialPath();
  await fs.mkdir(path.dirname(filename), { recursive: true });
  const temporary = `${filename}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(temporary, safeStorage.encryptString(JSON.stringify(credentials)));
  await fs.rename(temporary, filename);
}

function imageDataUrl(data, filename) {
  const extension = path.extname(filename).toLowerCase();
  const mime = extension === '.jpg' || extension === '.jpeg' ? 'image/jpeg' :
    extension === '.webp' ? 'image/webp' : 'image/png';
  return `data:${mime};base64,${data.toString('base64')}`;
}

function uiText(language, english, arabic) {
  return language === 'ar' ? arabic : english;
}

function archiveText(entries, candidates) {
  const lowered = new Set(candidates.map((candidate) => candidate.toLowerCase()));
  return entries.find((entry) => lowered.has(entry.fileName.toLowerCase()) ||
    candidates.some((candidate) => entry.fileName.toLowerCase().endsWith(`/${candidate.toLowerCase()}`)));
}

function plainPackText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(plainPackText).join('');
  if (value && typeof value === 'object') {
    return `${typeof value.text === 'string' ? value.text : ''}${plainPackText(value.extra || '')}`;
  }
  return '';
}

async function profileContentItem(profileId, folder, filename, kind) {
  const archiveName = filename.replace(/\.disabled$/i, '');
  const item = {
    filename,
    name: path.basename(archiveName, path.extname(archiveName)),
    description: '',
    version: '',
    enabled: !/\.disabled$/i.test(filename),
    iconDataUrl: '',
  };
  let archive;
  try {
    const { open, readAllEntries, readEntry } = require('@xmcl/unzip');
    archive = await open(path.join(instanceRoot(profileId), folder, filename), {
      lazyEntries: true,
      autoClose: false,
    });
    const entries = await readAllEntries(archive);
    if (entries.length > 20000) throw new Error('Archive has too many entries to inspect safely.');

    let iconEntry;
    if (kind === 'mod') {
      const metadataEntry = archiveText(entries, ['fabric.mod.json', 'mcmod.info', 'META-INF/mods.toml', 'META-INF/neoforge.mods.toml']);
      if (metadataEntry && metadataEntry.uncompressedSize <= 1024 * 1024) {
        const metadata = (await readEntry(archive, metadataEntry)).toString('utf8');
        if (metadataEntry.fileName.toLowerCase().endsWith('fabric.mod.json')) {
          const mod = JSON.parse(metadata);
          item.name = typeof mod.name === 'string' ? mod.name.slice(0, 100) : item.name;
          item.description = typeof mod.description === 'string' ? mod.description.slice(0, 400) : '';
          item.version = typeof mod.version === 'string' ? mod.version.slice(0, 60) : '';
          if (typeof mod.icon === 'string') iconEntry = archiveText(entries, [mod.icon]);
          if (!item.name || item.name === path.basename(archiveName, path.extname(archiveName))) {
            item.name = typeof mod.id === 'string' ? mod.id : item.name;
          }
        } else if (metadataEntry.fileName.toLowerCase().endsWith('mcmod.info')) {
          const mod = JSON.parse(metadata);
          const details = Array.isArray(mod) ? mod[0] : mod;
          if (details && typeof details === 'object') {
            item.name = typeof details.name === 'string' ? details.name.slice(0, 100) : item.name;
            item.description = typeof details.description === 'string' ? details.description.slice(0, 400) : '';
            item.version = typeof details.version === 'string' ? details.version.slice(0, 60) : '';
            if (typeof details.logoFile === 'string') iconEntry = archiveText(entries, [details.logoFile]);
          }
        } else {
          const displayName = metadata.match(/displayName\s*=\s*"([^"]+)"/i);
          const version = metadata.match(/version\s*=\s*"([^"]+)"/i);
          const modId = metadata.match(/modId\s*=\s*"([^"]+)"/i);
          item.name = displayName?.[1] || modId?.[1] || item.name;
          item.version = version?.[1] || '';
        }
      }
      iconEntry ||= archiveText(entries, ['icon.png', 'pack.png']);
    } else {
      iconEntry = archiveText(entries, kind === 'resourcepack' ? ['pack.png', 'icon.png'] : ['icon.png', 'pack.png', 'shaderpack.png']);
      if (kind === 'resourcepack') {
        const metadataEntry = archiveText(entries, ['pack.mcmeta']);
        if (metadataEntry && metadataEntry.uncompressedSize <= 256 * 1024) {
          const metadata = JSON.parse((await readEntry(archive, metadataEntry)).toString('utf8'));
          item.description = plainPackText(metadata.pack?.description).slice(0, 400);
          item.version = metadata.pack?.pack_format ? `Format ${metadata.pack.pack_format}` : '';
        }
      }
    }

    if (iconEntry && iconEntry.uncompressedSize <= 1024 * 1024) {
      const icon = await readEntry(archive, iconEntry);
      if (icon.length >= 8 && icon.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
        item.iconDataUrl = imageDataUrl(icon, 'preview.png');
      }
    }
  } catch (error) {
    item.inspectionError = `Could not read archive metadata: ${error.message}`;
  } finally {
    archive?.close();
  }
  return item;
}

async function publicState() {
  const state = await readState();
  state.settings.launcherSkinPreviewDataUrl = '';
  if (state.settings.launcherSkinFile === 'launcher-skin.png') {
    try {
      const skin = await fs.readFile(launcherSkinPath());
      if (skin.length <= 512 * 1024) {
        state.settings.launcherSkinPreviewDataUrl = imageDataUrl(skin, 'launcher-skin.png');
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  state.settings.launcherBackgroundPreviewDataUrl = '';
  if (state.settings.launcherBackgroundFile) {
    try {
      const background = await fs.readFile(launcherBackgroundPath(state.settings.launcherBackgroundFile));
      if (background.length <= 10 * 1024 * 1024) {
        state.settings.launcherBackgroundPreviewDataUrl = imageDataUrl(background, state.settings.launcherBackgroundFile);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  state.instances = await Promise.all(state.instances.map(async (instance) => {
    let avatarDataUrl = '';
    let skinPreviewDataUrl = '';
    const skinPreviewDataUrls = {};
    let modpackIconDataUrl = '';
    if (/^avatar\.(png|jpe?g|webp)$/i.test(instance.avatarFile || '')) {
      try {
        const imagePath = path.join(instanceRoot(instance.id), instance.avatarFile);
        const image = await fs.readFile(imagePath);
        if (image.length <= 1024 * 1024) avatarDataUrl = imageDataUrl(image, instance.avatarFile);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    const skinFiles = (await listProfileFiles(instance.id, 'skins', /\.png$/i))
      .filter((filename) => filename.toLowerCase() !== 'skin.png');
    if (await fileExists(profileImagePath(instance.id, 'skin'))) skinFiles.unshift('skin.png');
    const activeSkinFile = instance.activeSkinFile || (instance.hasSkin ? 'skin.png' : '');
    let previewBytes = 0;
    for (const filename of skinFiles.slice(0, 100)) {
      try {
        const skin = await fs.readFile(profileSkinPath(instance.id, filename));
        if (skin.length <= 512 * 1024 && previewBytes + skin.length <= 8 * 1024 * 1024) {
          previewBytes += skin.length;
          skinPreviewDataUrls[filename] = imageDataUrl(skin, filename);
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    skinPreviewDataUrl = skinPreviewDataUrls[activeSkinFile] || '';
    try {
      const modpackIcon = await fs.readFile(path.join(instanceRoot(instance.id), 'modpack.png'));
      if (modpackIcon.length <= 1024 * 1024 &&
        modpackIcon.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
        modpackIconDataUrl = imageDataUrl(modpackIcon, 'modpack.png');
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const accountName = state.accounts.find((account) => account.id === instance.accountId)?.name || '';
    const modFiles = await listProfileFiles(instance.id, 'mods', /\.jar(?:\.disabled)?$/i);
    const modItems = await Promise.all(modFiles.map((filename) =>
      profileContentItem(instance.id, 'mods', filename, 'mod')));
    for (const item of modItems) {
      const managedFilename = item.filename.replace(/\.disabled$/i, '');
      const managed = instance.managedMods?.[managedFilename] || instance.managedMods?.[item.filename];
      if (managed) {
        item.modSource = managed.source;
        item.projectId = managed.projectId;
        item.remoteVersionId = managed.versionId;
      }
    }
    const resourcePackFiles = await listProfileFiles(instance.id, 'resourcepacks', /\.zip(?:\.disabled)?$/i);
    const shaderPackFiles = await listProfileFiles(instance.id, 'shaderpacks', /\.zip(?:\.disabled)?$/i);
    return {
      ...instance,
      accountName,
      avatarDataUrl,
      skinFiles,
      activeSkinFile,
      skinPreviewDataUrl,
      skinPreviewDataUrls,
      modpackIconDataUrl,
      modFiles,
      modItems,
      resourcePackFiles,
      resourcePackItems: await Promise.all(resourcePackFiles.map((filename) =>
        profileContentItem(instance.id, 'resourcepacks', filename, 'resourcepack'))),
      shaderPackFiles,
      shaderPackItems: await Promise.all(shaderPackFiles.map((filename) =>
        profileContentItem(instance.id, 'shaderpacks', filename, 'shaderpack'))),
    };
  }));
  return state;
}

async function readState() {
  const filename = statePath();
  try {
    const raw = await fs.readFile(filename, 'utf8');
    const saved = JSON.parse(raw);
    const state = {
      ...DEFAULT_STATE,
      ...saved,
      settings: { ...DEFAULT_STATE.settings, ...saved.settings },
    };
    if (process.env.DAWN_MICROSOFT_CLIENT_ID) {
      state.settings.microsoftClientId = process.env.DAWN_MICROSOFT_CLIENT_ID;
    }
    state.instances = (state.instances || []).map((instance) => ({
      loader: 'vanilla',
      loaderVersion: '',
      accountId: '',
      javaPath: '',
      modFiles: [],
      modItems: [],
      resourcePackItems: [],
      shaderPackItems: [],
      avatarFile: '',
      hasSkin: false,
      skinVariant: 'classic',
      activeSkinFile: '',
      skinPreviewDataUrls: {},
      installedVersion: '',
      modpackName: '',
      modpackDescription: '',
      ...instance,
    }));
    return state;
  } catch (error) {
    if (error.code === 'ENOENT') return structuredClone(DEFAULT_STATE);
    throw new Error(`Could not read launcher settings: ${error.message}`);
  }
}

async function writeState(state) {
  const write = stateWriteQueue.then(async () => {
    const filename = statePath();
    await fs.mkdir(path.dirname(filename), { recursive: true });
    const temporary = `${filename}.${crypto.randomUUID()}.tmp`;
    const settings = { ...(state.settings || {}) };
    delete settings.launcherSkinPreviewDataUrl;
    delete settings.launcherBackgroundPreviewDataUrl;
    const safeState = {
      ...state,
      settings,
      instances: state.instances.map(storedProfile),
    };
    await fs.writeFile(temporary, JSON.stringify(safeState, null, 2), 'utf8');
    await fs.rename(temporary, filename);
    return state;
  });
  stateWriteQueue = write.then(() => undefined, () => undefined);
  return write;
}

function log(line) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('launcher:log', `[${new Date().toLocaleTimeString()}] ${line}`);
  }
}

function publishGameStatus(status, instanceId, message = '') {
  gameStatus = { status, instanceId, message, ...(status === 'running' ? { startedAt: Date.now() } : {}) };
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('launcher:game-status', gameStatus);
  }
}

function storedProfile(instance) {
  const {
    avatarDataUrl,
    skinPreviewDataUrl,
    skinPreviewDataUrls,
    skinFiles,
    resourcePackFiles,
    shaderPackFiles,
    modItems,
    resourcePackItems,
    shaderPackItems,
    modpackIconDataUrl,
    modFiles,
    ...stored
  } = instance;
  return stored;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1050,
    minHeight: 700,
    backgroundColor: '#080c18',
    title: 'NEXORA Launcher',
    icon: path.join(__dirname, '../assets/icons', process.platform === 'win32' ? 'nexora.ico' : 'nexora.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // Dev server is used only when NEXORA_DEV=1; otherwise load the built UI.
  // (Needed so `electron .` works on macOS/Linux without a packaged build.)
  if (!app.isPackaged && process.env.NEXORA_DEV === '1') {
    mainWindow.loadURL('http://127.0.0.1:5173');
  } else {
    mainWindow.loadFile(path.join(__dirname, '../ui/dist/index.html'));
  }
}

ipcMain.handle('state:get', () => publicState());
ipcMain.handle('state:save', async (_event, nextState) => {
  if (!nextState || !Array.isArray(nextState.accounts) || !Array.isArray(nextState.instances)) {
    throw new Error('Invalid launcher state.');
  }
  const accentColor = nextState.settings?.accentColor;
  if (accentColor !== undefined && (typeof accentColor !== 'string' || !/^#[0-9a-f]{6}$/i.test(accentColor))) {
    throw new Error('Accent color must be a six-digit hexadecimal color.');
  }
  const launcherSkinFile = nextState.settings?.launcherSkinFile;
  if (launcherSkinFile !== undefined && !['', 'launcher-skin.png'].includes(launcherSkinFile)) {
    throw new Error('Invalid launcher skin selection.');
  }
  const launcherSkinVariant = nextState.settings?.launcherSkinVariant;
  if (launcherSkinVariant !== undefined && !['classic', 'slim'].includes(launcherSkinVariant)) {
    throw new Error('Choose a valid launcher skin model.');
  }
  const launcherBackgroundFile = nextState.settings?.launcherBackgroundFile;
  if (launcherBackgroundFile !== undefined && launcherBackgroundFile !== '' &&
    !['launcher-background.png', 'launcher-background.jpg', 'launcher-background.jpeg', 'launcher-background.webp'].includes(launcherBackgroundFile)) {
    throw new Error('Choose a valid launcher background image.');
  }
  const launcherTransparency = nextState.settings?.launcherTransparency ?? DEFAULT_STATE.settings.launcherTransparency;
  const launcherBackgroundBrightness = nextState.settings?.launcherBackgroundBrightness ?? DEFAULT_STATE.settings.launcherBackgroundBrightness;
  const launcherBackgroundDim = nextState.settings?.launcherBackgroundDim ?? DEFAULT_STATE.settings.launcherBackgroundDim;
  if (!Number.isInteger(launcherTransparency) || launcherTransparency < 0 || launcherTransparency > 40) {
    throw new Error('Launcher transparency must be between 0 and 40.');
  }
  if (!Number.isInteger(launcherBackgroundBrightness) || launcherBackgroundBrightness < 60 || launcherBackgroundBrightness > 140) {
    throw new Error('Background brightness must be between 60 and 140.');
  }
  if (!Number.isInteger(launcherBackgroundDim) || launcherBackgroundDim < 0 || launcherBackgroundDim > 80) {
    throw new Error('Background overlay must be between 0 and 80.');
  }
  const safeState = {
    ...nextState,
    settings: {
      ...DEFAULT_STATE.settings,
      ...nextState.settings,
      accentColor: accentColor || DEFAULT_STATE.settings.accentColor,
      launcherSkinFile: launcherSkinFile === 'launcher-skin.png' && await fileExists(launcherSkinPath())
        ? launcherSkinFile : '',
      launcherSkinVariant: launcherSkinVariant || DEFAULT_STATE.settings.launcherSkinVariant,
      launcherBackgroundFile: launcherBackgroundFile &&
        await fileExists(launcherBackgroundPath(launcherBackgroundFile))
        ? launcherBackgroundFile : '',
      launcherTransparency,
      launcherBackgroundBrightness,
      launcherBackgroundDim,
    },
    accounts: nextState.accounts.map(({ avatarDataUrl, ...account }) => account),
    instances: nextState.instances.map(storedProfile),
  };
  await writeState(safeState);
  return publicState();
});

ipcMain.handle('launcher:background-select', async () => {
  const state = await readState();
  pendingBackgroundSelection = undefined;
  const selection = await dialog.showOpenDialog(mainWindow, {
    title: uiText(state.settings.language, 'Choose a launcher background image', 'اختر صورة خلفية للانشر'),
    properties: ['openFile'],
    filters: [{ name: 'Background image', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
  });
  if (selection.canceled || !selection.filePaths[0]) return { canceled: true };
  const source = selection.filePaths[0];
  const stat = await fs.stat(source);
  if (!stat.isFile() || stat.size > 10 * 1024 * 1024) {
    throw new Error('Background images must be valid files no larger than 10 MB.');
  }
  const bytes = await fs.readFile(source);
  const image = inspectBackgroundImage(source, bytes);
  const decoded = nativeImage.createFromBuffer(bytes);
  if (decoded.isEmpty()) throw new Error('The selected background image could not be decoded.');
  const dimensions = decoded.getSize();
  if (!dimensions.width || !dimensions.height ||
    dimensions.width * dimensions.height > 50_000_000) {
    throw new Error('The selected background image is too large to display safely.');
  }
  const preview = decoded.resize({ width: 1280, quality: 'good' }).toJPEG(82);
  const selectionId = crypto.randomUUID();
  pendingBackgroundSelection = { id: selectionId, bytes, filename: image.filename };
  return {
    canceled: false,
    selectionId,
    previewDataUrl: imageDataUrl(preview, 'background-preview.jpg'),
    width: image.width,
    height: image.height,
  };
});

ipcMain.handle('launcher:background-apply', async (_event, selectionId) => {
  if (!pendingBackgroundSelection || selectionId !== pendingBackgroundSelection.id) {
    throw new Error('Choose a background image before applying it.');
  }
  const selection = pendingBackgroundSelection;
  const state = await readState();
  const previousBackgroundFile = state.settings.launcherBackgroundFile;
  const destination = launcherBackgroundPath(selection.filename);
  const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
  const backup = `${destination}.${crypto.randomUUID()}.bak`;
  let destinationBackedUp = false;
  let stateSaved = false;
  try {
    await fs.writeFile(temporary, selection.bytes, { flag: 'wx' });
    try {
      await fs.rename(destination, backup);
      destinationBackedUp = true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await fs.rename(temporary, destination);
    state.settings.launcherBackgroundFile = selection.filename;
    await writeState(state);
    stateSaved = true;
    pendingBackgroundSelection = undefined;
    if (destinationBackedUp) await fs.rm(backup, { force: true });
    if (previousBackgroundFile && previousBackgroundFile !== selection.filename) {
      await fs.rm(launcherBackgroundPath(previousBackgroundFile), { force: true });
    }
    return publicState();
  } catch (error) {
    if (!stateSaved) {
      await fs.rm(destination, { force: true });
      if (destinationBackedUp) await fs.rename(backup, destination);
    }
    throw error;
  } finally {
    await fs.rm(temporary, { force: true });
  }
});

ipcMain.handle('launcher:background-reset', async () => {
  const state = await readState();
  const previous = state.settings.launcherBackgroundFile;
  state.settings.launcherBackgroundFile = '';
  await writeState(state);
  if (previous) await fs.rm(launcherBackgroundPath(previous), { force: true });
  pendingBackgroundSelection = undefined;
  return publicState();
});

ipcMain.handle('launcher:skin-add', async () => {
  const state = await readState();
  const selection = await dialog.showOpenDialog(mainWindow, {
    title: uiText(state.settings.language, 'Choose a launcher-only skin PNG', 'اختر سكن PNG خاصًا بمظهر اللانشر'),
    properties: ['openFile'],
    filters: [{ name: 'Minecraft skin PNG', extensions: ['png'] }],
  });
  if (selection.canceled || !selection.filePaths[0]) return publicState();
  const source = selection.filePaths[0];
  const stat = await fs.stat(source);
  if (!stat.isFile() || stat.size > 5 * 1024 * 1024) {
    throw new Error('Launcher skin must be a PNG no larger than 5 MB.');
  }
  const skin = await fs.readFile(source);
  if (skin.length > 5 * 1024 * 1024) throw new Error('Launcher skin must be a PNG no larger than 5 MB.');
  assertMinecraftSkin(skin);
  const destination = launcherSkinPath();
  await fs.mkdir(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, skin, { flag: 'wx' });
    await fs.rename(temporary, destination);
    state.settings.launcherSkinFile = 'launcher-skin.png';
    await writeState(state);
  } finally {
    await fs.rm(temporary, { force: true });
  }
  log('Updated the launcher-only skin preview.');
  return publicState();
});

ipcMain.handle('launcher:skin-remove', async () => {
  const state = await readState();
  await fs.rm(launcherSkinPath(), { force: true });
  state.settings.launcherSkinFile = '';
  await writeState(state);
  return publicState();
});

ipcMain.handle('launcher:skin-variant', async (_event, variant) => {
  if (!['classic', 'slim'].includes(variant)) throw new Error('Choose a valid launcher skin model.');
  const state = await readState();
  if (state.settings.launcherSkinFile !== 'launcher-skin.png' || !await fileExists(launcherSkinPath())) {
    throw new Error('Add a launcher skin before changing its model.');
  }
  state.settings.launcherSkinVariant = variant;
  await writeState(state);
  return publicState();
});

ipcMain.handle('account:microsoft-login', async () => {
  const state = await readState();
  const result = await signIn(state.settings.microsoftClientId, (url) => shell.openExternal(url));
  const credentials = await readCredentials();
  credentials[result.account.id] = result.credentials;
  await writeCredentials(credentials);

  const existing = state.accounts.findIndex((account) => account.id === result.account.id);
  if (existing < 0) state.accounts.push(result.account);
  else state.accounts[existing] = result.account;
  state.selectedAccountId = result.account.id;
  await writeState(state);
  log(`Signed in to Minecraft as ${result.account.name}.`);
  return publicState();
});

ipcMain.handle('account:signout', async (_event, accountId) => {
  const state = await readState();
  const account = state.accounts.find((item) => item.id === accountId);
  if (!account) throw new Error('Account was not found.');
  if (account.type === 'microsoft') {
    const credentials = await readCredentials();
    const savedCredentials = credentials[account.id];
    delete credentials[account.id];
    await writeCredentials(credentials);
    account.signedOut = true;
    state.selectedAccountId = '';
    state.selectedInstanceId = '';
    try {
      await writeState(state);
    } catch (error) {
      if (savedCredentials) {
        credentials[account.id] = savedCredentials;
        await writeCredentials(credentials);
      }
      throw error;
    }
    return publicState();
  }
  state.selectedAccountId = '';
  state.selectedInstanceId = '';
  await writeState(state);
  return publicState();
});

ipcMain.handle('account:remove', async (_event, accountId) => {
  const state = await readState();
  if (!state.accounts.some((account) => account.id === accountId)) {
    throw new Error('Account was not found.');
  }
  if (state.instances.some((instance) => instance.accountId === accountId)) {
    throw new Error('This account is linked to a profile. Reassign or delete those profiles before removing it.');
  }
  if (state.accounts.find((account) => account.id === accountId)?.type === 'microsoft') {
    const credentials = await readCredentials();
    delete credentials[accountId];
    await writeCredentials(credentials);
  }
  state.accounts = state.accounts.filter((account) => account.id !== accountId);
  if (state.selectedAccountId === accountId) state.selectedAccountId = state.accounts[0]?.id || '';
  await writeState(state);
  return publicState();
});

ipcMain.handle('profile:select-image', async (_event, profileId, kind) => {
  const state = await readState();
  const profile = state.instances.find((instance) => instance.id === profileId);
  if (!profile) throw new Error('Profile was not found.');
  if (!['avatar', 'skin'].includes(kind)) throw new Error('Invalid image type.');

  const selection = await dialog.showOpenDialog(mainWindow, {
    title: kind === 'skin'
      ? uiText(state.settings.language, 'Choose a Minecraft skin', 'اختر سكن Minecraft')
      : uiText(state.settings.language, 'Choose a profile picture', 'اختر صورة الملف الشخصي'),
    properties: ['openFile'],
    filters: kind === 'skin'
      ? [{ name: 'PNG Minecraft skin', extensions: ['png'] }]
      : [{ name: 'Profile images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
  });
  if (selection.canceled || !selection.filePaths[0]) return publicState();

  const source = selection.filePaths[0];
  const stat = await fs.stat(source);
  const maxBytes = kind === 'skin' ? 5 * 1024 * 1024 : 1024 * 1024;
  if (!stat.isFile() || stat.size > maxBytes) {
    throw new Error(`Choose an image smaller than ${kind === 'skin' ? '5 MB' : '1 MB'}.`);
  }
  if (kind === 'skin') {
    const png = await fs.readFile(source);
    assertMinecraftSkin(png);
    await fs.copyFile(source, profileImagePath(profileId, 'skin'));
    profile.hasSkin = true;
    profile.activeSkinFile = 'skin.png';
  } else {
    const extension = path.extname(source).toLowerCase();
    const avatarFile = `avatar${extension}`;
    const destination = path.join(instanceRoot(profileId), avatarFile);
    if (profile.avatarFile && profile.avatarFile !== avatarFile && /^avatar\.(png|jpe?g|webp)$/i.test(profile.avatarFile)) {
      await fs.rm(path.join(instanceRoot(profileId), profile.avatarFile), { force: true });
    }
    await fs.copyFile(source, destination);
    profile.avatarFile = avatarFile;
  }
  await writeState(state);
  return publicState();
});

ipcMain.handle('profile:skin-add', async (_event, profileId) => {
  const state = await readState();
  const profile = state.instances.find((instance) => instance.id === profileId);
  if (!profile) throw new Error('Profile was not found.');
  const selection = await dialog.showOpenDialog(mainWindow, {
    title: uiText(state.settings.language, 'Add Minecraft skins to this profile', 'إضافة سكنات Minecraft إلى هذا الملف'),
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Minecraft skin PNG', extensions: ['png'] }],
  });
  if (selection.canceled || selection.filePaths.length === 0) return publicState();
  const skinsDirectory = path.join(instanceRoot(profileId), 'skins');
  await fs.mkdir(skinsDirectory, { recursive: true });
  for (const source of selection.filePaths) {
    const stat = await fs.stat(source);
    if (!stat.isFile() || stat.size > 5 * 1024 * 1024) {
      throw new Error(`Skin file exceeds the 5 MB limit: ${path.basename(source)}`);
    }
    assertMinecraftSkin(await fs.readFile(source));
    let rawName = path.parse(path.basename(source)).name
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .trim()
      .slice(0, 80) || 'Skin';
    if (rawName.toLowerCase() === 'skin' ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(rawName)) rawName = `Saved ${rawName}`;
    const filename = await reserveFilename(skinsDirectory, rawName, '.png');
    await fs.copyFile(source, path.join(skinsDirectory, filename));
    if (!profile.activeSkinFile) profile.activeSkinFile = filename;
  }
  profile.hasSkin = Boolean(profile.activeSkinFile);
  await writeState(state);
  return publicState();
});

ipcMain.handle('profile:skin-select', async (_event, profileId, filename, variant) => {
  const state = await readState();
  const profile = state.instances.find((instance) => instance.id === profileId);
  if (!profile) throw new Error('Profile was not found.');
  const available = [
    ...(await listProfileFiles(profileId, 'skins', /\.png$/i)).filter((filename) => filename.toLowerCase() !== 'skin.png'),
    ...(await fileExists(profileImagePath(profileId, 'skin')) ? ['skin.png'] : []),
  ];
  if (!available.includes(filename)) throw new Error('Skin was not found in this profile.');
  profileSkinPath(profileId, filename);
  profile.activeSkinFile = filename;
  profile.hasSkin = true;
  profile.skinVariant = variant === 'slim' ? 'slim' : 'classic';
  await writeState(state);
  return publicState();
});

ipcMain.handle('profile:skin-remove', async (_event, profileId, filename) => {
  const state = await readState();
  const profile = state.instances.find((instance) => instance.id === profileId);
  if (!profile) throw new Error('Profile was not found.');
  const skinPath = profileSkinPath(profileId, filename);
  const available = [
    ...(await listProfileFiles(profileId, 'skins', /\.png$/i)).filter((filename) => filename.toLowerCase() !== 'skin.png'),
    ...(await fileExists(profileImagePath(profileId, 'skin')) ? ['skin.png'] : []),
  ];
  if (!available.includes(filename)) throw new Error('Skin was not found in this profile.');
  await fs.rm(skinPath);
  if ((profile.activeSkinFile || (profile.hasSkin ? 'skin.png' : '')) === filename) {
    const remaining = available.filter((skin) => skin !== filename);
    profile.activeSkinFile = remaining[0] || '';
    profile.hasSkin = remaining.length > 0;
  }
  await writeState(state);
  return publicState();
});

ipcMain.handle('profile:skin-apply', async (_event, profileId) => {
  const state = await readState();
  const profile = state.instances.find((instance) => instance.id === profileId);
  if (!profile) throw new Error('Profile was not found.');
  const account = state.accounts.find((item) => item.id === profile.accountId);
  if (!account || account.type !== 'microsoft') {
    throw new Error('Connect a Microsoft account to this profile before applying a skin.');
  }
  if (!profile.hasSkin || !profile.activeSkinFile) throw new Error('Select a skin for this profile first.');
  const filename = profileSkinPath(profileId, profile.activeSkinFile);
  if (!await fileExists(filename)) throw new Error('The selected skin file is missing from this profile.');

  const credentials = await readCredentials();
  const refreshed = await refreshMinecraftProfile(credentials[account.id], state.settings.microsoftClientId);
  if (refreshed.profile.id.toLowerCase() !== account.id.toLowerCase()) {
    throw new Error('The Microsoft account now resolves to a different Minecraft profile. Remove it and sign in again.');
  }
  credentials[account.id] = refreshed.credentials;
  await writeCredentials(credentials);

  const currentState = await readState();
  const currentProfile = currentState.instances.find((item) => item.id === profileId);
  if (!currentProfile || currentProfile.accountId !== account.id ||
    currentProfile.activeSkinFile !== profile.activeSkinFile ||
    currentProfile.skinVariant !== profile.skinVariant) {
    throw new Error('This profile changed while the skin was being prepared. Try again.');
  }
  await uploadSkin(refreshed.accessToken, filename, profile.skinVariant || 'classic');
  log(`Applied ${profile.activeSkinFile} to the Microsoft account ${account.name}.`);
  return publicState();
});

ipcMain.handle('profile:mod-add', async (_event, profileId) => {
  const state = await readState();
  const profile = state.instances.find((instance) => instance.id === profileId);
  if (!profile) throw new Error('Profile was not found.');
  if (profile.loader === 'vanilla') {
    throw new Error('Select a mod loader for this profile before adding mods.');
  }
  const selection = await dialog.showOpenDialog(mainWindow, {
    title: uiText(state.settings.language, 'Add mod files to this profile', 'إضافة ملفات المودات إلى هذا الملف'),
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Minecraft mods', extensions: ['jar'] }],
  });
  if (selection.canceled || selection.filePaths.length === 0) return publicState();
  const modsDirectory = path.join(instanceRoot(profileId), 'mods');
  await fs.mkdir(modsDirectory, { recursive: true });
  for (const source of selection.filePaths) {
    const stat = await fs.stat(source);
    if (!stat.isFile() || stat.size > 200 * 1024 * 1024) {
      throw new Error(`Mod file exceeds the 200 MB limit: ${path.basename(source)}`);
    }
    const filename = await reserveProfileModFilename(modsDirectory, path.basename(source));
    await fs.copyFile(source, path.join(modsDirectory, filename));
  }
  profile.modFiles = await listProfileFiles(profileId, 'mods', /\.jar(?:\.disabled)?$/i);
  await writeState(state);
  return publicState();
});

ipcMain.handle('profile:mod-replace', async (_event, profileId, filename) => {
  assertModFilename(filename);
  if (gameStatus.instanceId === profileId && ['launching', 'running'].includes(gameStatus.status)) {
    throw new Error('Stop Minecraft before replacing an installed mod.');
  }
  const state = await readState();
  const profile = state.instances.find((instance) => instance.id === profileId);
  if (!profile) throw new Error('Profile was not found.');
  const modsDirectory = path.join(instanceRoot(profileId), 'mods');
  const modPath = path.join(modsDirectory, filename);
  if (!await fileExists(modPath)) throw new Error('Mod file was not found in this profile.');
  const selection = await dialog.showOpenDialog(mainWindow, {
    title: uiText(state.settings.language, 'Choose a replacement mod JAR', 'اختر ملف JAR بديلًا للمود'),
    properties: ['openFile'],
    filters: [{ name: 'Minecraft mods', extensions: ['jar'] }],
  });
  if (selection.canceled || !selection.filePaths[0]) return publicState();
  const source = selection.filePaths[0];
  if (path.extname(source).toLowerCase() !== '.jar') throw new Error('Choose a .jar mod file.');
  if (path.resolve(source) === path.resolve(modPath)) return publicState();
  const stat = await fs.stat(source);
  if (!stat.isFile() || stat.size > 200 * 1024 * 1024) {
    throw new Error(`Mod file exceeds the 200 MB limit: ${path.basename(source)}`);
  }
  if (gameStatus.instanceId === profileId && ['launching', 'running'].includes(gameStatus.status)) {
    throw new Error('Stop Minecraft before replacing an installed mod.');
  }

  const temporary = path.join(modsDirectory, `.dawn-replacement-${crypto.randomUUID()}.jar`);
  const backup = path.join(modsDirectory, `.dawn-backup-${crypto.randomUUID()}`);
  let originalMoved = false;
  let replacementInstalled = false;
  try {
    await fs.copyFile(source, temporary);
    const latestState = await readState();
    const latestProfile = latestState.instances.find((instance) => instance.id === profileId);
    if (!latestProfile || !await fileExists(modPath)) {
      throw new Error('The profile or mod was removed while the replacement was being prepared.');
    }
    if (gameStatus.instanceId === profileId && ['launching', 'running'].includes(gameStatus.status)) {
      throw new Error('Stop Minecraft before replacing an installed mod.');
    }
    await fs.rename(modPath, backup);
    originalMoved = true;
    await fs.rename(temporary, modPath);
    replacementInstalled = true;
    if (latestProfile.managedMods) {
      delete latestProfile.managedMods[filename.replace(/\.disabled$/i, '')];
    }
    latestProfile.modFiles = await listProfileFiles(profileId, 'mods', /\.jar(?:\.disabled)?$/i);
    await writeState(latestState);
  } catch (error) {
    if (originalMoved) {
      if (replacementInstalled) await fs.rm(modPath, { force: true });
      await fs.rename(backup, modPath);
    }
    throw error;
  } finally {
    await fs.rm(temporary, { force: true });
  }
  await fs.rm(backup, { force: true });
  log(`Replaced ${filename.replace(/\.disabled$/i, '')} in ${profile.name}.`);
  return publicState();
});

ipcMain.handle('profile:mod-remove', async (_event, profileId, filename) => {
  assertModFilename(filename);
  const state = await readState();
  const profile = state.instances.find((instance) => instance.id === profileId);
  if (!profile) throw new Error('Profile was not found.');
  const modPath = path.join(instanceRoot(profileId), 'mods', filename);
  if (!await fileExists(modPath)) throw new Error('Mod file was not found in this profile.');
  await fs.rm(modPath);
  if (profile.managedMods) delete profile.managedMods[filename.replace(/\.disabled$/i, '')];
  profile.modFiles = await listProfileFiles(profileId, 'mods', /\.jar(?:\.disabled)?$/i);
  await writeState(state);
  return publicState();
});

ipcMain.handle('profile:mod-toggle', async (_event, profileId, filename) => {
  assertModFilename(filename);
  const state = await readState();
  const profile = state.instances.find((instance) => instance.id === profileId);
  if (!profile) throw new Error('Profile was not found.');
  const disabled = filename.toLowerCase().endsWith('.jar.disabled');
  const source = path.join(instanceRoot(profileId), 'mods', filename);
  if (!await fileExists(source)) throw new Error('Mod file was not found in this profile.');
  const destinationName = disabled ? filename.slice(0, -'.disabled'.length) : `${filename}.disabled`;
  const destination = path.join(instanceRoot(profileId), 'mods', destinationName);
  if (await fileExists(destination)) throw new Error('An enabled or disabled copy of this mod already exists.');
  await fs.rename(source, destination);
  profile.modFiles = await listProfileFiles(profileId, 'mods', /\.jar(?:\.disabled)?$/i);
  await writeState(state);
  log(`${disabled ? 'Enabled' : 'Disabled'} mod "${destinationName.replace(/\.disabled$/i, '')}" for ${profile.name}.`);
  return publicState();
});

ipcMain.handle('server:search', async (_event, query = '', page = 1) =>
  searchMinecraftServers(query, page, fetch));

ipcMain.handle('profile:mod-search', async (_event, profileId, source, query, projectType = 'mod') => {
  const state = await readState();
  const profile = state.instances.find((instance) => instance.id === profileId);
  if (!profile) throw new Error('Profile was not found.');
  if (!['mod', 'modpack', 'resourcepack', 'shader', 'datapack', 'world'].includes(projectType)) {
    throw new Error('Choose a supported content type.');
  }
  if (typeof query !== 'string') throw new Error('Enter a search term or browse popular content.');
  const searchQuery = query.trim();
  if (searchQuery.length > 80 ||
    (searchQuery.length < 2 && (source !== 'modrinth' || projectType === 'world')) ||
    (searchQuery.length === 1)) {
    throw new Error('Enter at least 2 characters to search, or browse popular Modrinth content.');
  }
  if (projectType === 'world' && source === 'curseforge') {
    return searchCurseForgeWorlds(profile, searchQuery, state.settings.curseForgeApiKey);
  }
  if (projectType === 'world') throw new Error('Choose CurseForge to search for Minecraft worlds.');
  if (source === 'modrinth') return searchModrinth(profile, searchQuery, fetch, projectType);
  if (source === 'curseforge' && projectType === 'mod') {
    return searchCurseForge(profile, searchQuery, state.settings.curseForgeApiKey);
  }
  if (source === 'curseforge' && projectType === 'datapack') {
    throw new Error('Modrinth is the supported source for data packs.');
  }
  throw new Error('Choose a supported mod source.');
});

ipcMain.handle('profile:worlds:get', async (_event, profileId) => {
  const state = await readState();
  if (!state.instances.some((instance) => instance.id === profileId)) {
    throw new Error('Profile was not found.');
  }
  const savesDirectory = path.join(await ensureInstanceDirectories(profileId), 'saves');
  const entries = await fs.readdir(savesDirectory, { withFileTypes: true });
  const worlds = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const levelPath = path.join(savesDirectory, entry.name, 'level.dat');
    try {
      const level = await fs.lstat(levelPath);
      if (level.isFile() && !level.isSymbolicLink()) worlds.push({ name: entry.name, folder: entry.name });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return worlds.sort((left, right) => left.name.localeCompare(right.name));
});

async function profileWorldPath(profileId, folder) {
  if (typeof folder !== 'string' || path.basename(folder) !== folder || folder === '.' || folder === '..' ||
    /[<>:"/\\|?*\x00-\x1f]/.test(folder)) {
    throw new Error('Choose a valid Minecraft world.');
  }
  const savesDirectory = path.join(await ensureInstanceDirectories(profileId), 'saves');
  const worldPath = path.join(savesDirectory, folder);
  const worldStat = await fs.lstat(worldPath);
  if (!worldStat.isDirectory() || worldStat.isSymbolicLink()) throw new Error('The selected Minecraft world was not found.');
  const [realSaves, realWorld] = await Promise.all([fs.realpath(savesDirectory), fs.realpath(worldPath)]);
  if (path.dirname(realWorld) !== realSaves) throw new Error('The selected Minecraft world is outside this profile.');
  const levelStat = await fs.lstat(path.join(realWorld, 'level.dat'));
  if (!levelStat.isFile() || levelStat.isSymbolicLink()) throw new Error('The selected folder is not a Minecraft world.');
  return realWorld;
}

ipcMain.handle('profile:datapack-install-project', async (_event, profileId, worldFolder, projectId) => {
  if (gameStatus.instanceId === profileId && ['launching', 'running'].includes(gameStatus.status)) {
    throw new Error('Stop Minecraft before installing a data pack.');
  }
  const state = await readState();
  const profile = state.instances.find((instance) => instance.id === profileId);
  if (!profile) throw new Error('Profile was not found.');
  const targetVersion = profile.version;
  const worldPath = await profileWorldPath(profileId, worldFolder);
  const file = await findModrinthAssetFile(projectId, profile, 'datapack');
  const worldStat = await fs.lstat(worldPath);
  if (!worldStat.isDirectory() || worldStat.isSymbolicLink()) throw new Error('The selected Minecraft world was removed.');
  const datapacksPath = path.join(worldPath, 'datapacks');
  try {
    const datapacksStat = await fs.lstat(datapacksPath);
    if (!datapacksStat.isDirectory() || datapacksStat.isSymbolicLink()) {
      throw new Error('The selected world has an unsafe data packs folder.');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await fs.mkdir(datapacksPath);
  }
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'dawn-datapack-'));
  const stagingPath = path.join(temporaryDirectory, 'datapack.zip');
  try {
    await downloadProfileAsset(file, stagingPath);
    const latestState = await readState();
    const latestProfile = latestState.instances.find((instance) => instance.id === profileId);
    if (!latestProfile) throw new Error('The selected profile was deleted while the data pack was downloading.');
    if (latestProfile.version !== targetVersion) throw new Error('This profile changed while the data pack was downloading. Search again.');
    if (gameStatus.instanceId === profileId && ['launching', 'running'].includes(gameStatus.status)) {
      throw new Error('Stop Minecraft before installing a data pack.');
    }
    const latestWorldPath = await profileWorldPath(profileId, worldFolder);
    const latestDatapacksPath = path.join(latestWorldPath, 'datapacks');
    const safeName = profileAssetFilename(file.filename);
    const filename = await reserveFilename(latestDatapacksPath, path.parse(safeName).name, '.zip');
    await fs.rename(stagingPath, path.join(latestDatapacksPath, filename));
    log(`Installed data pack "${filename}" into world "${worldFolder}" in ${latestProfile.name}.`);
    return publicState();
  } finally {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
});

ipcMain.handle('profile:asset-search', async (_event, profileId, folder, query) => {
  if (!['resourcepacks', 'shaderpacks'].includes(folder)) {
    throw new Error('Unsupported profile content folder.');
  }
  const state = await readState();
  const profile = state.instances.find((instance) => instance.id === profileId);
  if (!profile) throw new Error('Profile was not found.');
  if (typeof query !== 'string') throw new Error('Enter a search term or browse popular content.');
  const searchQuery = query.trim();
  if (searchQuery.length === 1 || searchQuery.length > 80) {
    throw new Error('Enter at least 2 characters to search, or browse popular content.');
  }
  return searchModrinth(profile, searchQuery, fetch, folder === 'resourcepacks' ? 'resourcepack' : 'shader');
});

ipcMain.handle('profile:asset-install', async (_event, profileId, folder, projectId) => {
  if (!['resourcepacks', 'shaderpacks'].includes(folder)) {
    throw new Error('Unsupported profile content folder.');
  }
  if (gameStatus.instanceId === profileId && ['launching', 'running'].includes(gameStatus.status)) {
    throw new Error('Stop Minecraft before installing profile content.');
  }
  const state = await readState();
  const profile = state.instances.find((instance) => instance.id === profileId);
  if (!profile) throw new Error('Profile was not found.');
  const targetVersion = profile.version;
  const projectType = folder === 'resourcepacks' ? 'resourcepack' : 'shader';
  const file = await findModrinthAssetFile(projectId, profile, projectType);
  const directory = path.join(await ensureInstanceDirectories(profileId), folder);
  const stagingPath = path.join(directory, `.dawn-download-${crypto.randomUUID()}.zip`);
  try {
    await downloadProfileAsset(file, stagingPath);
    const latestState = await readState();
    const latestProfile = latestState.instances.find((instance) => instance.id === profileId);
    if (!latestProfile) throw new Error('The selected profile was deleted while the content was downloading.');
    if (latestProfile.version !== targetVersion) {
      throw new Error('This profile’s Minecraft version changed while the content was downloading. Search again to check compatibility.');
    }
    if (gameStatus.instanceId === profileId && ['launching', 'running'].includes(gameStatus.status)) {
      throw new Error('Stop Minecraft before installing profile content.');
    }
    const requestedFilename = profileAssetFilename(file.filename);
    const filename = await reserveFilename(directory, path.parse(requestedFilename).name, '.zip');
    await fs.rename(stagingPath, path.join(directory, filename));
    log(`Installed ${filename} from Modrinth into ${latestProfile.name}.`);
    return publicState();
  } finally {
    await fs.rm(stagingPath, { force: true });
  }
});

ipcMain.handle('profile:mod-install', async (_event, profileId, source, projectId) => {
  const state = await readState();
  const profile = state.instances.find((instance) => instance.id === profileId);
  if (!profile) throw new Error('Profile was not found.');
  if (profile.loader === 'vanilla') throw new Error('Select a mod loader for this profile before installing mods.');
  const targetVersion = profile.version;
  const targetLoader = profile.loader;
  let file;
  if (source === 'modrinth') {
    file = await findModrinthFile(projectId, profile);
  } else if (source === 'curseforge') {
    file = await findCurseForgeFile(projectId, profile, state.settings.curseForgeApiKey);
  } else {
    throw new Error('Choose a supported mod source.');
  }
  const download = await downloadModFile(file);
  const latestState = await readState();
  const latestProfile = latestState.instances.find((instance) => instance.id === profileId);
  if (!latestProfile) throw new Error('The selected profile was deleted while the mod was downloading.');
  if (latestProfile.version !== targetVersion || latestProfile.loader !== targetLoader) {
    throw new Error('This profile’s Minecraft version or loader changed while the mod was downloading. Search again to check compatibility.');
  }
  const modsDirectory = path.join(await ensureInstanceDirectories(profileId), 'mods');
  const filename = await reserveProfileModFilename(modsDirectory, download.filename);
  await fs.writeFile(path.join(modsDirectory, filename), download.data, { flag: 'wx' });
  latestProfile.modFiles = await listProfileFiles(profileId, 'mods', /\.jar(?:\.disabled)?$/i);
  latestProfile.managedMods = latestProfile.managedMods || {};
  latestProfile.managedMods[filename] = {
    source,
    projectId: String(projectId),
    versionId: String(file.versionId || ''),
  };
  await writeState(latestState);
  log(`Installed ${filename} from ${source} into ${latestProfile.name}.`);
  return publicState();
});

ipcMain.handle('profile:mod-versions', async (_event, profileId, filename) => {
  assertModFilename(filename);
  const state = await readState();
  const profile = state.instances.find((instance) => instance.id === profileId);
  if (!profile) throw new Error('Profile was not found.');
  const installedFilename = filename.replace(/\.disabled$/i, '');
  const managed = profile.managedMods?.[installedFilename];
  if (!managed) throw new Error('This mod was not installed from a supported mod service and has no version history.');
  if (!await fileExists(path.join(instanceRoot(profileId), 'mods', filename))) {
    throw new Error('Mod file was not found in this profile.');
  }
  if (managed.source === 'modrinth') return findModrinthVersions(managed.projectId, profile);
  if (managed.source === 'curseforge') {
    return findCurseForgeVersions(managed.projectId, profile, state.settings.curseForgeApiKey);
  }
  throw new Error('This mod has an unsupported update source.');
});

ipcMain.handle('profile:mod-version-install', async (_event, profileId, filename, versionId) => {
  assertModFilename(filename);
  if (typeof versionId !== 'string' || !versionId || versionId.length > 100) {
    throw new Error('Select a valid mod version.');
  }
  if (gameStatus.instanceId === profileId && ['launching', 'running'].includes(gameStatus.status)) {
    throw new Error('Stop Minecraft before changing an installed mod version.');
  }
  const state = await readState();
  const profile = state.instances.find((instance) => instance.id === profileId);
  if (!profile) throw new Error('Profile was not found.');
  const installedFilename = filename.replace(/\.disabled$/i, '');
  const managed = profile.managedMods?.[installedFilename];
  if (!managed) throw new Error('This mod was not installed from a supported mod service and has no version history.');
  const targetVersion = profile.version;
  const targetLoader = profile.loader;
  let file;
  if (managed.source === 'modrinth') {
    file = await findModrinthFile(managed.projectId, profile, fetch, versionId);
  } else if (managed.source === 'curseforge') {
    if (!/^\d{1,20}$/.test(versionId)) throw new Error('Select a valid CurseForge mod version.');
    file = await findCurseForgeFile(managed.projectId, profile, state.settings.curseForgeApiKey, fetch, versionId);
  } else {
    throw new Error('This mod has an unsupported update source.');
  }
  const download = await downloadModFile(file);
  const latestState = await readState();
  const latestProfile = latestState.instances.find((instance) => instance.id === profileId);
  const latestManaged = latestProfile?.managedMods?.[installedFilename];
  if (!latestProfile || !latestManaged ||
    latestManaged.source !== managed.source || latestManaged.projectId !== managed.projectId ||
    latestManaged.versionId !== managed.versionId ||
    latestProfile.version !== targetVersion || latestProfile.loader !== targetLoader) {
    throw new Error('This profile changed while the mod version was downloading. Try again.');
  }
  if (gameStatus.instanceId === profileId && ['launching', 'running'].includes(gameStatus.status)) {
    throw new Error('Stop Minecraft before changing an installed mod version.');
  }
  const modsDirectory = path.join(await ensureInstanceDirectories(profileId), 'mods');
  const oldPath = path.join(modsDirectory, filename);
  if (!await fileExists(oldPath)) throw new Error('Mod file was not found in this profile.');
  const disabled = filename.toLowerCase().endsWith('.jar.disabled');
  const nextFilename = `${download.filename}${disabled ? '.disabled' : ''}`;
  assertModFilename(nextFilename);
  const nextPath = path.join(modsDirectory, nextFilename);
  if (nextPath !== oldPath && await fileExists(nextPath)) {
    throw new Error('Another mod already uses the selected version’s filename.');
  }

  const temporary = path.join(modsDirectory, `.dawn-update-${crypto.randomUUID()}.tmp`);
  const backup = path.join(modsDirectory, `.dawn-backup-${crypto.randomUUID()}`);
  let originalMoved = false;
  let replacementInstalled = false;
  try {
    await fs.writeFile(temporary, download.data, { flag: 'wx' });
    await fs.rename(oldPath, backup);
    originalMoved = true;
    await fs.rename(temporary, nextPath);
    replacementInstalled = true;
    delete latestProfile.managedMods[installedFilename];
    latestProfile.managedMods[nextFilename.replace(/\.disabled$/i, '')] = {
      source: managed.source,
      projectId: managed.projectId,
      versionId: String(file.versionId || versionId),
    };
    latestProfile.modFiles = await listProfileFiles(profileId, 'mods', /\.jar(?:\.disabled)?$/i);
    await writeState(latestState);
  } catch (error) {
    if (originalMoved) {
      if (replacementInstalled) await fs.rm(nextPath, { force: true });
      await fs.rename(backup, oldPath);
      originalMoved = false;
    }
    throw error;
  } finally {
    await fs.rm(temporary, { force: true });
  }
  await fs.rm(backup, { force: true });
  log(`Updated ${nextFilename.replace(/\.disabled$/i, '')} in ${latestProfile.name}.`);
  return publicState();
});

ipcMain.handle('profile:asset-add', async (_event, profileId, folder) => {
  if (!['resourcepacks', 'shaderpacks'].includes(folder)) {
    throw new Error('Unsupported profile content folder.');
  }
  const state = await readState();
  if (!state.instances.some((instance) => instance.id === profileId)) {
    throw new Error('Profile was not found.');
  }
  const selection = await dialog.showOpenDialog(mainWindow, {
    title: folder === 'resourcepacks'
      ? uiText(state.settings.language, 'Add resource packs', 'إضافة حزم الموارد')
      : uiText(state.settings.language, 'Add shader packs', 'إضافة حزم الشيدرز'),
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Minecraft pack archives', extensions: ['zip'] }],
  });
  if (selection.canceled || selection.filePaths.length === 0) return publicState();
  const destination = path.join(instanceRoot(profileId), folder);
  await fs.mkdir(destination, { recursive: true });
  for (const source of selection.filePaths) {
    const stat = await fs.stat(source);
    if (!stat.isFile() || stat.size > 500 * 1024 * 1024) {
      throw new Error(`Pack file exceeds the 500 MB limit: ${path.basename(source)}`);
    }
    const filename = await reserveFilename(destination, path.parse(path.basename(source)).name, '.zip');
    await fs.copyFile(source, path.join(destination, filename));
  }
  return publicState();
});

ipcMain.handle('profile:asset-remove', async (_event, profileId, folder, filename) => {
  if (!['resourcepacks', 'shaderpacks'].includes(folder) ||
    typeof filename !== 'string' || path.basename(filename) !== filename ||
    !/\.zip(?:\.disabled)?$/i.test(filename)) {
    throw new Error('Invalid profile pack.');
  }
  const state = await readState();
  if (!state.instances.some((instance) => instance.id === profileId)) {
    throw new Error('Profile was not found.');
  }
  await fs.rm(path.join(instanceRoot(profileId), folder, filename));
  return publicState();
});

ipcMain.handle('profile:asset-toggle', async (_event, profileId, folder, filename) => {
  if (!['resourcepacks', 'shaderpacks'].includes(folder) ||
    typeof filename !== 'string' || path.basename(filename) !== filename ||
    !/\.zip(?:\.disabled)?$/i.test(filename)) {
    throw new Error('Invalid profile pack.');
  }
  const state = await readState();
  if (!state.instances.some((instance) => instance.id === profileId)) {
    throw new Error('Profile was not found.');
  }
  const directory = path.join(instanceRoot(profileId), folder);
  const disabled = /\.zip\.disabled$/i.test(filename);
  const nextFilename = disabled ? filename.slice(0, -'.disabled'.length) : `${filename}.disabled`;
  const currentPath = path.join(directory, filename);
  const nextPath = path.join(directory, nextFilename);
  if (!(await fileExists(currentPath))) throw new Error('The selected profile pack no longer exists.');
  if (await fileExists(nextPath)) throw new Error(`Cannot toggle pack because ${nextFilename} already exists.`);
  await fs.rename(currentPath, nextPath);
  return publicState();
});

async function commitModpackInstall(profile, staging, details) {
  const stagedFiles = [];
  async function collectFiles(directory, relativeDirectory = '') {
    const children = await fs.readdir(directory, { withFileTypes: true });
    for (const child of children) {
      const relative = path.join(relativeDirectory, child.name);
      const absolute = path.join(directory, child.name);
      if (child.isDirectory()) await collectFiles(absolute, relative);
      else if (child.isFile()) stagedFiles.push({ relative, absolute });
    }
  }
  await collectFiles(staging);

  const latestState = await readState();
  const latestProfile = latestState.instances.find((instance) => instance.id === profile.id);
  if (!latestProfile) throw new Error('The selected profile was deleted while the modpack was installing.');
  const root = await ensureInstanceDirectories(profile.id);
  const collisions = [];
  for (const file of stagedFiles) {
    if (await fileExists(path.join(root, file.relative))) collisions.push(file.relative);
  }
  if (collisions.length) {
    const confirmation = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: uiText(latestState.settings.language, 'Replace existing profile files?', 'استبدال ملفات الملف الشخصي الحالية؟'),
      message: uiText(latestState.settings.language, 'Some modpack files already exist in this profile.', 'توجد بعض ملفات الحزمة مسبقًا في هذا الملف.'),
      detail: latestState.settings.language === 'ar'
        ? `${collisions.slice(0, 8).join('\n')}${collisions.length > 8 ? `\n…و ${collisions.length - 8} ملفات أخرى` : ''}\n\nسيتم استبدال الملفات الحالية؛ لن تُمس العوالم ولقطات الشاشة.`
        : `${collisions.slice(0, 8).join('\n')}${collisions.length > 8 ? `\n…and ${collisions.length - 8} more` : ''}\n\nExisting files will be replaced; worlds and screenshots are not included.`,
      buttons: latestState.settings.language === 'ar' ? ['إلغاء', 'استبدال الملفات'] : ['Cancel', 'Replace files'],
      defaultId: 0,
      cancelId: 0,
    });
    if (confirmation.response !== 1) return publicState();
  }
  for (const file of stagedFiles) {
    const destination = path.join(root, file.relative);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.copyFile(file.absolute, destination);
  }
  latestProfile.version = details.minecraftVersion;
  latestProfile.loader = details.loader;
  latestProfile.loaderVersion = details.loaderVersion;
  latestProfile.installedVersion = '';
  latestProfile.modpackName = details.name;
  latestProfile.modpackDescription = details.description;
  const modpackIconPath = path.join(root, 'modpack.png');
  if (details.icon) await fs.writeFile(modpackIconPath, details.icon);
  else await fs.rm(modpackIconPath, { force: true });
  await writeState(latestState);
  log(`Imported modpack "${latestProfile.modpackName}" into ${latestProfile.name}.`);
  return publicState();
}

async function installModpackArchive(state, profile, source) {
  const profileId = profile.id;
  const stat = await fs.stat(source);
  if (!stat.isFile() || stat.size > 1024 * 1024 * 1024) {
    throw new Error('Modpack archive must be a file smaller than 1 GB.');
  }
  const { open, readAllEntries, readEntry } = require('@xmcl/unzip');
  const archive = await open(source, { lazyEntries: true, autoClose: false });
  let index;
  let entries;
  let modpackIcon;
  try {
    entries = await readAllEntries(archive);
    const indexEntry = entries.find((entry) => entry.fileName === 'modrinth.index.json');
    if (!indexEntry || indexEntry.uncompressedSize > 5 * 1024 * 1024) {
      throw new Error('This archive is missing a valid Modrinth index.');
    }
    index = JSON.parse((await readEntry(archive, indexEntry)).toString('utf8'));
    const iconEntry = archiveText(entries, ['icon.png']);
    if (iconEntry && iconEntry.uncompressedSize <= 1024 * 1024) {
      const icon = await readEntry(archive, iconEntry);
      if (icon.length >= 8 && icon.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
        modpackIcon = icon;
      }
    }
  } finally {
    archive.close();
  }
  if (index.formatVersion !== 1 || index.game !== 'minecraft' ||
    !Array.isArray(index.files) || !index.dependencies || index.files.length > 2000) {
    throw new Error('This Modrinth modpack format is unsupported or invalid.');
  }
  const minecraftVersion = index.dependencies.minecraft;
  if (typeof minecraftVersion !== 'string' || !/^\d+\.\d+(?:\.\d+)?$/.test(minecraftVersion)) {
    throw new Error('This modpack does not specify a valid Minecraft release.');
  }
  const loaderDefinitions = [
    ['fabric-loader', 'fabric'],
    ['forge', 'forge'],
    ['neoforge', 'neoforge'],
    ['quilt-loader', 'quilt'],
  ].filter(([dependency]) => index.dependencies[dependency]);
  if (loaderDefinitions.length > 1) throw new Error('This modpack specifies multiple incompatible mod loaders.');
  const [loaderDependency, loader] = loaderDefinitions[0] || ['', 'vanilla'];
  const loaderVersion = loader === 'vanilla' ? '' : index.dependencies[loaderDependency];
  if (loaderVersion && (typeof loaderVersion !== 'string' || !/^[A-Za-z0-9.+_-]{1,60}$/.test(loaderVersion))) {
    throw new Error('This modpack specifies an invalid mod loader version.');
  }
  const downloads = index.files
    .filter((file) => file?.env?.client !== 'unsupported')
    .map((file) => ({ relative: safeModpackPath(file.path), file }));
  if (downloads.some(({ relative }) => relative.startsWith(`mods${path.sep}`)) && loader === 'vanilla') {
    throw new Error('This modpack includes mods but does not specify a client mod loader.');
  }
  const targets = new Set();
  for (const item of downloads) {
    const key = item.relative.toLowerCase();
    if (targets.has(key)) throw new Error(`Modpack contains a duplicate path: ${item.file.path}`);
    targets.add(key);
  }
  const overrideEntries = entries.filter((entry) =>
    !entry.fileName.endsWith('/') &&
    (entry.fileName.startsWith('overrides/') || entry.fileName.startsWith('client-overrides/')));
  const totalOverrideSize = overrideEntries.reduce((sum, entry) => sum + entry.uncompressedSize, 0);
  if (overrideEntries.length > 2000 || totalOverrideSize > 512 * 1024 * 1024) {
    throw new Error('This modpack has too many or too large override files.');
  }
  const overridesByPath = new Map();
  for (const entry of overrideEntries) {
    if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize < 0 ||
      entry.uncompressedSize > 100 * 1024 * 1024) {
      throw new Error(`Modpack override exceeds the 100 MB limit: ${entry.fileName}`);
    }
    const prefix = entry.fileName.startsWith('client-overrides/') ? 'client-overrides/' : 'overrides/';
    const relative = safeModpackPath(entry.fileName.slice(prefix.length));
    const key = relative.toLowerCase();
    if (targets.has(key)) throw new Error(`Modrinth archive contains duplicate paths: ${relative}`);
    const previous = overridesByPath.get(key);
    if (previous) {
      if (prefix === 'client-overrides/' && previous.prefix === 'overrides/') {
        overridesByPath.set(key, { entryName: entry.fileName, relative, prefix });
      } else if (prefix !== 'overrides/' || previous.prefix !== 'client-overrides/') {
        throw new Error(`Modrinth archive contains duplicate paths: ${relative}`);
      }
    } else {
      overridesByPath.set(key, { entryName: entry.fileName, relative, prefix });
    }
  }
  const overrideTargets = Array.from(overridesByPath.values());
  for (const key of overridesByPath.keys()) targets.add(key);
  const totalDownloadSize = downloads.reduce((sum, { file }) => sum + (Number(file.fileSize) || 0), 0);
  if (totalDownloadSize > 2 * 1024 * 1024 * 1024) {
    throw new Error('This modpack exceeds NEXORA Launcher’s safe install size limits.');
  }
  const staging = await fs.mkdtemp(path.join(os.tmpdir(), 'dawn-modpack-'));
  try {
    for (const { relative, file } of downloads) {
      const destination = path.join(staging, relative);
      await downloadModpackFile(file, destination);
    }
    const overridesArchive = await open(source, { lazyEntries: true, autoClose: false });
    try {
      const currentEntries = await readAllEntries(overridesArchive);
      const currentByName = new Map(currentEntries.map((entry) => [entry.fileName, entry]));
      for (const { entryName, relative } of overrideTargets) {
        const entry = currentByName.get(entryName);
        if (!entry) throw new Error(`Modpack override is missing: ${entryName}`);
        const content = await readEntry(overridesArchive, entry);
        if (content.length !== entry.uncompressedSize) {
          throw new Error(`Modpack override size is invalid: ${entryName}`);
        }
        const destination = path.join(staging, relative);
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await fs.writeFile(destination, content, { flag: 'wx' });
      }
    } finally {
      overridesArchive.close();
    }
    return await commitModpackInstall(profile, staging, {
      minecraftVersion,
      loader,
      loaderVersion,
      name: typeof index.name === 'string' ? index.name.slice(0, 80) : path.basename(source, '.mrpack'),
      description: typeof index.summary === 'string' ? index.summary.slice(0, 400) : '',
      icon: modpackIcon,
    });
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

async function downloadCurseForgePackFile(projectId, fileId, apiKey, directory) {
  const endpoint = `https://api.curseforge.com/v1/mods/${projectId}/files/${fileId}`;
  const metadataResponse = await fetch(endpoint, {
    headers: { 'x-api-key': apiKey },
    signal: AbortSignal.timeout(30000),
  });
  if (!metadataResponse.ok) throw new Error(`CurseForge file lookup failed with HTTP ${metadataResponse.status}.`);
  const metadata = await metadataResponse.json();
  const file = metadata?.data;
  const sha1 = file?.hashes?.find((hash) => hash.algo === 1)?.value;
  const reservedName = typeof file?.fileName === 'string' &&
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(path.parse(file.fileName).name);
  if (!file || !Number.isSafeInteger(file.fileLength) || file.fileLength <= 0 ||
    file.fileLength > 200 * 1024 * 1024 || typeof file.downloadUrl !== 'string' ||
    typeof file.fileName !== 'string' || path.basename(file.fileName) !== file.fileName ||
    !file.fileName.toLowerCase().endsWith('.jar') || reservedName ||
    /[<>:"/\\|?*\x00-\x1f]/.test(file.fileName) || /[. ]$/.test(file.fileName) ||
    typeof sha1 !== 'string' || !/^[a-f0-9]{40}$/i.test(sha1)) {
    throw new Error(`CurseForge returned incomplete or unsupported metadata for file ${fileId}.`);
  }
  const url = new URL(file.downloadUrl);
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.forgecdn.net')) {
    throw new Error(`CurseForge returned an untrusted download address for file ${fileId}.`);
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!response.ok) throw new Error(`CurseForge file download failed with HTTP ${response.status}.`);
  const finalUrl = new URL(response.url);
  if (finalUrl.protocol !== 'https:' || !finalUrl.hostname.endsWith('.forgecdn.net')) {
    throw new Error('CurseForge file download redirected away from its trusted CDN.');
  }
  const chunks = [];
  let downloadedBytes = 0;
  for await (const chunk of response.body) {
    downloadedBytes += chunk.length;
    if (downloadedBytes > file.fileLength || downloadedBytes > 200 * 1024 * 1024) {
      throw new Error(`CurseForge file ${fileId} exceeded its declared download size.`);
    }
    chunks.push(Buffer.from(chunk));
  }
  if (downloadedBytes !== file.fileLength) throw new Error(`CurseForge file ${fileId} has an unexpected size.`);
  const data = Buffer.concat(chunks, downloadedBytes);
  if (crypto.createHash('sha1').update(data).digest('hex').toLowerCase() !== sha1.toLowerCase()) {
    throw new Error(`CurseForge SHA-1 verification failed for file ${fileId}.`);
  }
  await fs.mkdir(directory, { recursive: true });
  const filename = await reserveFilename(directory, path.parse(file.fileName).name, path.extname(file.fileName));
  const destination = path.join(directory, filename);
  await fs.writeFile(destination, data, { flag: 'wx' });
  return destination;
}

async function installCurseForgeModpackArchive(profile, source) {
  const state = await readState();
  const apiKey = state.settings.curseForgeApiKey;
  const stat = await fs.stat(source);
  if (!stat.isFile() || stat.size > 1024 * 1024 * 1024) {
    throw new Error('Modpack archive must be a file smaller than 1 GB.');
  }
  const { open, readAllEntries, readEntry } = require('@xmcl/unzip');
  const archive = await open(source, { lazyEntries: true, autoClose: false });
  let manifest;
  let entries;
  let modpackIcon;
  try {
    entries = await readAllEntries(archive);
    const manifestEntry = entries.find((entry) => entry.fileName.toLowerCase() === 'manifest.json');
    if (!manifestEntry || manifestEntry.uncompressedSize > 5 * 1024 * 1024) {
      throw new Error('This ZIP does not contain a valid CurseForge manifest.json.');
    }
    manifest = JSON.parse((await readEntry(archive, manifestEntry)).toString('utf8'));
    const iconEntry = entries.find((entry) => entry.fileName.toLowerCase() === 'icon.png');
    if (iconEntry && iconEntry.uncompressedSize <= 1024 * 1024) {
      const icon = await readEntry(archive, iconEntry);
      if (icon.length >= 8 && icon.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
        modpackIcon = icon;
      }
    }
  } finally {
    archive.close();
  }
  if (!manifest || (manifest.manifestType && manifest.manifestType !== 'minecraftModpack') ||
    !manifest.minecraft || !Array.isArray(manifest.files) || manifest.files.length > 2000) {
    throw new Error('This CurseForge modpack manifest is unsupported or invalid.');
  }
  const minecraftVersion = manifest.minecraft.version;
  if (typeof minecraftVersion !== 'string' || !/^\d+\.\d+(?:\.\d+)?$/.test(minecraftVersion)) {
    throw new Error('This modpack does not specify a valid Minecraft release.');
  }
  const primaryLoader = (manifest.minecraft.modLoaders || []).find((loader) => loader?.primary !== false);
  const loaderDefinition = typeof primaryLoader?.id === 'string'
    ? /^(neoforge|fabric|quilt|forge)-(.+)$/i.exec(primaryLoader.id)
    : null;
  const loader = loaderDefinition ? loaderDefinition[1].toLowerCase() : 'vanilla';
  const loaderVersion = loaderDefinition?.[2] || '';
  if (primaryLoader && !loaderDefinition) throw new Error(`Unsupported CurseForge mod loader: ${primaryLoader.id}.`);
  if (loaderVersion && !/^[A-Za-z0-9.+_-]{1,60}$/.test(loaderVersion)) {
    throw new Error('This modpack specifies an invalid mod loader version.');
  }
  const files = manifest.files
    .filter((file) => file && file.required !== false)
    .map((file) => {
      if (!Number.isSafeInteger(file.projectID) || file.projectID <= 0 ||
        !Number.isSafeInteger(file.fileID) || file.fileID <= 0) {
        throw new Error('This CurseForge manifest contains an invalid project or file ID.');
      }
      return file;
    });
  if (files.length && !apiKey) throw new Error('A CurseForge API key is required to download this modpack’s files.');
  const overridesFolder = manifest.overrides || 'overrides';
  if (typeof overridesFolder !== 'string' || !/^[A-Za-z0-9._ -]{1,60}$/.test(overridesFolder) ||
    overridesFolder === '.' || overridesFolder === '..') {
    throw new Error('This CurseForge manifest has an unsafe overrides folder.');
  }
  const overridePrefix = `${overridesFolder}/`;
  const overrides = entries.filter((entry) =>
    !entry.fileName.endsWith('/') && entry.fileName.startsWith(overridePrefix));
  if (overrides.length > 2000 || overrides.reduce((total, entry) => total + entry.uncompressedSize, 0) > 512 * 1024 * 1024) {
    throw new Error('This modpack has too many or too large override files.');
  }
  const targets = new Set();
  const overrideTargets = overrides.map((entry) => {
    if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize < 0 ||
      entry.uncompressedSize > 100 * 1024 * 1024) {
      throw new Error(`Modpack override exceeds the 100 MB limit: ${entry.fileName}`);
    }
    const relative = safeModpackPath(entry.fileName.slice(overridePrefix.length));
    const key = relative.toLowerCase();
    if (targets.has(key)) throw new Error(`CurseForge archive contains duplicate paths: ${relative}`);
    targets.add(key);
    return { entryName: entry.fileName, relative };
  });

  const staging = await fs.mkdtemp(path.join(os.tmpdir(), 'dawn-curseforge-pack-'));
  try {
    let downloadSize = 0;
    const modsDirectory = path.join(staging, 'mods');
    for (const file of files) {
      const filePath = await downloadCurseForgePackFile(file.projectID, file.fileID, apiKey, modsDirectory);
      downloadSize += (await fs.stat(filePath)).size;
      if (downloadSize > 2 * 1024 * 1024 * 1024) throw new Error('This modpack exceeds NEXORA Launcher’s safe install size limits.');
    }
    const overridesArchive = await open(source, { lazyEntries: true, autoClose: false });
    try {
      const currentEntries = await readAllEntries(overridesArchive);
      const currentByName = new Map(currentEntries.map((entry) => [entry.fileName, entry]));
      for (const { entryName, relative } of overrideTargets) {
        const entry = currentByName.get(entryName);
        if (!entry) throw new Error(`Modpack override is missing: ${entryName}`);
        const content = await readEntry(overridesArchive, entry);
        if (content.length !== entry.uncompressedSize) throw new Error(`Modpack override size is invalid: ${entryName}`);
        const destination = path.join(staging, relative);
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await fs.writeFile(destination, content, { flag: 'wx' });
      }
    } finally {
      overridesArchive.close();
    }
    const containsMods = files.length > 0 || overrideTargets.some(({ relative }) => relative.startsWith(`mods${path.sep}`));
    if (containsMods && loader === 'vanilla') {
      throw new Error('This modpack contains mods but does not specify a client mod loader.');
    }
    return await commitModpackInstall(profile, staging, {
      minecraftVersion,
      loader,
      loaderVersion,
      name: typeof manifest.name === 'string' ? manifest.name.slice(0, 80) : path.basename(source, '.zip'),
      description: typeof manifest.version === 'string' ? `CurseForge ${manifest.version}` : '',
      icon: modpackIcon,
    });
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

ipcMain.handle('profile:modpack-install', async (_event, profileId) => {
  const state = await readState();
  const profile = state.instances.find((instance) => instance.id === profileId);
  if (!profile) throw new Error('Profile was not found.');
  const selection = await dialog.showOpenDialog(mainWindow, {
    title: uiText(state.settings.language, 'Import a modpack', 'استيراد حزمة مودات'),
    properties: ['openFile'],
    filters: [{ name: 'Minecraft modpack archive', extensions: ['mrpack', 'zip'] }],
  });
  if (selection.canceled || !selection.filePaths[0]) return publicState();
  if (path.extname(selection.filePaths[0]).toLowerCase() === '.zip') {
    return installCurseForgeModpackArchive(profile, selection.filePaths[0]);
  }
  return installModpackArchive(state, profile, selection.filePaths[0]);
});

ipcMain.handle('profile:modpack-search', async (_event, profileId, query) => {
  const state = await readState();
  const profile = state.instances.find((instance) => instance.id === profileId);
  if (!profile) throw new Error('Profile was not found.');
  if (typeof query !== 'string' || query.trim().length === 1 || query.trim().length > 80) {
    throw new Error('Enter at least 2 characters to search, or browse popular modpacks.');
  }
  return searchModrinth(profile, query, fetch, 'modpack');
});

ipcMain.handle('profile:modpack-install-project', async (_event, profileId, projectId) => {
  const state = await readState();
  const profile = state.instances.find((instance) => instance.id === profileId);
  if (!profile) throw new Error('Profile was not found.');
  const file = await findModrinthModpackFile(projectId, profile);
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'dawn-modrinth-pack-'));
  const archivePath = path.join(temporaryDirectory, 'pack.mrpack');
  try {
    await downloadModpackArchive(file, archivePath);
    return await installModpackArchive(state, profile, archivePath);
  } finally {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
});

ipcMain.handle('profile:world-install-project', async (_event, profileId, projectId) => {
  if (gameStatus.instanceId === profileId && ['launching', 'running'].includes(gameStatus.status)) {
    throw new Error('Stop Minecraft before installing a world.');
  }
  const state = await readState();
  const profile = state.instances.find((instance) => instance.id === profileId);
  if (!profile) throw new Error('Profile was not found.');
  const targetVersion = profile.version;
  const file = await findCurseForgeWorldArchive(
    projectId,
    targetVersion,
    state.settings.curseForgeApiKey,
  );
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'dawn-world-download-'));
  const archivePath = path.join(temporaryDirectory, 'world.zip');
  try {
    await downloadModpackArchive(file, archivePath);
    const latestState = await readState();
    const latestProfile = latestState.instances.find((instance) => instance.id === profileId);
    if (!latestProfile) throw new Error('The selected profile was deleted while the world was downloading.');
    if (latestProfile.version !== targetVersion) throw new Error('This profile changed while the world was downloading. Search again.');
    if (gameStatus.instanceId === profileId && ['launching', 'running'].includes(gameStatus.status)) {
      throw new Error('Stop Minecraft before installing a world.');
    }
    const savesDirectory = path.join(await ensureInstanceDirectories(profileId), 'saves');
    const folder = await extractWorldArchive(archivePath, savesDirectory, file.name || file.filename.replace(/\.zip$/i, ''));
    log(`Installed world "${folder}" into ${latestProfile.name}.`);
    return publicState();
  } finally {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
});

ipcMain.handle('profile:open-folder', async (_event, profileId, folder) => {
  const state = await readState();
  if (!state.instances.some((instance) => instance.id === profileId)) {
    throw new Error('Profile was not found.');
  }
  if (folder !== 'game' && !INSTANCE_FOLDERS.includes(folder)) {
    throw new Error('Invalid profile folder.');
  }
  const root = await ensureInstanceDirectories(profileId);
  const directory = folder === 'game' ? root : path.join(root, folder);
  const error = await shell.openPath(directory);
  if (error) throw new Error(`Could not open this profile folder: ${error}`);
});

async function fileExists(filename) {
  try {
    await fs.access(filename);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

ipcMain.handle('minecraft:versions', async () => {
  const response = await fetch('https://launchermeta.mojang.com/mc/game/version_manifest_v2.json');
  if (!response.ok) throw new Error(`Minecraft version lookup failed (${response.status}).`);
  const manifest = await response.json();
  return manifest.versions
    .filter((version) => version.type === 'release')
    .map(({ id, type }) => ({ id, type }));
});

ipcMain.handle('loader:versions', async (_event, loader, minecraftVersion) => {
  const { getLoaderArtifactListFor, getForgeVersionList, getQuiltLoaderVersionsByMinecraft } = require('@xmcl/installer');
  if (typeof minecraftVersion !== 'string' || !/^\d+\.\d+(?:\.\d+)?$/.test(minecraftVersion)) {
    throw new Error('Select a valid Minecraft release first.');
  }
  if (loader === 'vanilla') return [];
  if (loader === 'fabric') {
    const versions = await getLoaderArtifactListFor(minecraftVersion);
    return versions.map((item) => item.loader.version);
  }
  if (loader === 'quilt') {
    const versions = await getQuiltLoaderVersionsByMinecraft({ minecraftVersion });
    return versions.map((item) => item.loader.version);
  }
  if (loader === 'forge') {
    const result = await getForgeVersionList({ minecraft: minecraftVersion });
    return result.versions.map((item) => item.version);
  }
  if (loader === 'neoforge') {
    const response = await fetch('https://maven.neoforged.net/releases/net/neoforged/neoforge/maven-metadata.xml');
    if (!response.ok) throw new Error(`NeoForge version lookup failed (${response.status}).`);
    const metadata = await response.text();
    const prefix = minecraftVersion === '1.20.1'
      ? '47.1'
      : minecraftVersion.replace(/^1\./, '');
    const versions = Array.from(metadata.matchAll(/<version>([^<]+)<\/version>/g), (match) => match[1])
      .filter((version) => version.startsWith(`${prefix}.`))
      .reverse();
    return versions;
  }
  throw new Error('Unsupported mod loader.');
});

async function findJavaCandidates() {
  const results = new Set();
  try {
    const lookup = process.platform === 'win32' ? 'where.exe' : 'which';
    const { stdout } = await execFileAsync(lookup, ['java'], { windowsHide: true });
    stdout.split(/\r?\n/).map((item) => item.trim()).filter(Boolean).forEach((item) => results.add(item));
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 1 && error.code !== 'EACCES') throw error;
  }

  const javaHome = process.env.JAVA_HOME;
  const roots = [
    process.platform === 'win32' && process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Java'),
    process.platform === 'win32' && process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Java'),
    process.platform === 'win32' && process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Eclipse Adoptium'),
    process.platform === 'win32' && process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Microsoft'),
    process.platform === 'win32' && process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Zulu'),
    process.platform === 'win32' && process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Amazon Corretto'),
    process.platform === 'win32' && process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'BellSoft'),
    process.platform === 'win32' && process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Oracle'),
    process.platform === 'darwin' && '/Library/Java/JavaVirtualMachines',
    process.platform === 'linux' && '/usr/lib/jvm',
    process.platform === 'linux' && '/usr/java',
  ].filter(Boolean);

  for (const root of roots) {
    try {
      const entries = await fs.readdir(root, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const base = path.join(root, entry.name);
        const candidates = process.platform === 'darwin'
          ? [path.join(base, 'Contents', 'Home', 'bin', 'java')]
          : [path.join(base, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')];
        for (const executable of candidates) {
          try {
            await fs.access(executable);
            results.add(executable);
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
          }
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    }
  }
  if (javaHome) {
    const java = path.join(javaHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
    try {
      await fs.access(java);
      results.add(java);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return Array.from(results);
}

async function readJavaMajor(javaPath) {
  const { stdout, stderr } = await execFileAsync(javaPath, ['-version'], {
    windowsHide: true,
    timeout: 10000,
  });
  return parseJavaMajor(`${stdout}\n${stderr}`);
}

ipcMain.handle('java:scan', async () => {
  const found = [];
  for (const javaPath of await findJavaCandidates()) {
    try {
      const major = await readJavaMajor(javaPath);
      if (major) found.push({ javaPath, major });
    } catch {
      continue;
    }
  }
  return found
    .sort((left, right) => right.major - left.major)
    .map((java) => java.javaPath);
});

function validateProfileInput(input, state, currentId = '') {
  if (!input || typeof input.name !== 'string' || !input.name.trim()) {
    throw new Error('Enter a name for the profile.');
  }
  if (typeof input.version !== 'string' || !/^\d+\.\d+(?:\.\d+)?$/.test(input.version)) {
    throw new Error('Select a valid Minecraft release.');
  }
  if (!['vanilla', 'fabric', 'forge', 'neoforge', 'quilt'].includes(input.loader || 'vanilla')) {
    throw new Error('Select a supported mod loader.');
  }
  const accountId = input.accountId || state.selectedAccountId;
  if (!state.accounts.some((account) => account.id === accountId)) {
    throw new Error('Choose an account for this profile.');
  }
  const loader = input.loader || 'vanilla';
  if (loader !== 'vanilla' && (
    typeof input.loaderVersion !== 'string' ||
    !/^[A-Za-z0-9.+_-]{1,60}$/.test(input.loaderVersion)
  )) {
    throw new Error('Select a mod loader version for this Minecraft release.');
  }
  if (input.javaPath && typeof input.javaPath !== 'string') throw new Error('Invalid Java path.');
  if (input.javaPath && input.javaPath.length > 1024) throw new Error('Java path is too long.');
  const duplicateName = state.instances.some((profile) =>
    profile.id !== currentId && profile.name.toLowerCase() === input.name.trim().toLowerCase());
  if (duplicateName) throw new Error('A profile with that name already exists.');
  return {
    name: input.name.trim().slice(0, 40),
    version: input.version,
    loader,
    loaderVersion: loader === 'vanilla' ? '' : input.loaderVersion.trim(),
    accountId,
    memory: Math.min(16384, Math.max(1024, Number(input.memory) || 4096)),
    javaPath: input.javaPath?.trim() || '',
    skinVariant: input.skinVariant === 'slim' ? 'slim' : 'classic',
  };
}

ipcMain.handle('instance:create', async (_event, input) => {
  const state = await readState();
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const values = validateProfileInput(input, state);
  const instance = {
    id,
    ...values,
    modFiles: [],
    avatarFile: '',
    hasSkin: false,
    installedVersion: '',
    createdAt: new Date().toISOString(),
  };
  await ensureInstanceDirectories(id);
  state.instances.push(instance);
  state.selectedInstanceId = id;
  state.selectedAccountId = instance.accountId;
  await writeState(state);
  return instance;
});

ipcMain.handle('instance:update', async (_event, id, input) => {
  const state = await readState();
  const index = state.instances.findIndex((instance) => instance.id === id);
  if (index < 0) throw new Error('Profile was not found.');
  const current = state.instances[index];
  const values = validateProfileInput(input, state, id);
  const gameChanged = values.version !== current.version ||
    values.loader !== current.loader || values.loaderVersion !== current.loaderVersion;
  state.instances[index] = {
    ...current,
    ...values,
    installedVersion: gameChanged ? '' : current.installedVersion,
  };
  await writeState(state);
  return publicState();
});

ipcMain.handle('instance:duplicate', async (_event, id) => {
  const state = await readState();
  const original = state.instances.find((instance) => instance.id === id);
  if (!original) throw new Error('Profile was not found.');
  const newId = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  let name = `${original.name} (Copy)`.slice(0, 40);
  let copyNumber = 2;
  while (state.instances.some((profile) => profile.name.toLowerCase() === name.toLowerCase())) {
    name = `${original.name} (Copy ${copyNumber++})`.slice(0, 40);
  }
  const destination = instanceRoot(newId);
  await fs.cp(instanceRoot(id), destination, { recursive: true, errorOnExist: true });
  await ensureInstanceDirectories(newId);
  const duplicate = {
    ...original,
    id: newId,
    name,
    installedVersion: original.installedVersion,
    createdAt: new Date().toISOString(),
  };
  state.instances.push(duplicate);
  state.selectedInstanceId = newId;
  state.selectedAccountId = duplicate.accountId;
  await writeState(state);
  return publicState();
});

ipcMain.handle('instance:delete', async (_event, id) => {
  const state = await readState();
  if (!state.instances.some((instance) => instance.id === id)) {
    throw new Error('Instance was not found.');
  }
  await fs.rm(instanceRoot(id), { recursive: true, force: true });
  state.instances = state.instances.filter((instance) => instance.id !== id);
  if (state.selectedInstanceId === id) state.selectedInstanceId = state.instances[0]?.id || '';
  await writeState(state);
});

async function installModLoader(profile, minecraft, runtime, javaPath) {
  const installer = require('@xmcl/installer');
  if (profile.loader === 'vanilla') return profile.version;
  const installOptions = { versionId: '', inheritsFrom: profile.version };

  if (profile.loader === 'fabric') {
    const workflow = installer.createFabricInstallWorkflow({
      minecraftVersion: profile.version,
      version: profile.loaderVersion,
      minecraft,
      side: 'client',
    });
    return installer.executeInstallWorkflow(workflow, runtime);
  }
  if (profile.loader === 'quilt') {
    const workflow = installer.createQuiltInstallWorkflow({
      minecraftVersion: profile.version,
      version: profile.loaderVersion,
      minecraft,
      side: 'client',
    });
    return installer.executeInstallWorkflow(workflow, runtime);
  }

  if (profile.loader === 'neoforge') {
    const installerFile = (await installer.resolveNeoForgedInstallerFile(
      'neoforge',
      profile.loaderVersion,
      minecraft,
      { inheritsFrom: profile.version },
    )).file;
    await installer.executeInstallManifest({
      schemaVersion: 1,
      tasks: [{ id: `${profile.id}:neoforge-installer`, type: 'files', files: [installerFile] }],
    }, runtime);

    const { filterEntries, open, readEntry } = require('@xmcl/unzip');
    const archive = await open(installerFile.path, { lazyEntries: true, autoClose: false });
    let installProfile;
    let versionJson;
    try {
      const [profileEntry, versionEntry] = await filterEntries(archive, ['install_profile.json', 'version.json']);
      if (!profileEntry || !versionEntry) {
        throw new Error('The NeoForge installer is missing its install profile or version metadata.');
      }
      [installProfile, versionJson] = await Promise.all([
        readEntry(archive, profileEntry).then((content) => JSON.parse(content.toString('utf8'))),
        readEntry(archive, versionEntry).then((content) => JSON.parse(content.toString('utf8'))),
      ]);
    } finally {
      archive.close();
    }

    const versionId = versionJson.id || installProfile.version;
    if (!versionId || !Array.isArray(installProfile.libraries)) {
      throw new Error('The NeoForge installer contains invalid profile metadata.');
    }
    versionJson.id = versionId;
    versionJson.inheritsFrom = versionJson.inheritsFrom || profile.version;
    installProfile.minecraft = profile.version;
    installProfile.version = versionId;
    const versionPath = minecraft.getVersionJson(versionId);
    await fs.mkdir(path.dirname(versionPath), { recursive: true });
    await fs.writeFile(versionPath, JSON.stringify(versionJson, null, 2), 'utf8');

    const workflow = installer.createProfileInstallWorkflow({
      id: `${profile.id}:neoforge`,
      profile: installProfile,
      minecraft,
      java: javaPath,
      installOptions: { versionId, inheritsFrom: profile.version },
      side: 'client',
    });
    return installer.executeInstallWorkflow(workflow, runtime);
  }

  let installerFile;
  let artifactVersion;
  if (profile.loader === 'forge') {
    const result = await installer.getForgeVersionList({ minecraft: profile.version });
    const forgeVersion = result.versions.find((item) => item.version === profile.loaderVersion);
    if (!forgeVersion) throw new Error(`Forge ${profile.loaderVersion} is unavailable for Minecraft ${profile.version}.`);
    artifactVersion = installer.resolveForgeArtifactVersion(profile.version, forgeVersion.version);
    installerFile = installer.resolveForgeInstallerFile(
      artifactVersion,
      forgeVersion.installer,
      minecraft,
      { ...installOptions },
    ).file;
  } else {
    throw new Error(`Unsupported mod loader: ${profile.loader}`);
  }

  const id = `${profile.id}-${profile.loader}`;
  const workflow = installer.createModernForgeInstallWorkflow({
    id,
    minecraft,
    minecraftVersion: profile.version,
    installer: installerFile,
    artifactVersion,
    java: javaPath,
    installOptions,
  });
  const result = await installer.executeInstallWorkflow(workflow, runtime);
  return result.version;
}

ipcMain.handle('game:status:get', () => gameStatus);

ipcMain.handle('game:launch', async (_event, instanceId, accountId, serverTarget) => {
  let server;
  if (serverTarget !== undefined) {
    if (!serverTarget || typeof serverTarget !== 'object' || Array.isArray(serverTarget) ||
      typeof serverTarget.host !== 'string' || !Number.isSafeInteger(serverTarget.port)) {
      throw new Error('Choose a valid Minecraft server address.');
    }
    const rawHost = serverTarget.host;
    const address = `${rawHost.includes(':') ? `[${rawHost}]` : rawHost}:${serverTarget.port}`;
    const parsed = parseServerAddress(address);
    if (!parsed || parsed.host.toLowerCase() !== rawHost.toLowerCase() || parsed.port !== serverTarget.port) {
      throw new Error('Choose a valid Minecraft server address.');
    }
    server = { ip: parsed.host, port: parsed.port };
  }
  if (launchInProgress || (gameProcess && gameProcess.exitCode === null && gameProcess.signalCode === null)) {
    throw new Error('A Minecraft process is already running.');
  }
  launchInProgress = true;
  let instance;
  try {
    const state = await readState();
    instance = state.instances.find((item) => item.id === instanceId);
    const selectedAccountId = instance?.accountId || accountId;
    const account = state.accounts.find((item) => item.id === selectedAccountId);
    if (!instance || !account) throw new Error('Select a valid account and instance.');
    if (account.type === 'microsoft' && account.signedOut) {
      throw new Error('Sign in to this Microsoft account again before launching Minecraft.');
    }
    gameStopping = false;
    publishGameStatus('launching', instance.id, `Preparing ${instance.name}…`);
    const root = instanceRoot(instance.id);
    const {
      MinecraftFolder,
      Version,
      launch,
    } = require('@xmcl/core');
    const {
      createDefaultNodeInstallRuntime,
      executeInstallManifest,
      getVersionList,
      resolveAssetMetadataInstallManifest,
      resolveAssetObjectInstallFiles,
      resolveLibraryInstallFiles,
      resolveMinecraftJarInstallFile,
      resolveMinecraftVersionJsonInstallFile,
    } = require('@xmcl/installer');
    const minecraft = MinecraftFolder.from(root);
    const runtime = createDefaultNodeInstallRuntime({ maxConcurrency: 8 });
    const versions = await getVersionList();
    const metadata = versions.versions.find((item) => item.id === instance.version);
    if (!metadata) throw new Error(`Minecraft ${instance.version} is no longer listed as a release.`);

    log(`Preparing Minecraft ${instance.version} for ${account.name}…`);
    log('Downloading Minecraft version metadata…');
    await executeInstallManifest({
      schemaVersion: 1,
      tasks: [{
        id: 'version-metadata',
        type: 'files',
        files: [resolveMinecraftVersionJsonInstallFile(metadata, minecraft)],
      }],
    }, runtime);

    const baseVersion = await Version.parse(minecraft, instance.version);
    const requiredMajor = requiredJavaMajor(baseVersion);
    const javaRuntime = await chooseJavaRuntime(
      instance.javaPath || state.settings.javaPath,
      await findJavaCandidates(),
      requiredMajor,
      readJavaMajor,
    );
    const javaPath = javaRuntime.path;
    log(`Using Java ${javaRuntime.major} at ${javaPath}.`);
    log(`Installing ${instance.loader === 'vanilla' ? 'vanilla Minecraft' : `${instance.loader} ${instance.loaderVersion}`}…`);
    const installedVersion = await installModLoader(
      instance,
      minecraft,
      runtime,
      javaPath,
    );
    if (installedVersion !== instance.installedVersion) {
      const latestState = await readState();
      const latestProfile = latestState.instances.find((item) => item.id === instance.id);
      if (!latestProfile) throw new Error('The selected profile was deleted while Minecraft was installing.');
      if (latestProfile.version !== instance.version || latestProfile.loader !== instance.loader ||
        latestProfile.loaderVersion !== instance.loaderVersion) {
        throw new Error('This profile’s Minecraft version or loader changed while the game was installing. Launch it again to use the updated settings.');
      }
      latestProfile.installedVersion = installedVersion;
      await writeState(latestState);
    }

    const version = await Version.parse(minecraft, installedVersion);
    const installedJavaMajor = requiredJavaMajor(version);
    if (installedJavaMajor > javaRuntime.major) {
      throw new Error(`The selected loader requires Java ${installedJavaMajor}, but Java ${javaRuntime.major} was selected. Choose a newer Java runtime.`);
    }
    const jar = resolveMinecraftJarInstallFile(version);
    const libraries = resolveLibraryInstallFiles(version.libraries, minecraft);
    if (jar) libraries.push(jar);
    log(`Downloading ${libraries.length} Minecraft and loader libraries…`);
    await executeInstallManifest({
      schemaVersion: 1,
      tasks: [{ id: 'minecraft-files', type: 'files', files: libraries }],
    }, runtime);
    const loggingFile = version.logging?.client?.file;
    if (loggingFile) {
      if (!loggingFile.id || !loggingFile.url) throw new Error('Minecraft logging configuration metadata is incomplete.');
      log('Downloading the Minecraft logging configuration…');
      await executeInstallManifest({
        schemaVersion: 1,
        tasks: [{
          id: 'minecraft-logging-config',
          type: 'files',
          files: [{
            path: minecraft.getLogConfig(loggingFile.id),
            urls: [loggingFile.url],
            size: loggingFile.size,
            checksum: loggingFile.sha1 ? { algorithm: 'sha1', value: loggingFile.sha1 } : undefined,
          }],
        }],
      }, runtime);
    }
    log('Downloading asset metadata…');
    await executeInstallManifest(resolveAssetMetadataInstallManifest(version, minecraft), runtime);

    const assets = await resolveAssetObjectInstallFiles(version, minecraft);
    log(`Verifying ${assets.length} game assets…`);
    await executeInstallManifest({
      schemaVersion: 1,
      tasks: [{ id: 'minecraft-assets', type: 'files', files: assets }],
    }, runtime);

    let gameProfile;
    let accessToken;
    let userType;
    if (account.type === 'microsoft') {
      const credentials = await readCredentials();
      const refreshed = await refreshMinecraftProfile(credentials[account.id]);
      if (refreshed.profile.id.toLowerCase() !== account.id.toLowerCase()) {
        throw new Error('The Microsoft account now resolves to a different Minecraft profile. Remove it and sign in again.');
      }
      credentials[account.id] = refreshed.credentials;
      await writeCredentials(credentials);
      if (instance.hasSkin) {
        const skinResult = await uploadSkin(
          refreshed.accessToken,
          profileSkinPath(instance.id, instance.activeSkinFile || 'skin.png'),
          instance.skinVariant || 'classic',
        );
        log(`Applied this profile's ${skinResult.variant || instance.skinVariant} skin to the Microsoft account.`);
      }
      gameProfile = { name: refreshed.profile.name, id: refreshed.profile.id };
      accessToken = refreshed.accessToken;
      userType = 'msa';
    } else {
      if (instance.hasSkin) log('This profile has a custom skin saved, but offline accounts cannot apply Minecraft skins.');
      const uuidBytes = crypto.createHash('md5')
        .update(`OfflinePlayer:${account.name}`)
        .digest();
      uuidBytes[6] = (uuidBytes[6] & 0x0f) | 0x30;
      uuidBytes[8] = (uuidBytes[8] & 0x3f) | 0x80;
      const offlineUuid = uuidBytes.toString('hex');
      gameProfile = {
        name: account.name,
        id: `${offlineUuid.slice(0, 8)}-${offlineUuid.slice(8, 12)}-${offlineUuid.slice(12, 16)}-${offlineUuid.slice(16, 20)}-${offlineUuid.slice(20)}`,
      };
      accessToken = '0';
      userType = 'legacy';
    }

    const latestState = await readState();
    const latestProfile = latestState.instances.find((item) => item.id === instance.id);
    const latestAccount = latestState.accounts.find((item) => item.id === account.id);
    if (!latestProfile || !latestAccount) throw new Error('The profile or linked account was removed while Minecraft was preparing.');
    if (latestProfile.version !== instance.version || latestProfile.loader !== instance.loader ||
      latestProfile.loaderVersion !== instance.loaderVersion || latestProfile.accountId !== instance.accountId ||
      latestProfile.memory !== instance.memory || latestProfile.javaPath !== instance.javaPath ||
      latestProfile.activeSkinFile !== instance.activeSkinFile || latestProfile.skinVariant !== instance.skinVariant ||
      latestAccount.type !== account.type) {
      throw new Error('This profile changed while Minecraft was preparing. Launch it again to use the updated settings.');
    }

    log(`Starting ${instance.version} ${instance.loader === 'vanilla' ? 'vanilla' : instance.loader} as ${gameProfile.name}…`);
    const child = await launch({
      gameProfile,
      accessToken,
      userType,
      gamePath: root,
      resourcePath: root,
      javaPath,
      version: installedVersion,
      minMemory: 1024,
      maxMemory: instance.memory,
      launcherName: 'NEXORA Launcher',
      launcherBrand: 'dawn',
      ...(server ? { server } : {}),
      extraExecOption: { detached: false, windowsHide: true },
    });
    gameProcess = child;
    child.stdout?.on('data', (chunk) => log(String(chunk).trimEnd()));
    child.stderr?.on('data', (chunk) => log(String(chunk).trimEnd()));

    let markSpawned;
    let rejectStartup;
    let hasSpawned = false;
    const spawnStarted = new Promise((resolve, reject) => {
      markSpawned = resolve;
      rejectStartup = reject;
    });
    const onSpawn = () => {
      if (hasSpawned) return;
      hasSpawned = true;
      publishGameStatus('running', instance.id, `${instance.name} is running.`);
      log(`Minecraft is running for profile "${instance.name}".`);
      markSpawned();
    };
    child.once('spawn', onSpawn);
    child.once('error', (error) => {
      log(`Game process error: ${error.message}`);
      if (!hasSpawned) rejectStartup(error);
      publishGameStatus('failed', instance.id, `Minecraft could not start: ${error.message}`);
      if (gameProcess === child) gameProcess = undefined;
    });
    child.once('close', (code, signal) => {
      if (!hasSpawned) rejectStartup(new Error(`Minecraft exited before starting${code === null ? ` (signal ${signal || 'unknown'})` : ` with code ${code}`}.`));
      log(`Minecraft exited with code ${code}${signal ? ` (signal ${signal})` : ''}.`);
      if (gameProcess === child) gameProcess = undefined;
      if (gameStopping || code === 0) {
        publishGameStatus('idle', instance.id, 'Minecraft has closed.');
      } else {
        publishGameStatus('failed', instance.id, `Minecraft exited with code ${code}${signal ? ` (signal ${signal})` : ''}.`);
      }
      gameStopping = false;
    });
    if (child.pid) onSpawn();
    await spawnStarted;
  } catch (error) {
    const message = `Minecraft could not be launched: ${error.message}`;
    log(message);
    publishGameStatus('failed', instance?.id, message);
    throw new Error(message);
  } finally {
    launchInProgress = false;
  }
});

ipcMain.handle('game:stop', async () => {
  if (!gameProcess || gameProcess.exitCode !== null || gameProcess.signalCode !== null) {
    if (launchInProgress) throw new Error('Minecraft is still preparing and cannot be stopped yet.');
    return;
  }
  gameStopping = true;
  gameProcess.kill();
  log('Sent stop signal to Minecraft.');
});

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
