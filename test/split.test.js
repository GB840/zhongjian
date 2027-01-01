import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { TrustLayer, TrustError, buildDisclosure } from '../src/index.js';
import { TrustNotary } from '../src/notary.js';
import { TerminalAgent } from '../src/agentkit.js';
import { canonicalJson } from '../src/util.js';

/** 断言抛出的 TrustError 带指定错误码（消息文本可以改，错误码是契约） */
function assertTrustError(fn, code) {
  assert.throws(fn, (err) => err instanceof TrustError && err.code === code, '期望错误码 ' + code);
}

/** 造一台"终端"：本地信任层 + 锚点 + 分身 + 公证处登记 + 凭证 */
function makeTerminal(notary, { agentId, principal, anchorId }) {
  const trust = new TrustLayer();
  trust.anchors.register({ anchorId, type: 'mobile_realname', subjectRef: principal, verified: true });
  const agent = trust.agents.create({
    agentId,
    name: '分身-' + agentId,
    ownerPrincipalId: principal,
    anchorId
  });
  const terminal = new TerminalAgent({ trust, agentId, notary });
  terminal.registerWithNotary();
  const cred = trust.credentials.issue(agentId);
  return { trust, agent, terminal, cred };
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

test('公证规则签名可验证，内容被改立即失效', () => {
  const notary = new TrustNotary();
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  notary.registerAgent({ agentId: 'agt_a', ownerPrincipal: 'P_A', publicKey: publicKey.export({ format: 'jwk' }) });

  const signed = notary.issueRule({ agent_id: 'agt_a', limits: { max_amount_per_action: 500 } });
  assert.equal(notary.verifyRule(signed).ok, true);

  const tampered = { rule: { ...signed.rule, limits: { max_amount_per_action: 99999 } }, signature: signed.signature };
  assert.equal(notary.verifyRule(tampered).ok, false);
});

test('未登记的 agent 不能签发规则、不能锚定', () => {
  const notary = new TrustNotary();
  assertTrustError(() => notary.issueRule({ agent_id: 'agt_ghost' }), 'E_NOTARY_AGENT_UNKNOWN');
  assertTrustError(() => notary.anchor('agt_ghost', { seq: 1, head_hash: 'a'.repeat(64) }), 'E_NOTARY_AGENT_UNKNOWN');
});

test('远端登记：只存公钥无私钥，同钥幂等，异钥冲突', () => {
  const notary = new TrustNotary();
  const a = makeTerminal(notary, { agentId: 'agt_a', principal: 'P_A', anchorId: 'anc_a' });
  const b = makeTerminal(notary, { agentId: 'agt_b', principal: 'P_B', anchorId: 'anc_b' });
  const cardB = b.trust.agents.card('agt_b');

  const stub = a.trust.agents.registerRemote({ card: cardB });
  assert.equal(stub.remote, true);
  assert.equal(stub._privateKey, null);
  assert.deepEqual(JSON.stringify(stub.public_key), JSON.stringify(cardB.public_key));

  const again = a.trust.agents.registerRemote({ card: cardB });
  assert.equal(again.agent_id, 'agt_b');

  assertTrustError(() => a.trust.agents.sign('agt_b', 'x'), 'E_AGENT_REMOTE_NO_KEY');

  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  const forged = { ...cardB, public_key: publicKey.export({ format: 'jwk' }) };
  assertTrustError(() => a.trust.agents.registerRemote({ card: forged }), 'E_AGENT_KEY_CONFLICT');
});

test('正常闭环：发起 → 验信封 → 执行 → 收据回签 → 双方锚定', async () => {
  const notary = new TrustNotary();
  const a = makeTerminal(notary, { agentId: 'agt_a', principal: 'P_A', anchorId: 'anc_a' });
  const b = makeTerminal(notary, { agentId: 'agt_b', principal: 'P_B', anchorId: 'anc_b' });
  const cardB = b.trust.agents.card('agt_b');

  await a.terminal.notarizeRule({ limits: { max_amount_per_action: 500, max_total_amount: 2000, max_actions: 5 } });
  const dlg = makeDelegation(a.trust, { grantee: 'agt_a' });

  const { request, ruleOverride } = a.terminal.initiate({
    executorCard: cardB,
    action: 'purchase',
    resource: 'order:flight-1',
    amount: 400,
    params: { disclosure: disclosureFor(cardB) },
    delegationId: dlg.delegation_id,
    credentialCompact: a.cred.compact
  });
  assert.equal(ruleOverride, null);
  assert.equal(request.status, 'AUTHORIZED');

  const envelope = a.terminal.buildEnvelope(request);
  assert.equal(b.terminal.verifyEnvelope(envelope).ok, true);

  const { receipt, receiptHash } = await b.terminal.executeFor(envelope, async (payload) => ({
    ticket_no: 'T-001',
    total: payload.amount
  }));

  await a.terminal.verifyAndCountersign({ receipt, receiptHash, executorCard: cardB });

  const stored = notary.receiptOf(request.request_id);
  assert.equal(stored.receipt_hash, receiptHash);
  assert.equal(stored.signatures.length, 2);
  assert.deepEqual(stored.signatures.map((s) => s.by).sort(), ['agt_a', 'agt_b']);

  assert.equal((await a.terminal.anchorToNotary()).ok, true);
  assert.equal((await b.terminal.anchorToNotary()).ok, true);
});

test('公证规则天花板：本地授权 800 也挡不住规则 500 的硬拒绝', async () => {
  const notary = new TrustNotary();
  const a = makeTerminal(notary, { agentId: 'agt_a', principal: 'P_A', anchorId: 'anc_a' });
  const b = makeTerminal(notary, { agentId: 'agt_b', principal: 'P_B', anchorId: 'anc_b' });
  const cardB = b.trust.agents.card('agt_b');

  await a.terminal.notarizeRule({ limits: { max_amount_per_action: 500 } });
  const dlg = makeDelegation(a.trust, { grantee: 'agt_a', perAction: 800 });

  const { request, ruleOverride } = a.terminal.initiate({
    executorCard: cardB,
    action: 'purchase',
    resource: 'order:flight-1',
    amount: 600,
    params: { disclosure: disclosureFor(cardB) },
    delegationId: dlg.delegation_id,
    credentialCompact: a.cred.compact
  });
  assert.match(ruleOverride, /公证规则/);
  assert.equal(request.status, 'DENIED');
  assert.match(request.decision_reason, /不可审批/);
});

test('人工闸门路径：超额自动放行 → 真人审批 → 继续执行', async () => {
  const notary = new TrustNotary();
  const a = makeTerminal(notary, { agentId: 'agt_a', principal: 'P_A', anchorId: 'anc_a' });
  const b = makeTerminal(notary, { agentId: 'agt_b', principal: 'P_B', anchorId: 'anc_b' });
  const cardB = b.trust.agents.card('agt_b');

  await a.terminal.notarizeRule({ limits: { max_amount_per_action: 500 } });
  const dlg = makeDelegation(a.trust, { grantee: 'agt_a', requireOver: 300 });

  const { request } = a.terminal.initiate({
    executorCard: cardB,
    action: 'purchase',
    resource: 'order:flight-1',
    amount: 450,
    params: { disclosure: disclosureFor(cardB) },
    delegationId: dlg.delegation_id,
    credentialCompact: a.cred.compact
  });
  assert.equal(request.status, 'PENDING_APPROVAL');

  a.terminal.approve(request.request_id, { note: '确认为本人订单' });
  assert.equal(request.status, 'AUTHORIZED');

  const envelope = a.terminal.buildEnvelope(request);
  const { receipt, receiptHash } = await b.terminal.executeFor(envelope, async () => ({ ok: true }));
  await assert.doesNotReject(() => a.terminal.verifyAndCountersign({ receipt, receiptHash, executorCard: cardB }));
});

test('信封校验：未登记发起方 / 调包载荷 / 伪造签名 / 披露不符 全部拒绝', async () => {
  const notary = new TrustNotary();
  const a = makeTerminal(notary, { agentId: 'agt_a', principal: 'P_A', anchorId: 'anc_a' });
  const b = makeTerminal(notary, { agentId: 'agt_b', principal: 'P_B', anchorId: 'anc_b' });
  const cardB = b.trust.agents.card('agt_b');

  await a.terminal.notarizeRule({ limits: { max_amount_per_action: 500 } });
  const dlg = makeDelegation(a.trust, { grantee: 'agt_a' });
  const { request } = a.terminal.initiate({
    executorCard: cardB,
    action: 'purchase',
    resource: 'order:flight-1',
    amount: 400,
    params: { disclosure: disclosureFor(cardB) },
    delegationId: dlg.delegation_id,
    credentialCompact: a.cred.compact
  });
  const envelope = a.terminal.buildEnvelope(request);

  // 1) B 换了一个互不相认的公证处
  const otherNotary = new TrustNotary();
  const bElsewhere = new TerminalAgent({ trust: b.trust, agentId: 'agt_b', notary: otherNotary });
  assertTrustError(() => bElsewhere.verifyEnvelope(envelope), 'E_ENVELOPE_UNREGISTERED');

  // 2) 载荷调包（金额改成 4900）
  const tampered = { ...envelope, payload: { ...envelope.payload, amount: 4900 } };
  assertTrustError(() => b.terminal.verifyEnvelope(tampered), 'E_ENVELOPE_TAMPERED');

  // 3) 伪造签名（用 B 的私钥冒充 A 签）
  const forged = {
    ...envelope,
    signature: Buffer.from(b.trust.agents.sign('agt_b', envelope.digest)).toString('base64')
  };
  assertTrustError(() => b.terminal.verifyEnvelope(forged), 'E_ENVELOPE_SIGNATURE');

  // 4) 披露指名错误（写成了 A，执行方是 B）——重算摘要并用 A 正确签名，确保走到披露检查
  const wrongPayload = { ...envelope.payload, params: { disclosure: disclosureFor(a.trust.agents.card('agt_a')) } };
  const wrongDigest = canonicalJson(wrongPayload);
  const wrongDisclosure = {
    ...envelope,
    payload: wrongPayload,
    digest: wrongDigest,
    signature: Buffer.from(a.trust.agents.sign('agt_a', wrongDigest)).toString('base64')
  };
  assertTrustError(() => b.terminal.verifyEnvelope(wrongDisclosure), 'E_DISCLOSURE_MISMATCH');
});

test('锚定防篡改：同 seq 异哈希检出冲突，seq 回退被拒', async () => {
  const notary = new TrustNotary();
  const a = makeTerminal(notary, { agentId: 'agt_a', principal: 'P_A', anchorId: 'anc_a' });
  await a.terminal.anchorToNotary();
  const count = a.trust.audit.entries.length;

  // 本地链被重写（自检可通过，但头哈希变了），同 seq 再锚 → 冲突
  assertTrustError(() => notary.anchor('agt_a', { seq: count, head_hash: 'f'.repeat(64) }), 'E_ANCHOR_CONFLICT');

  // 用另一个 agent 验证回退拒绝
  const d = makeTerminal(notary, { agentId: 'agt_d', principal: 'P_D', anchorId: 'anc_d' });
  assert.equal(notary.anchor('agt_d', { seq: 5, head_hash: 'b'.repeat(64) }).ok, true);
  assertTrustError(() => notary.anchor('agt_d', { seq: 3, head_hash: 'c'.repeat(64) }), 'E_ANCHOR_REWIND');
});

test('收据冲突：同一请求两份不同收据被检出', () => {
  const notary = new TrustNotary();
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  notary.registerAgent({ agentId: 'agt_a', ownerPrincipal: 'P_A', publicKey: publicKey.export({ format: 'jwk' }) });

  notary.recordReceipt({ requestId: 'req_1', receiptHash: 'a'.repeat(64) });
  assertTrustError(() => notary.recordReceipt({ requestId: 'req_1', receiptHash: 'b'.repeat(64) }), 'E_RECEIPT_CONFLICT');
});
