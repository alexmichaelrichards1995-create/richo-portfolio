'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { createYouTubeRouter, readState, signState } = require('../youtube_business_integration');

function request(port, path, { method = 'GET', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method, headers: { ...headers, 'Content-Length': Buffer.byteLength(body) } }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

(async () => {
  const state = signState({ exp: Math.floor(Date.now() / 1000) + 30 }, 'secret');
  assert.ok(readState(state, 'secret'));
  assert.equal(readState(state, 'wrong'), null);

  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/channels')) return { ok: true, status: 200, text: async () => '{"items":[{"id":"channel-1"}]}' };
    if (String(url).includes('/upload/')) return {
      ok: true,
      status: 200,
      headers: { get: (name) => name.toLowerCase() === 'location' ? 'https://upload.youtube.test/session' : null },
      text: async () => '',
    };
    throw new Error('Unexpected request');
  };

  const app = express();
  app.use('/integrations/youtube', createYouTubeRouter({
    clientId: 'client',
    clientSecret: 'secret',
    redirectUri: 'https://example.test/integrations/youtube/callback',
    stateSecret: 'state-secret',
    adminToken: 'admin',
    fetchImpl,
    tokenStore: {
      async get() { return { access_token: 'access', expires_at: Date.now() + 3600000 }; },
      async set() {},
    },
  }));
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const port = server.address().port;

  try {
    assert.equal((await request(port, '/integrations/youtube/channel')).status, 401);
    assert.equal((await request(port, '/integrations/youtube/channel', { headers: { 'x-richo-admin-token': 'admin' } })).status, 200);

    const invalidPublic = await request(port, '/integrations/youtube/uploads/resumable', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-richo-admin-token': 'admin' },
      body: JSON.stringify({ title: 'Unsafe direct public upload', privacyStatus: 'public' }),
    });
    assert.equal(invalidPublic.status, 400);

    const upload = await request(port, '/integrations/youtube/uploads/resumable', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-richo-admin-token': 'admin' },
      body: JSON.stringify({ title: 'R.I.C.H.O. controlled upload', privacyStatus: 'private', mimeType: 'video/mp4' }),
    });
    assert.equal(upload.status, 201);
    assert.equal(JSON.parse(upload.body).uploadUrl, 'https://upload.youtube.test/session');
    assert.equal(calls.some((call) => call.url.includes('/upload/youtube/v3/videos')), true);
    console.log('OK: YouTube OAuth state, approval gate and private upload contract');
  } finally {
    server.close();
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
