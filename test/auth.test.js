import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { TrustLayer, TrustNotary, TrustGate, TrustError } from '../src/index.js';
import { NotaryClient } from '../src/notary-client.js';
import { createNotaryServer } from '../server/notary-app.js';
import { createGateServer } from '../server/gate-app.js';

/**
 * 服务层鉴权回归：缺令牌 fail-fast；无/错令牌 401 且不留痕；带令牌全链可用。
 */
const TOKEN = 'zj-test-token-1234';
const jwkOf = () => crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' });
const isCode = (code) => (e) => e instanceof TrustError && e.code === code;

function listen(server) {
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + server.address().port))
  );
}
const close = (server) => new Promise((resolve) => server.close(resolve));

test('缺令牌直接拒绝创建服务（不落到无鉴权默认值）', () => {
  assert.throws(() => createNotaryServer({ notary: new TrustNotary() }), isCode('E_NOTARY_TOKEN_MISSING'));
  assert.throws(() => createNotaryServer({ notary: new TrustNotary(), token: 'short' }), isCode('E_NOTARY_TOKEN_MISSING'));
  assert.throws(() => createGateServer({ gate: { evaluate() {} } }), isCode('E_GATE_TOKEN_MISSING'));
});

test('公证处：/health 公开；无令牌 / 错令牌一律 401，且不产生任何状态与审计', async () => {
  const server = createNotaryServer({ notary: new TrustNotary(), token: TOKEN });
  const base = await listen(server);
  try {
    const health = await fetch(base + '/health');
    assert.equal(health.status, 200);
    const hb = await health.json();
    assert.equal(hb.service, 'trust-notary');
    assert.equal(hb.audit_count, 0);

    const reg = JSON.stringify({ agent_id: 'agt_x', public_key: jwkOf() });

    const noAuth = await fetch(base + '/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: reg
    });
    assert.equal(noAuth.status, 401);
    assert.equal((await noAuth.json()).error.code, 'E_AUTH_REQUIRED');

    const wrong = await fetch(base + '/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-token-0000' },
      body: reg
    });
    assert.equal(wrong.status, 401);

    // 读接口不能裸奔：信箱、inspect 都需要令牌
    assert.equal((await fetch(base + '/mailbox/agt_x')).status, 401);
    assert.equal((await fetch(base + '/inspect/agt_x')).status, 401);

    // 401 不留痕、不登记
    const after = await (await fetch(base + '/health')).json();
    assert.equal(after.audit_count, 0);
  } finally {
    await close(server);
  }
});

test('NotaryClient 带令牌读写正常；不带令牌的写操作被 401 拒绝', async () => {
  const server = createNotaryServer({ notary: new TrustNotary(), token: TOKEN });
  const base = await listen(server);
  try {
    const client = new NotaryClient({ baseUrl: base, token: TOKEN });
    await client.init();
    const rec = await client.registerAgent({ agentId: 'agt_ok', publicKey: jwkOf() });
    assert.equal(rec.status, 'ACTIVE');
    assert.deepEqual(await client.listMail('agt_ok'), []);

    const noToken = new NotaryClient({ baseUrl: base });
    await assert.rejects(
      () => noToken.registerAgent({ agentId: 'agt_no', publicKey: jwkOf() }),
      isCode('E_AUTH_REQUIRED')
    );
  } finally {
    await close(server);
  }
});

test('Gate 服务：/health 公开；/evaluate 无令牌 401，带令牌返回可验签判定', async () => {
  const trust = new TrustLayer();
  trust.anchors.register({ anchorId: 'anc_h', type: 'mobile_realname', subjectRef: 'P_H', verified: true });
  trust.agents.create({ agentId: 'agt_h', name: 'H', ownerPrincipalId: 'P_H', anchorId: 'anc_h' });
  const dlg = trust.delegations.create({
    grantorPrincipal: 'P_H',
    granteeAgentId: 'agt_h',
    scopes: [{ resource: 'order:*', actions: ['read_order'] }],
    limits: { max_actions: 5 }
  });
  const gate = new TrustGate({ trust, agentId: 'agt_h' });
  const srv = createGateServer({ gate, token: TOKEN });
  const base = await listen(srv);
  try {
    assert.equal((await fetch(base + '/health')).status, 200);

    const body = JSON.stringify({
      action: 'read_order',
      resource: 'order:1',
      delegation_id: dlg.delegation_id
    });
    const unauth = await fetch(base + '/evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body
    });
    assert.equal(unauth.status, 401);
    assert.equal((await unauth.json()).error.code, 'E_AUTH_REQUIRED');

    const ok = await fetch(base + '/evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
      body
    });
    const decision = await ok.json();
    assert.equal(ok.status, 200);
    assert.equal(decision.decision, 'ALLOW');
    assert.equal(gate.verifyDecision(decision).ok, true);
  } finally {
    await close(srv);
  }
});
