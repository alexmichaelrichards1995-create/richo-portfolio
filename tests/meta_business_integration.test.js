'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const express = require('express');
const { createMetaRouter, verifyMetaSignature } = require('../meta_business_integration');

function request(port, path, { method = 'GET', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method, headers: { ...headers, 'Content-Length': Buffer.byteLength(body) } }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

(async () => {
  const secret = 'test-app-secret';
  const raw = Buffer.from('{"object":"page","entry":[]}');
  const signature = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
  assert.equal(verifyMetaSignature(raw, signature, secret), true);
  assert.equal(verifyMetaSignature(raw, 'sha256=bad', secret), false);

  let received = null;
  const app = express();
  app.use('/integrations/meta', createMetaRouter({
    appSecret: secret,
    verifyToken: 'verify-me',
    adminToken: 'admin-test',
    accessToken: 'token-test',
    onWebhook: async (payload) => { received = payload; },
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{"id":"1","name":"Richo Systems"}' }),
  }));
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const port = server.address().port;

  try {
    const challenge = await request(port, '/integrations/meta/webhook?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=12345');
    assert.equal(challenge.status, 200);
    assert.equal(challenge.body, '12345');

    const denied = await request(port, '/integrations/meta/assets');
    assert.equal(denied.status, 401);

    const accepted = await request(port, '/integrations/meta/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': signature },
      body: raw.toString('utf8'),
    });
    assert.equal(accepted.status, 200);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(received.object, 'page');

    const rejected = await request(port, '/integrations/meta/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': 'sha256=bad' },
      body: raw.toString('utf8'),
    });
    assert.equal(rejected.status, 401);
    console.log('OK: Meta Business integration security and webhook contract');
  } finally {
    server.close();
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
