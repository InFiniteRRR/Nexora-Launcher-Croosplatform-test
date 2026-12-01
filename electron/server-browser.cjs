const net = require('node:net');

const SERVER_DIRECTORY_API = 'https://api.crafty.gg/api/v2/servers';

function parseServerAddress(address) {
  if (typeof address !== 'string' || address.length > 255) return undefined;
  const value = address.trim();
  let host;
  let port = 25565;
  const bracketedIpv6 = value.match(/^\[([0-9a-f:]+)\](?::(\d{1,5}))?$/i);
  if (bracketedIpv6) {
    host = bracketedIpv6[1];
    if (net.isIP(host) !== 6) return undefined;
    if (bracketedIpv6[2]) port = Number(bracketedIpv6[2]);
  } else {
    const colonCount = (value.match(/:/g) || []).length;
    if (colonCount > 1) {
      if (net.isIP(value) !== 6) return undefined;
      host = value;
    } else {
      const match = value.match(/^([a-z0-9.-]+)(?::(\d{1,5}))?$/i);
      if (!match) return undefined;
      host = match[1];
      if (match[2]) port = Number(match[2]);
      if (host.length > 253 || host.startsWith('.') || host.endsWith('.') || host.includes('..')) return undefined;
    }
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return { host, port };
}

function imageSource(value) {
  if (typeof value !== 'string' || value.length > 1024 * 1024) return '';
  if (/^https:\/\/[a-z0-9.-]+(?:\/|$)/i.test(value)) return value;
  if (/^data:image\/(?:png|jpeg|webp);base64,[a-z0-9+/]+=*$/i.test(value)) return value;
  return '';
}

async function searchMinecraftServers(query = '', page = 1, fetchImpl = fetch) {
  if (typeof query !== 'string' || query.trim().length > 80) {
    throw new Error('Search for servers with a name, address, or tag.');
  }
  if (!Number.isSafeInteger(page) || page < 1 || page > 10000) {
    throw new Error('Choose a valid server results page.');
  }
  const url = new URL(SERVER_DIRECTORY_API);
  if (query.trim()) url.searchParams.set('search', query.trim());
  url.searchParams.set('limit', '20');
  url.searchParams.set('page', String(page));
  const response = await fetchImpl(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'NEXORA-Launcher/1.1.0-beta.1' },
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`Server directory request failed (${response.status}).`);
  const result = await response.json();
  if (!result?.success || !Array.isArray(result.data) || !result.meta ||
    !Number.isSafeInteger(result.meta.total) || !Number.isSafeInteger(result.meta.last_page)) {
    throw new Error('The server directory returned an invalid response.');
  }
  const servers = result.data.flatMap((server) => {
    const address = parseServerAddress(server.java_ip || server.ip || server.domain);
    if (!address || typeof server.id !== 'string' || typeof server.name !== 'string') return [];
    const onlinePlayers = Number(server.players_online);
    const maximumPlayers = Number(server.players_max);
    const status = String(server.status || '').toLowerCase();
    return [{
      id: server.id.slice(0, 100),
      name: server.name.slice(0, 100),
      address: `${address.host.includes(':') ? `[${address.host}]` : address.host}${address.port === 25565 ? '' : `:${address.port}`}`,
      host: address.host,
      port: address.port,
      description: typeof server.desc_short === 'string' ? server.desc_short.slice(0, 320) : '',
      iconUrl: imageSource(server.img),
      playersOnline: Number.isSafeInteger(onlinePlayers) && onlinePlayers >= 0 ? onlinePlayers : 0,
      playersMax: Number.isSafeInteger(maximumPlayers) && maximumPlayers >= 0 ? maximumPlayers : 0,
      online: status === 'online' || status === '1' || status === 'true',
      tags: Array.isArray(server.tags)
        ? server.tags.flatMap((tag) => typeof tag?.name === 'string' ? [tag.name.slice(0, 40)] : []).slice(0, 12)
        : [],
      versions: Array.isArray(server.versions)
        ? server.versions.flatMap((version) => typeof version === 'string' ? [version.slice(0, 24)] : []).slice(0, 8)
        : [],
      website: typeof server.website === 'string' && /^https:\/\//i.test(server.website) ? server.website : '',
    }];
  });
  return {
    servers,
    total: result.meta.total,
    page: Number.isSafeInteger(result.meta.current_page) ? result.meta.current_page : page,
    pages: Math.max(1, result.meta.last_page),
  };
}

module.exports = { parseServerAddress, searchMinecraftServers };
