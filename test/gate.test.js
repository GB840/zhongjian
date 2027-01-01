import { test } from 'node:test';
import assert from 'node:assert/strict';

import { TrustLayer, TrustError, TrustNotary, TrustGate, TerminalAgent } from '../src/index.js';
import { NotaryClient } from '../src/notary-client.js';
import { createNotaryServer } from '../server/notary-app.js';
import { createGateServer } from '../server/gate-app.js';

const NOTARY_TOKEN = 'zj-test-notary-token';
const GATE_TOKEN = 'zj-test-gate-token';

function assertTrustError(fn, code) {
  assert.throws(fn, (err) => err instanceof TrustError && err.code === code, '期望错误码 ' + code);
}

function listen(server) {
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + server.address().port))
  );
}

/** 造一个终端：锚点 + 分身 + 委托 + 凭证 + 可选公证规则 */
function mkTerminal({ agentId = 'agt_g', principal = 'P_G', anchorId = 'anc_g', perAction = 800 } = {}) {
  const trust = new TrustLayer();
  trust.anchors.register({ anchorId, type: 'mobile_realname', subjectRef: principal, verified: true });
  const agent = trust.agents.create({
    agentId,
    name: '分身-' + agentId,
    ownerPrincipalId: principal,
    anchorId
  });
  const cred = trust.credentials.issue(agentId);
  const delegation = trust.delegations.create({
    grantorPrincipal: principal,
    granteeAgentId: agentId,
    scopes: [{ resource: 'order:*', actions: ['purchase', 'read_order'] }],
    limits: { max_amount_per_action: perAction, max_total_amount: 5000, max_actions: 20 },
    approvalPolicy: { auto_approve_under: 300, require_human_over: 600, require_human_actions: ['transfer'] }
  });
  return { trust, agent, cred, delegation };
}

test('六关判定：低风险在额度内 ALLOW，高风险 REQUIRE_APPROVAL，证据链齐全', async () => {
  const t = mkTerminal();
  const gate = new TrustGate({ trust: t.trust, agentId: 'agt_g' });

  const allow = await gate.evaluate({
    action: 'purchase',
    resource: 'order:sku-1',
    amount: 100,
    delegationId: t.delegation.delegation_id
  });
  assert.equal(allow.decision, 'ALLOW');
  assert.equal(allow.approvable, false);
  assert.equal(allow.code, 'OK');
  assert.equal(allow.checks.filter((c) => c.ok).length, allow.checks.length, 'ALLOW 时所有关卡必须全过');
  assert.ok(allow.signature, '判定必须带签名');

  const human = await gate.evaluate({
    action: 'purchase',
    resource: 'order:sku-2',
    amount: 700, // > require_human_over 600
    delegationId: t.delegation.delegation_id
  });
  assert.equal(human.decision, 'REQUIRE_APPROVAL');
  assert.equal(human.approvable, true, 'REQUIRE_APPROVAL 可以由真人放行');
  assert.equal(human.risk, 'MEDIUM');

  // 判定签名可验，改一个字就失效
  assert.equal(gate.verifyDecision(allow).ok, true);
  const tampered = { ...allow, decision: 'ALLOW', reason: '被改的判定' };
  assert.equal(gate.verifyDecision(tampered).ok, false);
});

test('DENY 不可审批：超委托额度 / 白名单外 / 撤销授权 / 冒充动作', async () => {
  const t = mkTerminal();
  const gate = new TrustGate({ trust: t.trust, agentId: 'agt_g' });
  const dlg = t.delegation.delegation_id;

  const over = await gate.evaluate({ action: 'purchase', resource: 'order:x', amount: 900, delegationId: dlg });
  assert.equal(over.decision, 'DENY');
  assert.equal(over.approvable, false, '额度 DENY 审批救不了');
  assert.equal(over.code, 'E_DELEGATION_DENY');

  const t2 = mkTerminal({ agentId: 'agt_g2', principal: 'P_G2', anchorId: 'anc_g2' });
  const t2gate = new TrustGate({ trust: t2.trust, agentId: 'agt_g2' });
  const allowlisted = t2.trust.delegations.create({
    grantorPrincipal: 'P_G2',
    granteeAgentId: 'agt_g2',
    scopes: [{ resource: 'order:*', actions: ['purchase'] }],
    limits: { max_amount_per_action: 500 },
    counterpartyAllowlist: ['agt_friend']
  });
  const stranger = await t2gate.evaluate({
    action: 'purchase',
    resource: 'order:x',
    amount: 100,
    delegationId: allowlisted.delegation_id,
    counterpartyAgentId: 'agt_stranger'
  });
  assert.equal(stranger.decision, 'DENY');
  assert.ok(stranger.reason.includes('白名单'));

  const trustRevoked = new TrustLayer();
  trustRevoked.anchors.register({ anchorId: 'anc_r', type: 'mobile_realname', subjectRef: 'P_R', verified: true });
  trustRevoked.agents.create({ agentId: 'agt_r', name: 'r', ownerPrincipalId: 'P_R', anchorId: 'anc_r' });
  const dlgRevoked = trustRevoked.delegations.create({
    grantorPrincipal: 'P_R',
    granteeAgentId: 'agt_r',
    scopes: [{ resource: '*', actions: ['purchase'] }],
    limits: { max_amount_per_action: 100 }
  });
  trustRevoked.delegations.revoke(dlgRevoked.delegation_id, { by: 'P_R', reason: '疑似滥用' });
  const rgate = new TrustGate({ trust: trustRevoked, agentId: 'agt_r' });
  const revoked = await rgate.evaluate({ action: 'purchase', resource: 'x', amount: 50, delegationId: dlgRevoked.delegation_id });
  assert.equal(revoked.decision, 'DENY');
  assert.ok(revoked.reason.includes('撤销'));

  const impersonate = await gate.evaluate({ action: 'send_message_as_human', resource: 'chat:x', delegationId: dlg });
  assert.equal(impersonate.decision, 'DENY');
  assert.equal(impersonate.code, 'E_NO_IMPERSONATION');
  assert.equal(impersonate.checks[0].check, 'impersonation');
  assert.equal(impersonate.checks[0].ok, false);
});

test('公证规则天花板：本地委托放行 800，公证规则 500 照样 DENY（HTTP 公证处回归）', async () => {
  const notarySrv = createNotaryServer({ notary: new TrustNotary(), token: NOTARY_TOKEN });
  const notaryBase = await listen(notarySrv);
  try {
    const t = mkTerminal({ agentId: 'agt_c', principal: 'P_C', anchorId: 'anc_c' });
    const notary = new NotaryClient({ baseUrl: notaryBase, token: NOTARY_TOKEN });
    await notary.init();
    const terminal = new TerminalAgent({ trust: t.trust, agentId: 'agt_c', notary });
    await terminal.registerWithNotary();
    await terminal.notarizeRule({ limits: { max_amount_per_action: 500 } });

    const gate = new TrustGate({ trust: t.trust, agentId: 'agt_c', notary });
    const res = await gate.evaluate({
      action: 'purchase',
      resource: 'order:x',
      amount: 800, // 委托上限 800 内，公证规则 500 外
      delegationId: t.delegation.delegation_id
    });
    assert.equal(res.decision, 'DENY');
    assert.equal(res.code, 'E_RULE_CEILING');
    assert.equal(res.approvable, false, '公证天花板不可审批');
    const ceiling = res.checks.find((c) => c.check === 'notary_ceiling');
    assert.equal(ceiling.ok, false, '天花板关卡必须留下拒绝证据');

    const ok = await gate.evaluate({
      action: 'purchase',
      resource: 'order:y',
      amount: 200, // 低于 auto_approve_under(300)，纯看天花板关卡
      delegationId: t.delegation.delegation_id
    });
    assert.equal(ok.decision, 'ALLOW');
    assert.equal(ok.checks.find((c) => c.check === 'notary_ceiling').ok, true, '规则内放行时天花板关卡必须为过');
  } finally {
    await new Promise((resolve) => notarySrv.close(resolve));
  }
});

test('披露检查：is_ai=false 视为隐瞒 AI 身份 → DENY', async () => {
  const t = mkTerminal();
  const gate = new TrustGate({ trust: t.trust, agentId: 'agt_g' });
  const res = await gate.evaluate({
    action: 'purchase',
    resource: 'order:x',
    amount: 100,
    delegationId: t.delegation.delegation_id,
    params: { disclosure: { is_ai: false } }
  });
  assert.equal(res.decision, 'DENY');
  assert.equal(res.code, 'E_DISCLOSURE_INVALID');
});

test('凭证校验：有效凭证过关，伪造凭证 DENY', async () => {
  const t = mkTerminal();
  const gate = new TrustGate({ trust: t.trust, agentId: 'agt_g' });
  const dlg = t.delegation.delegation_id;

  const withCred = await gate.evaluate({
    action: 'purchase',
    resource: 'order:x',
    amount: 100,
    delegationId: dlg,
    credentialCompact: t.cred.compact
  });
  assert.equal(withCred.decision, 'ALLOW');
  assert.ok(withCred.checks.find((c) => c.check === 'credential').detail.includes('锚点'));

  const forged = await gate.evaluate({
    action: 'purchase',
    resource: 'order:x',
    amount: 100,
    delegationId: dlg,
    credentialCompact: 'a.b.c'
  });
  assert.equal(forged.decision, 'DENY');
  assert.equal(forged.code, 'E_CREDENTIAL_INVALID');
});

test('判定全部进审计哈希链，链自检通过', async () => {
  const t = mkTerminal();
  const gate = new TrustGate({ trust: t.trust, agentId: 'agt_g' });
  const dlg = t.delegation.delegation_id;
  await gate.evaluate({ action: 'purchase', resource: 'order:a', amount: 100, delegationId: dlg });
  await gate.evaluate({ action: 'purchase', resource: 'order:b', amount: 900, delegationId: dlg });
  const check = t.trust.verifyAudit();
  assert.equal(check.ok, true);
  assert.ok(check.count >= 2);
});

test('HTTP 服务化：/health + /evaluate 真走网络，AOS 侧调用形状可用', async () => {
  const t = mkTerminal({ agentId: 'agt_http', principal: 'P_HTTP', anchorId: 'anc_http' });
  const gate = new TrustGate({ trust: t.trust, agentId: 'agt_http' });
  const srv = createGateServer({ gate, token: GATE_TOKEN });
  const base = await listen(srv);
  try {
    const health = await (await fetch(base + '/health')).json();
    assert.equal(health.ok, true);
    assert.equal(health.agent_id, 'agt_http');
    assert.equal(health.service, 'trust-gate');

    const res = await fetch(base + '/evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + GATE_TOKEN },
      body: JSON.stringify({
        action: 'purchase',
        resource: 'order:net-1',
        amount: 100,
        delegation_id: t.delegation.delegation_id
      })
    });
    const decision = await res.json();
    assert.equal(res.status, 200);
    assert.equal(decision.decision, 'ALLOW');
    assert.ok(decision.signature);
    assert.equal(gate.verifyDecision(decision).ok, true, '网络返回的判定必须可验签');

    // DENY 形状也走网络返回（判定不是异常，是正常结论）
    const denied = await (
      await fetch(base + '/evaluate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + GATE_TOKEN },
        body: JSON.stringify({ action: 'purchase', resource: 'x', amount: 900, delegation_id: t.delegation.delegation_id })
      })
    ).json();
    assert.equal(denied.decision, 'DENY');
    assert.equal(denied.approvable, false);

    // 坏请求 → 错误码
    const bad = await (
      await fetch(base + '/evaluate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + GATE_TOKEN },
        body: 'not-json'
      })
    ).json();
    assert.equal(bad.error.code, 'E_GATE_INVALID');

    const missing = await (
      await fetch(base + '/evaluate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + GATE_TOKEN },
        body: JSON.stringify({ resource: 'x' })
      })
    ).json();
    assert.equal(missing.error.code, 'E_GATE_INVALID');

    const notFound = await (
      await fetch(base + '/nope', { headers: { Authorization: 'Bearer ' + GATE_TOKEN } })
    ).json();
    assert.equal(notFound.error.code, 'E_ROUTE_NOT_FOUND');
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});
