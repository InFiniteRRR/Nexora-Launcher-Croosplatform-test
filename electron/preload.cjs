const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('dawn', {
  getState: () => ipcRenderer.invoke('state:get'),
  saveState: (state) => ipcRenderer.invoke('state:save', state),
  getVersions: () => ipcRenderer.invoke('minecraft:versions'),
  getLoaderVersions: (loader, minecraftVersion) => ipcRenderer.invoke('loader:versions', loader, minecraftVersion),
  scanJava: () => ipcRenderer.invoke('java:scan'),
  createInstance: (input) => ipcRenderer.invoke('instance:create', input),
  updateInstance: (id, input) => ipcRenderer.invoke('instance:update', id, input),
  duplicateInstance: (id) => ipcRenderer.invoke('instance:duplicate', id),
  deleteInstance: (id) => ipcRenderer.invoke('instance:delete', id),
  selectProfileImage: (id, kind) => ipcRenderer.invoke('profile:select-image', id, kind),
  addLauncherSkin: () => ipcRenderer.invoke('launcher:skin-add'),
  removeLauncherSkin: () => ipcRenderer.invoke('launcher:skin-remove'),
  setLauncherSkinVariant: (variant) => ipcRenderer.invoke('launcher:skin-variant', variant),
  selectLauncherBackground: () => ipcRenderer.invoke('launcher:background-select'),
  applyLauncherBackground: (selectionId) => ipcRenderer.invoke('launcher:background-apply', selectionId),
  resetLauncherBackground: () => ipcRenderer.invoke('launcher:background-reset'),
  searchServers: (query, page) => ipcRenderer.invoke('server:search', query, page),
  addProfileSkins: (id) => ipcRenderer.invoke('profile:skin-add', id),
  selectProfileSkin: (id, filename, variant) => ipcRenderer.invoke('profile:skin-select', id, filename, variant),
  removeProfileSkin: (id, filename) => ipcRenderer.invoke('profile:skin-remove', id, filename),
  applyProfileSkin: (id) => ipcRenderer.invoke('profile:skin-apply', id),
  addProfileMods: (id) => ipcRenderer.invoke('profile:mod-add', id),
  replaceProfileMod: (id, filename) => ipcRenderer.invoke('profile:mod-replace', id, filename),
  removeProfileMod: (id, filename) => ipcRenderer.invoke('profile:mod-remove', id, filename),
  addProfileAssets: (id, folder) => ipcRenderer.invoke('profile:asset-add', id, folder),
  removeProfileAsset: (id, folder, filename) => ipcRenderer.invoke('profile:asset-remove', id, folder, filename),
  toggleProfileAsset: (id, folder, filename) => ipcRenderer.invoke('profile:asset-toggle', id, folder, filename),
  installProfileModpack: (id) => ipcRenderer.invoke('profile:modpack-install', id),
  searchProfileModpacks: (id, query) => ipcRenderer.invoke('profile:modpack-search', id, query),
  installProfileModpackProject: (id, projectId) => ipcRenderer.invoke('profile:modpack-install-project', id, projectId),
  searchProfileAssets: (id, folder, query) => ipcRenderer.invoke('profile:asset-search', id, folder, query),
  installProfileAssetProject: (id, folder, projectId) => ipcRenderer.invoke('profile:asset-install', id, folder, projectId),
  getProfileWorlds: (id) => ipcRenderer.invoke('profile:worlds:get', id),
  installProfileDatapackProject: (id, worldFolder, projectId) =>
    ipcRenderer.invoke('profile:datapack-install-project', id, worldFolder, projectId),
  installProfileWorldProject: (id, projectId) => ipcRenderer.invoke('profile:world-install-project', id, projectId),
  openProfileFolder: (id, folder) => ipcRenderer.invoke('profile:open-folder', id, folder),
  signInMicrosoft: () => ipcRenderer.invoke('account:microsoft-login'),
  signOutAccount: (id) => ipcRenderer.invoke('account:signout', id),
  removeAccount: (id) => ipcRenderer.invoke('account:remove', id),
  launch: (instanceId, accountId, server) => ipcRenderer.invoke('game:launch', instanceId, accountId, server),
  getGameStatus: () => ipcRenderer.invoke('game:status:get'),
  stopGame: () => ipcRenderer.invoke('game:stop'),
  searchProfileMods: (id, source, query, projectType) => ipcRenderer.invoke('profile:mod-search', id, source, query, projectType),
  installProfileMod: (id, source, projectId) => ipcRenderer.invoke('profile:mod-install', id, source, projectId),
  getProfileModVersions: (id, filename) => ipcRenderer.invoke('profile:mod-versions', id, filename),
  installProfileModVersion: (id, filename, versionId) => ipcRenderer.invoke('profile:mod-version-install', id, filename, versionId),
  toggleProfileMod: (id, filename) => ipcRenderer.invoke('profile:mod-toggle', id, filename),
  onLog: (callback) => {
    const listener = (_event, line) => callback(line);
    ipcRenderer.on('launcher:log', listener);
    return () => ipcRenderer.removeListener('launcher:log', listener);
  },
  onGameStatus: (callback) => {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on('launcher:game-status', listener);
    return () => ipcRenderer.removeListener('launcher:game-status', listener);
  },
});
