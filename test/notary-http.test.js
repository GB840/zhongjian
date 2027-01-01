import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { createNotaryServer } from '../server/notary-app.js';
import { NotaryClient } from '../src/notary-client.js';
import { TrustLayer, TrustError, TerminalAgent } from '../src/index.js';

const NOTARY_TOKEN = 'zj-test-notary-token';

/** 断言 Promise 抛出的 TrustError 带指定错误码 */
async function assertTrustError(fn, code) {
  await assert.rejects(fn, (err) => err instanceof TrustError && err.code === code, '期望错误码 ' + code);
}

async function startNotary() {
  const server = createNotaryServer({ token: NOTARY_TOKEN });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return { server, baseUrl: 'http://127.0.0.1:' + port };
}

/** 造一台"终端"：本地信任层 + 私钥不出终端；公证处走 HTTP 客户端 */
async function makeTerminal(baseUrl, { agentId, principal, anchorId }) {
  const trust = new TrustLayer();
  trust.anchors.register({ anchorId, type: 'mobile_realname', subjectRef: principal, verified: true });
  trust.agents.create({ agentId, name: '分身-' + agentId, ownerPrincipalId: principal, anchorId });
  const notary = new NotaryClient({ baseUrl, token: NOTARY_TOKEN });
  await notary.init();
  const terminal = new TerminalAgent({ trust, agentId, notary });
  await terminal.registerWithNotary();
  const cred = trust.credentials.issue(agentId);
  return { trust, terminal, notary, cred };
}

function makeDelegation(trust, { grantee, requireOver = 2000, perAction = 800 }) {
  return trust.delegations.create({
    grantorPrincipal: 'P_A',
    granteeAgentId: grantee,
    scopes: [{ resource: 'order:*', actions: ['purchase'] }],
    limits: { max_amount_per_action: perAction, max_total_amount: 2000, max_actions: 10 },
    approvalPolicy: { auto_approve_under: 1000, require_human_over: requireOver }
  });
}

function disclosureFor(executorCard) {
  return {
    is_ai: true,
    agent_id: executorCard.agent_id,
    agent_name: executorCard.name,
    principal_ref: executorCard.owner_principal,
    label: '本内容由 AI 分身生成',
    standard: 'AI生成合成内容标识办法'
  };
}

test('health 握手：拿到公证处公钥，本地验签可用', async () => {
  const { server, baseUrl } = await startNotary();
  try {
    const client = new NotaryClient({ baseUrl, token: NOTARY_TOKEN });
    const health = await client.init();
    assert.equal(health.service, 'trust-notary');
    assert.equal(health.public_jwk.kty, 'OKP');
    assert.equal(health.public_jwk.crv, 'Ed25519');
  } finally {
    server.close();
  }
});

test('登记经 HTTP：同钥幂等，异钥冲突当场返回', async () => {
  const { server, baseUrl } = await startNotary();
  try {
    const client = new NotaryClient({ baseUrl, token: NOTARY_TOKEN });
    await client.init();
    const jwk = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' });

    const first = await client.registerAgent({ agentId: 'agt_x', ownerPrincipal: 'P_X', publicKey: jwk });
    assert.equal(first.status, 'ACTIVE');

    const again = await client.registerAgent({ agentId: 'agt_x', ownerPrincipal: 'P_X', publicKey: jwk });
    assert.equal(again.duplicate, true);

    const forged = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' });
    await assertTrustError(
      () => client.registerAgent({ agentId: 'agt_x', ownerPrincipal: 'P_X', publicKey: forged }),
      'E_NOTARY_KEY_CONFLICT'
    );
  } finally {
    server.close();
  }
});

test('规则签发经 HTTP，验签在终端本地完成；篡改失效', async () => {
  const { server, baseUrl } = await startNotary();
  try {
    const a = await makeTerminal(baseUrl, { agentId: 'agt_a', principal: 'P_A', anchorId: 'anc_a' });

    const signed = await a.notary.issueRule({ agent_id: 'agt_a', limits: { max_amount_per_action: 500 } });
    assert.equal(a.notary.verifyRule(signed).ok, true);

    const tampered = { rule: { ...signed.rule, limits: { max_amount_per_action: 99999 } }, signature: signed.signature };
    assert.equal(a.notary.verifyRule(tampered).ok, false);

    // 另一台终端拉取同一份规则，同样能本地验签
    const other = new NotaryClient({ baseUrl, token: NOTARY_TOKEN });
    await other.init();
    const pulled = await other.pullRule('agt_a');
    assert.equal(other.verifyRule(pulled).ok, true);
    assert.equal(pulled.rule.limits.max_amount_per_action, 500);
  } finally {
    server.close();
  }
});

test('双终端经 HTTP 完成一次"分身办事"完整闭环', async () => {
  const { server, baseUrl } = await startNotary();
  try {
    const a = await makeTerminal(baseUrl, { agentId: 'agt_a', principal: 'P_A', anchorId: 'anc_a' });
    const b = await makeTerminal(baseUrl, { agentId: 'agt_b', principal: 'P_B', anchorId: 'anc_b' });
    const cardB = b.trust.agents.card('agt_b');

    await a.terminal.notarizeRule({ limits: { max_amount_per_action: 500, max_total_amount: 2000, max_actions: 5 } });
    const dlg = makeDelegation(a.trust, { grantee: 'agt_a', requireOver: 300 });

    // 发起（本地闸门触发人工审批）
    const { request, ruleOverride } = a.terminal.initiate({
      executorCard: cardB,
      action: 'purchase',
      resource: 'order:flight-1',
      amount: 450,
      params: { disclosure: disclosureFor(cardB) },
      delegationId: dlg.delegation_id,
      credentialCompact: a.cred.compact
    });
    assert.equal(ruleOverride, null);
    assert.equal(request.status, 'PENDING_APPROVAL');
    a.terminal.approve(request.request_id, { note: '确认为本人订单' });
    assert.equal(request.status, 'AUTHORIZED');

    const envelope = a.terminal.buildEnvelope(request);

    // 执行方先从公证处拉发起方登记（跨终端同步读缓存）
    await b.notary.pullAgent('agt_a');
    assert.equal(b.terminal.verifyEnvelope(envelope).ok, true);

    const { receipt, receiptHash } = await b.terminal.executeFor(envelope, async (payload) => ({
      ticket_no: 'T-HTTP-001',
      total: payload.amount
    }));

    // 发起方拉取公证处存证后回签
    await a.notary.pullReceipt(request.request_id);
    const countersig = await a.terminal.verifyAndCountersign({ receipt, receiptHash, executorCard: cardB });
    const keyA = crypto.createPublicKey({ key: a.trust.agents.card('agt_a').public_key, format: 'jwk' });
    assert.equal(crypto.verify(null, Buffer.from(receiptHash, 'utf8'), keyA, Buffer.from(countersig, 'base64')), true);

    // 公证处（服务端事实源）存了双方签名
    await a.notary.pullReceipt(request.request_id);
    const cached = a.notary.receipts.get(request.request_id);
    assert.deepEqual(Array.from(cached.signatures.keys()).sort(), ['agt_a', 'agt_b']);

    // 双方审计链头锚定
    assert.equal((await a.terminal.anchorToNotary()).ok, true);
    assert.equal((await b.terminal.anchorToNotary()).ok, true);
  } finally {
    server.close();
  }
});

test('收据冲突与锚点冲突经 HTTP 当场检出', async () => {
  const { server, baseUrl } = await startNotary();
  try {
    const client = new NotaryClient({ baseUrl, token: NOTARY_TOKEN });
    await client.init();
    const jwk = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' });
    await client.registerAgent({ agentId: 'agt_z', ownerPrincipal: 'P_Z', publicKey: jwk });

    // 收据冲突：同一 request 两份不同哈希
    await client.recordReceipt({ requestId: 'req_z', receiptHash: 'a'.repeat(64) });
    await assertTrustError(
      () => client.recordReceipt({ requestId: 'req_z', receiptHash: 'b'.repeat(64) }),
      'E_RECEIPT_CONFLICT'
    );

    // 锚点：幂等 → 冲突 → 回退
    const anchor = (seq, hash) => client.anchor('agt_z', { seq, head_hash: hash });
    assert.equal((await anchor(5, 'a'.repeat(64))).ok, true);
    assert.equal((await anchor(5, 'a'.repeat(64))).duplicate, true);
    await assertTrustError(() => anchor(5, 'f'.repeat(64)), 'E_ANCHOR_CONFLICT');
    await assertTrustError(() => anchor(3, 'c'.repeat(64)), 'E_ANCHOR_REWIND');
  } finally {
    server.close();
  }
});
