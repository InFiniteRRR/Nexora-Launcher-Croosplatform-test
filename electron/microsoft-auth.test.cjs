const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createAuthorizationUrl, createPkcePair, uploadSkin } = require('./microsoft-auth.cjs');

test('Microsoft sign-in uses a valid PKCE verifier and SHA-256 challenge', () => {
  const { verifier, challenge } = createPkcePair();
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(challenge, verifier);
});

test('Microsoft authorization request binds redirect, state and PKCE parameters', () => {
  const url = new URL(createAuthorizationUrl({
    clientId: '12345678-1234-1234-1234-123456789abc',
    redirectUri: 'http://localhost:4321/callback',
    state: 'one-time-state',
    challenge: 'pkce-challenge',
  }));
  assert.equal(url.origin, 'https://login.microsoftonline.com');
  assert.equal(url.searchParams.get('client_id'), '12345678-1234-1234-1234-123456789abc');
  assert.equal(url.searchParams.get('redirect_uri'), 'http://localhost:4321/callback');
  assert.equal(url.searchParams.get('state'), 'one-time-state');
  assert.equal(url.searchParams.get('code_challenge'), 'pkce-challenge');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.match(url.searchParams.get('scope'), /XboxLive\.signin/);
});

test('skin upload uses the Minecraft profile PUT endpoint and sends the selected variant', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dawn-skin-upload-'));
  const filename = path.join(directory, 'skin.png');
  const png = Buffer.alloc(24);
  png.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(64, 16);
  png.writeUInt32BE(64, 20);
  await fs.writeFile(filename, png);
  const originalFetch = global.fetch;
  try {
    let request;
    global.fetch = async (url, options) => {
      request = { url: String(url), ...options };
      return { ok: true, text: async () => JSON.stringify({ id: 'skin-id', state: 'ACTIVE' }) };
    };
    const result = await uploadSkin('minecraft-access-token', filename, 'slim');
    assert.equal(request.url, 'https://api.minecraftservices.com/minecraft/profile/skins');
    assert.equal(request.method, 'PUT');
    assert.match(request.headers.Authorization, /^Bearer minecraft-access-token$/);
    assert.match(request.headers['Content-Type'], /^multipart\/form-data; boundary=/);
    assert.match(request.body.toString(), /name="variant"\r\n\r\nslim\r\n/);
    assert.ok(request.body.indexOf(png) >= 0);
    assert.equal(result.id, 'skin-id');
  } finally {
    global.fetch = originalFetch;
    await fs.rm(directory, { recursive: true, force: true });
  }
});
