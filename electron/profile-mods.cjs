const crypto = require('node:crypto');
const fs = require('node:fs');
const fsPromises = require('node:fs/promises');
const path = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const MODRINTH_API = 'https://api.modrinth.com/v2';
const CURSEFORGE_API = 'https://api.curseforge.com/v1';
const MAX_MOD_SIZE = 200 * 1024 * 1024;
const MAX_PROFILE_ASSET_SIZE = 500 * 1024 * 1024;
const CURSEFORGE_LOADERS = { forge: 1, fabric: 4, quilt: 5, neoforge: 6 };

function assertModFilename(filename) {
  if (typeof filename !== 'string' || path.basename(filename) !== filename ||
    /[<>:"/\\|?*\x00-\x1f]/.test(filename) || !/\.jar(?:\.disabled)?$/i.test(filename)) {
    throw new Error('Invalid mod file.');
  }
  const stem = filename.replace(/\.jar(?:\.disabled)?$/i, '');
  if (!stem || /[. ]$/.test(stem) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem)) {
    throw new Error('Invalid mod file.');
  }
  return filename;
}

function modFilename(filename) {
  let stem = path.basename(String(filename || 'mod.jar'), '.jar')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 120);
  if (!stem || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem)) stem = `mod-${stem || 'file'}`;
  return `${stem}.jar`;
}

async function requestJson(fetchImpl, url, headers = {}) {
  const response = await fetchImpl(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'NEXORA-Launcher/1.1.0-beta.1', ...headers },
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300);
    throw new Error(`Mod service request failed (${response.status})${detail ? `: ${detail}` : '.'}`);
  }
  return response.json();
}

function modrinthFacets(profile) {
  const facets = [['project_type:mod'], [`versions:${profile.version}`]];
  if (profile.loader !== 'vanilla') facets.push([`categories:${profile.loader}`]);
  return JSON.stringify(facets);
}

async function searchModrinth(profile, query, fetchImpl = fetch, projectType = 'mod') {
  if (!['mod', 'modpack', 'resourcepack', 'shader', 'datapack'].includes(projectType)) {
    throw new Error('Unsupported Modrinth project type.');
  }
  if (projectType === 'mod' && profile.loader === 'vanilla') {
    throw new Error('Choose Fabric, Forge, NeoForge, or Quilt for this profile before searching for mods.');
  }
  if (typeof query !== 'string' || query.trim().length > 80 ||
    (query.trim().length === 1)) {
    throw new Error('Enter at least 2 characters to search, or browse popular content.');
  }
  const url = new URL(`${MODRINTH_API}/search`);
  if (query.trim()) url.searchParams.set('query', query.trim());
  url.searchParams.set('limit', '20');
  const projectTypes = { mod: 'mod', modpack: 'modpack', resourcepack: 'resourcepack', shader: 'shader' };
  const facets = projectType === 'mod'
    ? modrinthFacets(profile)
    : projectType === 'datapack'
      ? JSON.stringify([['all_project_types:datapack'], [`versions:${profile.version}`]])
      : JSON.stringify([[`project_type:${projectTypes[projectType]}`], [`versions:${profile.version}`]]);
  url.searchParams.set('facets', facets);
  if (!query.trim()) url.searchParams.set('index', 'downloads');
  const result = await requestJson(fetchImpl, url);
  if (!Array.isArray(result.hits)) throw new Error('Modrinth returned an invalid search response.');
  const hits = projectType === 'datapack'
    ? result.hits.filter((hit) => Array.isArray(hit.categories) && hit.categories.includes('datapack'))
    : result.hits;
  return hits.map((hit) => ({
    id: String(hit.project_id),
    title: String(hit.title || hit.slug || 'Unnamed mod'),
    description: String(hit.description || ''),
    author: String(hit.author || ''),
    downloads: Number(hit.downloads) || 0,
    iconUrl: typeof hit.icon_url === 'string' ? hit.icon_url : '',
    source: 'modrinth',
    projectType,
  }));
}

async function findModrinthAssetFile(projectId, profile, projectType, fetchImpl = fetch) {
  if (!['resourcepack', 'shader', 'datapack'].includes(projectType)) {
    throw new Error('Unsupported profile asset type.');
  }
  if (typeof projectId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(projectId)) {
    throw new Error('Invalid Modrinth project ID.');
  }
  const project = await requestJson(fetchImpl, `${MODRINTH_API}/project/${encodeURIComponent(projectId)}`);
  const isDatapackProject = projectType === 'datapack' &&
    project.project_type === 'mod' && Array.isArray(project.categories) && project.categories.includes('datapack');
  if (project.project_type !== projectType && !isDatapackProject) {
    throw new Error('The selected Modrinth project does not match this content type.');
  }
  const url = new URL(`${MODRINTH_API}/project/${encodeURIComponent(projectId)}/version`);
  url.searchParams.set('game_versions', JSON.stringify([profile.version]));
  const versions = await requestJson(fetchImpl, url);
  if (!Array.isArray(versions)) throw new Error('Modrinth returned an invalid version list.');
  for (const version of versions) {
    if (!Array.isArray(version.game_versions) || !version.game_versions.includes(profile.version)) continue;
    if (projectType === 'datapack' && (!Array.isArray(version.loaders) || !version.loaders.includes('datapack'))) continue;
    const files = Array.isArray(version.files) ? version.files : [];
    const selected = files.find((file) => file.primary && /\.zip$/i.test(file.filename)) ||
      files.find((file) => /\.zip$/i.test(file.filename));
    if (selected) {
      return {
        versionId: String(version.id || ''),
        filename: selected.filename,
        url: selected.url,
        size: selected.size,
        hashes: selected.hashes,
        version: String(version.version_number || version.name || ''),
        source: 'modrinth',
      };
    }
  }
  const contentName = projectType === 'shader' ? 'shader' : projectType === 'datapack' ? 'datapack' : 'resource pack';
  throw new Error(`No compatible ${contentName} ZIP is available for Minecraft ${profile.version}.`);
}

async function findModrinthFile(projectId, profile, fetchImpl = fetch, versionId) {
  if (typeof projectId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(projectId)) {
    throw new Error('Invalid Modrinth project ID.');
  }
  if (profile.loader === 'vanilla') throw new Error('A mod loader is required to install mods.');
  const url = new URL(`${MODRINTH_API}/project/${encodeURIComponent(projectId)}/version`);
  url.searchParams.set('game_versions', JSON.stringify([profile.version]));
  url.searchParams.set('loaders', JSON.stringify([profile.loader]));
  const versions = await requestJson(fetchImpl, url);
  if (!Array.isArray(versions)) throw new Error('Modrinth returned an invalid version list.');
  const compatibleVersions = versions.filter((version) =>
    Array.isArray(version.game_versions) && version.game_versions.includes(profile.version) &&
    Array.isArray(version.loaders) && version.loaders.includes(profile.loader) &&
    (versionId === undefined || version.id === versionId));
  for (const version of compatibleVersions) {
    const files = Array.isArray(version.files) ? version.files : [];
    const selected = files.find((file) => file.primary) || files[0];
    if (selected) {
      return {
        versionId: String(version.id || ''),
        filename: selected.filename,
        url: selected.url,
        size: selected.size,
        hashes: selected.hashes,
        version: String(version.version_number || version.name || ''),
        source: 'modrinth',
      };
    }
  }
  throw new Error(`No compatible Modrinth file is available for Minecraft ${profile.version} with ${profile.loader}.`);
}

async function findModrinthVersions(projectId, profile, fetchImpl = fetch) {
  if (typeof projectId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(projectId)) {
    throw new Error('Invalid Modrinth project ID.');
  }
  if (profile.loader === 'vanilla') throw new Error('A mod loader is required to manage mod versions.');
  const url = new URL(`${MODRINTH_API}/project/${encodeURIComponent(projectId)}/version`);
  url.searchParams.set('game_versions', JSON.stringify([profile.version]));
  url.searchParams.set('loaders', JSON.stringify([profile.loader]));
  const versions = await requestJson(fetchImpl, url);
  if (!Array.isArray(versions)) throw new Error('Modrinth returned an invalid version list.');
  return versions
    .filter((version) =>
      Array.isArray(version.game_versions) && version.game_versions.includes(profile.version) &&
      Array.isArray(version.loaders) && version.loaders.includes(profile.loader))
    .flatMap((version) => {
      const files = Array.isArray(version.files) ? version.files : [];
      const selected = files.find((file) => file.primary) || files[0];
      return selected && typeof version.id === 'string' ? [{
        id: version.id,
        version: String(version.version_number || version.name || version.id),
        filename: selected.filename,
      }] : [];
    });
}

async function findModrinthModpackFile(projectId, profile, fetchImpl = fetch) {
  if (typeof projectId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(projectId)) {
    throw new Error('Invalid Modrinth project ID.');
  }
  const url = new URL(`${MODRINTH_API}/project/${encodeURIComponent(projectId)}/version`);
  url.searchParams.set('game_versions', JSON.stringify([profile.version]));
  const versions = await requestJson(fetchImpl, url);
  if (!Array.isArray(versions)) throw new Error('Modrinth returned an invalid version list.');
  for (const version of versions) {
    if (!Array.isArray(version.game_versions) || !version.game_versions.includes(profile.version)) continue;
    const files = Array.isArray(version.files) ? version.files : [];
    const selected = files.find((file) => file.primary && /\.mrpack$/i.test(file.filename)) ||
      files.find((file) => /\.mrpack$/i.test(file.filename));
    if (selected) {
      return {
        filename: selected.filename,
        url: selected.url,
        size: selected.size,
        hashes: selected.hashes,
        version: String(version.version_number || version.name || ''),
        source: 'modrinth',
      };
    }
  }
  throw new Error(`No compatible Modrinth modpack file is available for Minecraft ${profile.version}.`);
}

function curseForgeLoaderId(loader) {
  if (loader === 'vanilla') return undefined;
  const id = CURSEFORGE_LOADERS[loader];
  if (!id) throw new Error('CurseForge does not support this mod loader.');
  return id;
}

function curseForgeHeaders(apiKey) {
  if (typeof apiKey !== 'string' || !apiKey.trim()) {
    throw new Error('Add a CurseForge API key in Settings to search CurseForge.');
  }
  return { 'x-api-key': apiKey.trim() };
}

async function searchCurseForge(profile, query, apiKey, fetchImpl = fetch) {
  if (profile.loader === 'vanilla') throw new Error('Choose a mod loader for this profile before searching for mods.');
  const url = new URL(`${CURSEFORGE_API}/mods/search`);
  url.searchParams.set('gameId', '432');
  url.searchParams.set('classId', '6');
  url.searchParams.set('searchFilter', query.trim());
  url.searchParams.set('gameVersion', profile.version);
  url.searchParams.set('modLoaderType', String(curseForgeLoaderId(profile.loader)));
  url.searchParams.set('pageSize', '20');
  const result = await requestJson(fetchImpl, url, curseForgeHeaders(apiKey));
  if (!Array.isArray(result.data)) throw new Error('CurseForge returned an invalid search response.');
  return result.data.map((mod) => ({
    id: String(mod.id),
    title: String(mod.name || 'Unnamed mod'),
    description: String(mod.summary || ''),
    author: Array.isArray(mod.authors) ? mod.authors.map((author) => author.name).filter(Boolean).join(', ') : '',
    downloads: Number(mod.downloadCount) || 0,
    iconUrl: typeof mod.logo?.url === 'string' ? mod.logo.url : '',
    source: 'curseforge',
    projectType: 'mod',
  }));
}

async function searchCurseForgeWorlds(profile, query, apiKey, fetchImpl = fetch) {
  if (typeof query !== 'string' || query.trim().length < 2 || query.trim().length > 80) {
    throw new Error('Enter between 2 and 80 characters to search for worlds.');
  }
  const url = new URL(`${CURSEFORGE_API}/mods/search`);
  url.searchParams.set('gameId', '432');
  url.searchParams.set('classId', '17');
  url.searchParams.set('searchFilter', query.trim());
  url.searchParams.set('gameVersion', profile.version);
  url.searchParams.set('pageSize', '20');
  const result = await requestJson(fetchImpl, url, curseForgeHeaders(apiKey));
  if (!Array.isArray(result.data)) throw new Error('CurseForge returned an invalid world search response.');
  return result.data.map((project) => ({
    id: String(project.id),
    title: String(project.name || 'Unnamed world'),
    description: String(project.summary || ''),
    author: Array.isArray(project.authors) ? project.authors.map((author) => author.name).filter(Boolean).join(', ') : '',
    downloads: Number(project.downloadCount) || 0,
    iconUrl: typeof project.logo?.url === 'string' ? project.logo.url : '',
    source: 'curseforge',
    projectType: 'world',
  }));
}

async function findCurseForgeWorldArchive(projectId, minecraftVersion, apiKey, fetchImpl = fetch) {
  if (!/^\d{1,20}$/.test(String(projectId))) throw new Error('Invalid CurseForge world project ID.');
  const headers = curseForgeHeaders(apiKey);
  const projectResult = await requestJson(fetchImpl, `${CURSEFORGE_API}/mods/${projectId}`, headers);
  if (projectResult.data?.classId !== 17) throw new Error('The selected CurseForge project is not a Minecraft world.');
  const url = new URL(`${CURSEFORGE_API}/mods/${projectId}/files`);
  url.searchParams.set('gameVersion', minecraftVersion);
  url.searchParams.set('pageSize', '50');
  url.searchParams.set('index', '0');
  const result = await requestJson(fetchImpl, url, headers);
  if (!Array.isArray(result.data)) throw new Error('CurseForge returned an invalid world file list.');
  const file = result.data.find((item) =>
    Array.isArray(item.gameVersions) && item.gameVersions.includes(minecraftVersion) &&
    typeof item.fileName === 'string' && /\.zip$/i.test(item.fileName));
  if (!file) throw new Error(`No compatible world archive is available for Minecraft ${minecraftVersion}.`);
  let downloadUrl = file.downloadUrl;
  if (!downloadUrl) {
    const downloadResult = await requestJson(
      fetchImpl,
      `${CURSEFORGE_API}/mods/${projectId}/files/${file.id}/download-url`,
      headers,
    );
    downloadUrl = downloadResult.data;
  }
  const sha1 = Array.isArray(file.hashes) && file.hashes.find((hash) => hash.algo === 1);
  if (!sha1 || typeof sha1.value !== 'string') {
    throw new Error('CurseForge did not provide a checksum for this world archive.');
  }
  return {
    name: String(projectResult.data.name || ''),
    filename: file.fileName,
    url: downloadUrl,
    size: file.fileLength,
    hashes: { sha1: sha1.value },
    source: 'curseforge',
  };
}

async function findCurseForgeFile(projectId, profile, apiKey, fetchImpl = fetch, versionId) {
  if (!/^\d{1,20}$/.test(String(projectId))) throw new Error('Invalid CurseForge project ID.');
  if (profile.loader === 'vanilla') throw new Error('A mod loader is required to install mods.');
  const headers = curseForgeHeaders(apiKey);
  const loaderId = curseForgeLoaderId(profile.loader);
  const url = new URL(`${CURSEFORGE_API}/mods/${projectId}/files`);
  url.searchParams.set('gameVersion', profile.version);
  url.searchParams.set('modLoaderType', String(loaderId));
  url.searchParams.set('pageSize', '50');
  url.searchParams.set('index', '0');
  const result = await requestJson(fetchImpl, url, headers);
  const files = Array.isArray(result.data) ? result.data : [];
  const file = files.find((item) =>
    Array.isArray(item.gameVersions) &&
    item.gameVersions.includes(profile.version) &&
    (item.modLoaderType === undefined || item.modLoaderType === loaderId) &&
    (versionId === undefined || String(item.id) === String(versionId)));
  if (!file) throw new Error(`No compatible CurseForge file is available for Minecraft ${profile.version} with ${profile.loader}.`);
  let downloadUrl = file.downloadUrl;
  if (!downloadUrl) {
    const downloadResult = await requestJson(
      fetchImpl,
      `${CURSEFORGE_API}/mods/${projectId}/files/${file.id}/download-url`,
      headers,
    );
    downloadUrl = downloadResult.data;
  }
  const sha1 = Array.isArray(file.hashes) && file.hashes.find((hash) => hash.algo === 1);
  const md5 = Array.isArray(file.hashes) && file.hashes.find((hash) => hash.algo === 2);
  return {
    versionId: String(file.id),
    filename: file.fileName,
    url: downloadUrl,
    size: file.fileLength,
    hashes: sha1 ? { sha1: sha1.value } : md5 ? { md5: md5.value } : {},
    version: String(file.displayName || file.fileName || ''),
    source: 'curseforge',
  };
}

async function findCurseForgeVersions(projectId, profile, apiKey, fetchImpl = fetch) {
  if (!/^\d{1,20}$/.test(String(projectId))) throw new Error('Invalid CurseForge project ID.');
  if (profile.loader === 'vanilla') throw new Error('A mod loader is required to manage mod versions.');
  const url = new URL(`${CURSEFORGE_API}/mods/${projectId}/files`);
  url.searchParams.set('gameVersion', profile.version);
  url.searchParams.set('modLoaderType', String(curseForgeLoaderId(profile.loader)));
  url.searchParams.set('pageSize', '50');
  url.searchParams.set('index', '0');
  const result = await requestJson(fetchImpl, url, curseForgeHeaders(apiKey));
  if (!Array.isArray(result.data)) throw new Error('CurseForge returned an invalid version list.');
  const loaderId = curseForgeLoaderId(profile.loader);
  return result.data
    .filter((file) =>
      Array.isArray(file.gameVersions) && file.gameVersions.includes(profile.version) &&
      (file.modLoaderType === undefined || file.modLoaderType === loaderId) &&
      Number.isSafeInteger(file.id))
    .map((file) => ({
      id: String(file.id),
      version: String(file.displayName || file.fileName || file.id),
      filename: String(file.fileName || ''),
    }));
}

function trustedDownloadHost(hostname, source) {
  if (source === 'modrinth') return hostname === 'cdn.modrinth.com' || hostname.endsWith('.modrinth.com');
  if (source === 'curseforge') return hostname.endsWith('.forgecdn.net') || hostname.endsWith('.curseforge.com');
  return false;
}

async function downloadModFile(file, fetchImpl = fetch) {
  const url = new URL(file.url);
  if (url.protocol !== 'https:' || url.username || url.password || !trustedDownloadHost(url.hostname, file.source)) {
    throw new Error('The mod service returned an untrusted download URL.');
  }
  if (typeof file.filename !== 'string' || !Number.isSafeInteger(file.size) ||
    file.size < 0 || file.size > MAX_MOD_SIZE) {
    throw new Error('The mod service returned invalid file metadata or a file larger than 200 MB.');
  }
  const hashEntry = file.hashes?.sha1 || file.hashes?.sha512 || file.hashes?.md5;
  const algorithm = file.hashes?.sha1 ? 'sha1' : file.hashes?.sha512 ? 'sha512' : file.hashes?.md5 ? 'md5' : '';
  if (!algorithm || typeof hashEntry !== 'string' || !/^[a-f0-9]+$/i.test(hashEntry)) {
    throw new Error('The mod service did not provide a supported file checksum.');
  }
  const response = await fetchImpl(url, {
    headers: { 'User-Agent': 'NEXORA-Launcher/1.1.0-beta.1' },
    signal: AbortSignal.timeout(120000),
  });
  if (!response.ok) throw new Error(`Mod download failed (${response.status}).`);
  const finalUrl = new URL(response.url);
  if (finalUrl.protocol !== 'https:' || !trustedDownloadHost(finalUrl.hostname, file.source)) {
    throw new Error('The mod download redirected to an untrusted address.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > file.size || size > MAX_MOD_SIZE) throw new Error('Downloaded mod exceeded its declared file size.');
    chunks.push(Buffer.from(chunk));
  }
  if (size !== file.size) throw new Error('Downloaded mod size did not match the service metadata.');
  const data = Buffer.concat(chunks, size);
  const digest = crypto.createHash(algorithm).update(data).digest('hex');
  if (digest.toLowerCase() !== hashEntry.toLowerCase()) throw new Error(`Downloaded mod failed ${algorithm.toUpperCase()} verification.`);
  return { filename: modFilename(file.filename), data, version: file.version };
}

function profileAssetFilename(filename) {
  if (typeof filename !== 'string' || !/\.zip$/i.test(filename)) {
    throw new Error('The content service returned a non-ZIP profile asset.');
  }
  const basename = path.basename(filename.replace(/\\/g, '/'));
  let stem = path.parse(basename).name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 120);
  if (!stem || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem)) stem = `pack-${stem || 'file'}`;
  return `${stem}.zip`;
}

async function downloadProfileAsset(file, destination, fetchImpl = fetch) {
  let url;
  try {
    url = new URL(file.url);
  } catch {
    throw new Error('The profile asset service returned an invalid download URL.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || !trustedDownloadHost(url.hostname, file.source)) {
    throw new Error('The profile asset service returned an untrusted download URL.');
  }
  if (!Number.isSafeInteger(file.size) || file.size < 1 || file.size > MAX_PROFILE_ASSET_SIZE) {
    throw new Error('The profile asset service returned an invalid size or a file larger than 500 MB.');
  }
  profileAssetFilename(file.filename);
  const algorithm = file.hashes?.sha1 ? 'sha1' : file.hashes?.sha512 ? 'sha512' : '';
  const hashEntry = file.hashes?.[algorithm];
  if (!algorithm || typeof hashEntry !== 'string' ||
    (algorithm === 'sha1' ? !/^[a-f0-9]{40}$/i.test(hashEntry) : !/^[a-f0-9]{128}$/i.test(hashEntry))) {
    throw new Error('The profile asset service did not provide a supported file checksum.');
  }
  const response = await fetchImpl(url, {
    headers: { 'User-Agent': 'NEXORA-Launcher/1.1.0-beta.1' },
    signal: AbortSignal.timeout(120000),
  });
  if (!response.ok) throw new Error(`Profile asset download failed (${response.status}).`);
  let finalUrl;
  try {
    finalUrl = new URL(response.url);
  } catch {
    throw new Error('The profile asset download returned an invalid final URL.');
  }
  if (finalUrl.protocol !== 'https:' || !trustedDownloadHost(finalUrl.hostname, file.source)) {
    throw new Error('The profile asset download redirected to an untrusted address.');
  }
  const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
  const digest = crypto.createHash(algorithm);
  let size = 0;
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length;
      if (size > file.size || size > MAX_PROFILE_ASSET_SIZE) {
        callback(new Error('Downloaded profile asset exceeded its declared file size.'));
        return;
      }
      digest.update(chunk);
      callback(null, chunk);
    },
  });
  try {
    const readable = response.body?.getReader ? Readable.fromWeb(response.body) : response.body;
    if (!readable) throw new Error('Profile asset download returned an empty response body.');
    await pipeline(readable, limiter, fs.createWriteStream(temporary, { flags: 'wx' }));
    if (size !== file.size) throw new Error('Downloaded profile asset size did not match the service metadata.');
    if (digest.digest('hex').toLowerCase() !== hashEntry.toLowerCase()) {
      throw new Error(`Downloaded profile asset failed ${algorithm.toUpperCase()} verification.`);
    }
    await fsPromises.rename(temporary, destination);
  } catch (error) {
    await fsPromises.rm(temporary, { force: true });
    throw error;
  }
}

async function downloadModpackArchive(file, destination, fetchImpl = fetch) {
  const url = new URL(file.url);
  if (url.protocol !== 'https:' || url.username || url.password || !trustedDownloadHost(url.hostname, file.source)) {
    throw new Error('The modpack service returned an untrusted download URL.');
  }
  if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > 1024 * 1024 * 1024) {
    throw new Error('The modpack service returned an invalid size or a file larger than 1 GB.');
  }
  const hashEntry = file.hashes?.sha1 || file.hashes?.sha512;
  const algorithm = file.hashes?.sha1 ? 'sha1' : file.hashes?.sha512 ? 'sha512' : '';
  if (!algorithm || typeof hashEntry !== 'string' || !/^[a-f0-9]+$/i.test(hashEntry)) {
    throw new Error('The modpack service did not provide a supported file checksum.');
  }
  const response = await fetchImpl(url, {
    headers: { 'User-Agent': 'NEXORA-Launcher/1.1.0-beta.1' },
    signal: AbortSignal.timeout(120000),
  });
  if (!response.ok) throw new Error(`Modpack download failed (${response.status}).`);
  const finalUrl = new URL(response.url);
  if (finalUrl.protocol !== 'https:' || !trustedDownloadHost(finalUrl.hostname, file.source)) {
    throw new Error('The modpack download redirected to an untrusted address.');
  }
  const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
  const digest = crypto.createHash(algorithm);
  let size = 0;
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length;
      if (size > file.size || size > 1024 * 1024 * 1024) {
        callback(new Error('Downloaded modpack exceeded its declared file size.'));
        return;
      }
      digest.update(chunk);
      callback(null, chunk);
    },
  });
  try {
    const readable = response.body?.getReader ? Readable.fromWeb(response.body) : response.body;
    if (!readable) throw new Error('Modpack download returned an empty response body.');
    await pipeline(readable, limiter, fs.createWriteStream(temporary, { flags: 'wx' }));
    if (size !== file.size) throw new Error('Downloaded modpack size did not match the service metadata.');
    if (digest.digest('hex').toLowerCase() !== hashEntry.toLowerCase()) {
      throw new Error(`Downloaded modpack failed ${algorithm.toUpperCase()} verification.`);
    }
    await fsPromises.rename(temporary, destination);
  } catch (error) {
    await fsPromises.rm(temporary, { force: true });
    throw error;
  }
}

module.exports = {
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
};
