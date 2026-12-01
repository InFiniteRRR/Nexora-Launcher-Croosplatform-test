const crypto = require('node:crypto');
const http = require('node:http');
const { URL } = require('node:url');

const AUTHORITY = 'https://login.microsoftonline.com/consumers/oauth2/v2.0';
const XBOX_USER_AUTH = 'https://user.auth.xboxlive.com/user/authenticate';
const XBOX_XSTS_AUTH = 'https://xsts.auth.xboxlive.com/xsts/authorize';
const MINECRAFT_AUTH = 'https://api.minecraftservices.com/authentication/login_with_xbox';
const MINECRAFT_PROFILE = 'https://api.minecraftservices.com/minecraft/profile';

function createPkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function createAuthorizationUrl({ clientId, redirectUri, state, challenge }) {
  const url = new URL(`${AUTHORITY}/authorize`);
  url.search = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    response_mode: 'query',
    scope: 'XboxLive.signin offline_access',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString();
  return url.toString();
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, options);
  const body = await response.text();
  let result;
  try {
    result = body ? JSON.parse(body) : {};
  } catch {
    throw new Error(`Microsoft authentication returned an invalid response (${response.status}).`);
  }
  if (!response.ok) {
    const detail = result.error_description || result.errorMessage || result.error || response.statusText;
    throw new Error(`${detail} (HTTP ${response.status})`);
  }
  return result;
}

async function waitForAuthorizationCode({ clientId, openExternal }) {
  const state = crypto.randomBytes(32).toString('base64url');
  const { verifier, challenge } = createPkcePair();
  const server = http.createServer();

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const redirectUri = `http://localhost:${address.port}/callback`;

  try {
    const authorizationUrl = createAuthorizationUrl({ clientId, redirectUri, state, challenge });
    const result = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Microsoft sign-in timed out. Please try again.')), 5 * 60 * 1000);
      server.on('request', (request, response) => {
        const remoteAddress = request.socket.remoteAddress || '';
        if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remoteAddress)) {
          response.writeHead(403).end('Local sign-in callback only.');
          return;
        }
        const callback = new URL(request.url, redirectUri);
        if (callback.pathname !== '/callback') {
          response.writeHead(404).end('Not found.');
          return;
        }
        if (callback.searchParams.get('state') !== state) {
          response.writeHead(400).end('Sign-in state did not match. Close this page and try again.');
          clearTimeout(timeout);
          reject(new Error('Microsoft sign-in state verification failed.'));
          return;
        }
        const code = callback.searchParams.get('code');
        const error = callback.searchParams.get('error_description') || callback.searchParams.get('error');
        if (!code) {
          response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
            .end('Sign-in was not completed. You can close this window.');
          clearTimeout(timeout);
          reject(new Error(error || 'Microsoft sign-in was cancelled.'));
          return;
        }
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          .end('<!doctype html><title>NEXORA Launcher</title><p>Sign-in complete. You can close this window and return to NEXORA Launcher.</p>');
        clearTimeout(timeout);
        resolve(code);
      });
      openExternal(authorizationUrl).catch((error) => {
        clearTimeout(timeout);
        reject(new Error(`Could not open Microsoft sign-in: ${error.message}`));
      });
    });

    return await requestJson(`${AUTHORITY}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        grant_type: 'authorization_code',
        code: result,
        redirect_uri: redirectUri,
        code_verifier: verifier,
        scope: 'XboxLive.signin offline_access',
      }),
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function refreshMicrosoftAccessToken(refreshToken, clientId) {
  const result = await requestJson(`${AUTHORITY}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      scope: 'XboxLive.signin offline_access',
    }),
  });
  if (!result.access_token) throw new Error('Microsoft did not return an access token.');
  return result;
}

async function authenticateMinecraft(microsoftAccessToken) {
  const xbox = await requestJson(XBOX_USER_AUTH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      Properties: {
        AuthMethod: 'RPS',
        SiteName: 'user.auth.xboxlive.com',
        RpsTicket: `d=${microsoftAccessToken}`,
      },
      RelyingParty: 'http://auth.xboxlive.com',
      TokenType: 'JWT',
    }),
  });

  const xsts = await requestJson(XBOX_XSTS_AUTH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      Properties: { SandboxId: 'RETAIL', UserTokens: [xbox.Token] },
      RelyingParty: 'rp://api.minecraftservices.com/',
      TokenType: 'JWT',
    }),
  });
  const userHash = xsts.DisplayClaims?.xui?.[0]?.uhs;
  if (!userHash || !xsts.Token) throw new Error('Xbox did not provide the required Minecraft authorization.');

  const minecraft = await requestJson(MINECRAFT_AUTH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ identityToken: `XBL3.0 x=${userHash};${xsts.Token}` }),
  });
  if (!minecraft.access_token) throw new Error('Microsoft account could not authenticate with Minecraft.');
  return minecraft.access_token;
}

async function getMinecraftProfile(accessToken) {
  return requestJson(MINECRAFT_PROFILE, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
}

async function signIn(clientId, openExternal) {
  if (!clientId || !/^[0-9a-f-]{36}$/i.test(clientId)) {
    throw new Error('Enter a valid Microsoft public client ID in Settings first.');
  }
  const oauth = await waitForAuthorizationCode({ clientId, openExternal });
  if (!oauth.refresh_token) throw new Error('Microsoft did not issue a refresh token. Check your app registration and try again.');
  const minecraftAccessToken = await authenticateMinecraft(oauth.access_token);
  const profile = await getMinecraftProfile(minecraftAccessToken);
  if (!profile.id || !profile.name) {
    throw new Error('No Minecraft Java profile was found for this Microsoft account. Check that the account owns Minecraft Java Edition.');
  }
  return {
    account: {
      id: profile.id,
      uuid: profile.id,
      name: profile.name,
      type: 'microsoft',
    },
    credentials: {
      refreshToken: oauth.refresh_token,
      clientId,
    },
  };
}

async function refreshMinecraftProfile(credentials, clientId) {
  if (!credentials?.refreshToken) throw new Error('Microsoft sign-in has expired. Remove this account and sign in again.');
  const oauth = await refreshMicrosoftAccessToken(credentials.refreshToken, clientId || credentials.clientId);
  const accessToken = await authenticateMinecraft(oauth.access_token);
  const profile = await getMinecraftProfile(accessToken);
  if (!profile.id || !profile.name) {
    throw new Error('The Microsoft account no longer has a Minecraft Java profile.');
  }
  return {
    accessToken,
    profile,
    credentials: {
      refreshToken: oauth.refresh_token || credentials.refreshToken,
      clientId: clientId || credentials.clientId,
    },
  };
}

async function uploadSkin(accessToken, filename, variant) {
  const fs = require('node:fs/promises');
  const skin = await fs.readFile(filename);
  if (skin.length > 5 * 1024 * 1024) throw new Error('Skin image must be smaller than 5 MB.');
  const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!skin.subarray(0, 8).equals(pngSignature) || skin.toString('ascii', 12, 16) !== 'IHDR') {
    throw new Error('Minecraft skins must be a valid PNG image.');
  }
  const width = skin.readUInt32BE(16);
  const height = skin.readUInt32BE(20);
  if (width !== 64 || ![32, 64].includes(height)) {
    throw new Error('Skin image dimensions must be 64×64 or 64×32 pixels.');
  }

  const boundary = `----NexoraLauncher${crypto.randomBytes(18).toString('hex')}`;
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="variant"\r\n\r\n${variant}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="skin.png"\r\nContent-Type: image/png\r\n\r\n`),
    skin,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return requestJson('https://api.minecraftservices.com/minecraft/profile/skins', {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': String(body.length),
    },
    body,
  });
}

module.exports = {
  authenticateMinecraft,
  createAuthorizationUrl,
  createPkcePair,
  getMinecraftProfile,
  refreshMicrosoftAccessToken,
  refreshMinecraftProfile,
  signIn,
  uploadSkin,
};
