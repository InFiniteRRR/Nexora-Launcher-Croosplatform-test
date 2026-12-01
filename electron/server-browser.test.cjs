const assert = require('node:assert/strict');
const test = require('node:test');

const { parseServerAddress, searchMinecraftServers } = require('./server-browser.cjs');

test('server search uses the public directory and maps its Java servers', async () => {
  let requested;
  const result = await searchMinecraftServers('Hypixel', 2, async (url, options) => {
    requested = new URL(url);
    assert.equal(options.headers['User-Agent'], 'NEXORA-Launcher/1.1.0-beta.1');
    return {
      ok: true,
      json: async () => ({
        success: true,
        meta: { total: 4, current_page: 2, last_page: 2 },
        data: [{
          id: 'server-id',
          name: 'Example Server',
          java_ip: 'play.example.net:25570',
          desc_short: 'A real server',
          img: 'data:image/png;base64,aGVsbG8=',
          players_online: 53,
          players_max: 200,
          status: 'online',
          tags: [{ name: 'Survival' }, { name: 'PvP' }],
          versions: ['1.21.1'],
          website: 'https://example.net',
        }],
      }),
    };
  });
  assert.equal(requested.searchParams.get('search'), 'Hypixel');
  assert.equal(requested.searchParams.get('page'), '2');
  assert.equal(requested.searchParams.get('limit'), '20');
  assert.equal(result.total, 4);
  assert.equal(result.pages, 2);
  assert.deepEqual(result.servers[0], {
    id: 'server-id',
    name: 'Example Server',
    address: 'play.example.net:25570',
    host: 'play.example.net',
    port: 25570,
    description: 'A real server',
    iconUrl: 'data:image/png;base64,aGVsbG8=',
    playersOnline: 53,
    playersMax: 200,
    online: true,
    tags: ['Survival', 'PvP'],
    versions: ['1.21.1'],
    website: 'https://example.net',
  });
});

test('server address parsing rejects invalid hosts and ports', () => {
  assert.deepEqual(parseServerAddress('mc.example.net'), { host: 'mc.example.net', port: 25565 });
  assert.deepEqual(parseServerAddress('[2001:db8::1]:25570'), { host: '2001:db8::1', port: 25570 });
  assert.equal(parseServerAddress('mc.example.net:70000'), undefined);
  assert.equal(parseServerAddress('https://example.net'), undefined);
  assert.equal(parseServerAddress('example..net'), undefined);
});

test('server search rejects malformed directory responses and invalid query lengths', async () => {
  await assert.rejects(() => searchMinecraftServers('x', 1, async () => ({ ok: true, json: async () => ({}) })), /invalid response/);
  await assert.rejects(() => searchMinecraftServers('x'.repeat(81)), /Search for servers/);
  await assert.rejects(() => searchMinecraftServers('', 0), /valid server results page/);
});
