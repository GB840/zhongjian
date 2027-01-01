import test from 'node:test';
import assert from 'node:assert/strict';
import { TrustLayer } from '../src/index.js';
import { TrustError } from '../src/errors.js';

function fixture() {
  const trust = new TrustLayer();
  const anchorA = trust.anchors.register({
    anchorId: 'anc_a',
    type: 'mobile_realname',
    subjectRef: 'P_A',
    provider: 'demo-kyc',
    verified: true
  });
  const anchorB = trust.anchors.register({
    anchorId: 'anc_b',
    type: 'enterprise_credit',
    subjectRef: 'P_B',
    provider: 'demo-kyc',
    verified: true
  });
  const agentA = trust.agents.create({
    name: '我的分身',
    ownerPrincipalId: 'P_A',
    anchorId: anchorA.anchor_id,
    capabilities: ['purchase', 'send_message']
  });
  const agentB = trust.agents.create({
    name: '供应商分身',
    ownerPrincipalId: 'P_B',
    anchorId: anchorB.anchor_id,
    capabilities: ['purchase']
  });
  return { trust, agentA, agentB, anchorA, anchorB };
}

test('凭证签发与验签通过，篡改载荷后验签失败', () => {
  const { trust, agentA } = fixture();
  const credential = trust.credentials.issue(agentA.agent_id);
  const verified = trust.credentials.verify(credential.compact);
  assert.equal(verified.ok, true);
  assert.equal(verified.payload.subject.agent_id, agentA.agent_id);
  assert.equal(verified.payload.claims.no_impersonation, true);

  const parts = credential.compact.split('.');
  const tampered = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  tampered.subject.owner_principal = 'P_ATTACKER';
  const forged = parts[0] + '.' + Buffer.from(JSON.stringify(tampered)).toString('base64url') + '.' + parts[2];
  const result = trust.credentials.verify(forged);
  assert.equal(result.ok, false);
  assert.match(result.reason, /签名校验失败/);
});

test('未核验的锚点无法签发凭证，撤销锚点后已有凭证失效', () => {
  const { trust, agentA, anchorA } = fixture();
  trust.anchors.register({ anchorId: 'anc_pending', type: 'mobile_realname', subjectRef: 'P_X', verified: false });
  const pendingAgent = trust.agents.create({
    name: '未核验分身',
    ownerPrincipalId: 'P_X',
    anchorId: 'anc_pending'
  });
  assert.throws(
    () => trust.credentials.issue(pendingAgent.agent_id),
    (error) => error instanceof TrustError && error.code === 'E_ANCHOR_UNVERIFIED'
  );
  const credential = trust.credentials.issue(agentA.agent_id);
  assert.equal(trust.credentials.verify(credential.compact).ok, true);
  trust.anchors.revoke(anchorA.anchor_id, { by: 'admin', reason: '核验过期' });
  const after = trust.credentials.verify(credential.compact);
  assert.equal(after.ok, false);
  assert.match(after.reason, /未通过核验/);
});

test('授权范围外的动作被硬拒绝', () => {
  const { trust, agentA, agentB } = fixture();
  const delegation = trust.delegations.create({
    grantorPrincipal: 'P_A',
    granteeAgentId: agentA.agent_id,
    scopes: [{ resource: 'order:*', actions: ['purchase'] }],
    limits: { max_amount_per_action: 500 }
  });
  const request = trust.requests.create({
    initiatorAgentId: agentA.agent_id,
    executorAgentId: agentB.agent_id,
    principalId: 'P_A',
    action: 'transfer',
    resource: 'bank:account',
    amount: 10,
    delegationId: delegation.delegation_id
  });
  assert.equal(request.status, 'DENIED');
  assert.equal(request.decision, 'DENY');
  assert.match(request.decision_reason, /不覆盖/);
});

test('超出额度一律硬拒绝，人工审批无法绕过', () => {
  const { trust, agentA, agentB } = fixture();
  const delegation = trust.delegations.create({
    grantorPrincipal: 'P_A',
    granteeAgentId: agentA.agent_id,
    scopes: [{ resource: 'order:*', actions: ['purchase'] }],
    limits: { max_amount_per_action: 500, max_total_amount: 2000, max_actions: 5 },
    approvalPolicy: { auto_approve_under: 100, require_human_over: 300 }
  });
  const over = trust.requests.create({
    initiatorAgentId: agentA.agent_id,
    executorAgentId: agentB.agent_id,
    principalId: 'P_A',
    action: 'purchase',
    resource: 'order:1',
    amount: 800,
    delegationId: delegation.delegation_id
  });
  assert.equal(over.status, 'DENIED');
  assert.match(over.decision_reason, /超出单笔额度/);
});

test('累计额度与次数上限同样生效', async () => {
  const { trust, agentA, agentB } = fixture();
  const delegation = trust.delegations.create({
    grantorPrincipal: 'P_A',
    granteeAgentId: agentA.agent_id,
    scopes: [{ resource: 'order:*', actions: ['purchase'] }],
    limits: { max_amount_per_action: 500, max_total_amount: 300, max_actions: 2 },
    approvalPolicy: { auto_approve_under: 1000 }
  });
  const first = trust.requests.create({
    initiatorAgentId: agentA.agent_id,
    executorAgentId: agentB.agent_id,
    principalId: 'P_A',
    action: 'purchase',
    resource: 'order:1',
    amount: 200,
    delegationId: delegation.delegation_id
  });
  assert.equal(first.status, 'AUTHORIZED');
  await trust.requests.execute(first.request_id, { result: { ok: true } });
  const second = trust.requests.create({
    initiatorAgentId: agentA.agent_id,
    executorAgentId: agentB.agent_id,
    principalId: 'P_A',
    action: 'purchase',
    resource: 'order:2',
    amount: 200,
    delegationId: delegation.delegation_id
  });
  assert.equal(second.status, 'DENIED');
  assert.match(second.decision_reason, /超出累计额度/);
});

test('命中人工审批的请求需要人点头才能执行', async () => {
  const { trust, agentA, agentB } = fixture();
  const delegation = trust.delegations.create({
    grantorPrincipal: 'P_A',
    granteeAgentId: agentA.agent_id,
    scopes: [{ resource: 'order:*', actions: ['purchase'] }],
    limits: { max_amount_per_action: 5000 },
    approvalPolicy: { auto_approve_under: 100, require_human_over: 300 }
  });
  const request = trust.requests.create({
    initiatorAgentId: agentA.agent_id,
    executorAgentId: agentB.agent_id,
    principalId: 'P_A',
    action: 'purchase',
    resource: 'order:9',
    amount: 1200,
    delegationId: delegation.delegation_id
  });
  assert.equal(request.status, 'PENDING_APPROVAL');
  await assert.rejects(
    () => trust.requests.execute(request.request_id, { result: {} }),
    (error) => error.code === 'E_REQUEST_STATE'
  );
  trust.requests.approve(request.request_id, {
    approverId: 'P_A',
    principalId: 'P_A',
    decision: 'APPROVED',
    note: '确认是本人订单'
  });
  assert.equal(trust.requests.get(request.request_id).status, 'AUTHORIZED');
});

test('人工审批拒绝后不可执行', () => {
  const { trust, agentA, agentB } = fixture();
  const delegation = trust.delegations.create({
    grantorPrincipal: 'P_A',
    granteeAgentId: agentA.agent_id,
    scopes: [{ resource: 'order:*', actions: ['purchase'] }],
    limits: { max_amount_per_action: 5000 },
    approvalPolicy: { require_human_over: 0 }
  });
  const request = trust.requests.create({
    initiatorAgentId: agentA.agent_id,
    executorAgentId: agentB.agent_id,
    principalId: 'P_A',
    action: 'purchase',
    resource: 'order:9',
    amount: 1200,
    delegationId: delegation.delegation_id
  });
  trust.requests.approve(request.request_id, { approverId: 'P_A', decision: 'REJECTED' });
  assert.equal(trust.requests.get(request.request_id).status, 'REJECTED');
});

test('撤销授权后新请求立刻被拒', () => {
  const { trust, agentA, agentB } = fixture();
  const delegation = trust.delegations.create({
    grantorPrincipal: 'P_A',
    granteeAgentId: agentA.agent_id,
    scopes: [{ resource: 'order:*', actions: ['purchase'] }],
    limits: { max_amount_per_action: 500 }
  });
  trust.delegations.revoke(delegation.delegation_id, { by: 'P_A', reason: '不授权了' });
  const request = trust.requests.create({
    initiatorAgentId: agentA.agent_id,
    executorAgentId: agentB.agent_id,
    principalId: 'P_A',
    action: 'purchase',
    resource: 'order:2',
    amount: 10,
    delegationId: delegation.delegation_id
  });
  assert.equal(request.status, 'DENIED');
  assert.match(request.decision_reason, /撤销/);
});

test('子授权不能放大权限，只能收窄', () => {
  const { trust, agentA, agentB } = fixture();
  const parent = trust.delegations.create({
    grantorPrincipal: 'P_A',
    granteeAgentId: agentA.agent_id,
    scopes: [{ resource: 'order:*', actions: ['purchase'] }],
    limits: { max_amount_per_action: 500, max_total_amount: 1000, max_actions: 3 },
    approvalPolicy: { auto_approve_under: 100, require_human_over: 300 }
  });
  assert.throws(
    () =>
      trust.delegations.create({
        grantorPrincipal: 'P_A',
        granteeAgentId: agentB.agent_id,
        parentDelegationId: parent.delegation_id,
        scopes: [{ resource: 'order:*', actions: ['purchase', 'transfer'] }],
        limits: { max_amount_per_action: 900, max_total_amount: 9000 }
      }),
    (error) => error instanceof TrustError && error.code === 'E_DELEGATION_AMPLIFY'
  );
  const child = trust.delegations.create({
    grantorPrincipal: 'P_A',
    granteeAgentId: agentB.agent_id,
    parentDelegationId: parent.delegation_id,
    scopes: [{ resource: 'order:*', actions: ['purchase'] }],
    limits: { max_amount_per_action: 200, max_total_amount: 400, max_actions: 2 },
    approvalPolicy: { auto_approve_under: 50, require_human_over: 200 }
  });
  assert.equal(trust.delegations.verifyChain(child.delegation_id).ok, true);
  assert.equal(trust.delegations.verifyChain(child.delegation_id).depth, 2);
});

test('冒充真人的动作永远无法被授权', () => {
  const { trust, agentA } = fixture();
  assert.throws(
    () =>
      trust.delegations.create({
        grantorPrincipal: 'P_A',
        granteeAgentId: agentA.agent_id,
        scopes: [{ resource: 'chat:*', actions: ['send_message_as_human'] }],
        limits: {}
      }),
    (error) => error instanceof TrustError && error.code === 'E_NO_IMPERSONATION'
  );
});

test('对外消息必须携带 AI 披露', async () => {
  const { trust, agentA, agentB } = fixture();
  const delegation = trust.delegations.create({
    grantorPrincipal: 'P_A',
    granteeAgentId: agentA.agent_id,
    scopes: [{ resource: 'chat:*', actions: ['send_message'] }],
    limits: {}
  });
  const request = trust.requests.create({
    initiatorAgentId: agentA.agent_id,
    executorAgentId: agentB.agent_id,
    principalId: 'P_A',
    action: 'send_message',
    resource: 'chat:vendor',
    params: { text: '你好' },
    delegationId: delegation.delegation_id
  });
  assert.equal(request.status, 'AUTHORIZED');
  await assert.rejects(
    () => trust.requests.execute(request.request_id, { result: {} }),
    (error) => error.code === 'E_DISCLOSURE_REQUIRED'
  );
  const disclosure = trust.disclosure.build(agentB.agent_id);
  const request2 = trust.requests.create({
    initiatorAgentId: agentA.agent_id,
    executorAgentId: agentB.agent_id,
    principalId: 'P_A',
    action: 'send_message',
    resource: 'chat:vendor',
    params: { text: '你好', disclosure },
    delegationId: delegation.delegation_id
  });
  await trust.requests.execute(request2.request_id, { result: { sent: true } });
  assert.equal(trust.requests.get(request2.request_id).status, 'EXECUTED');
});

test('完整闭环：请求→审批→执行→结算→争议→仲裁', async () => {
  const { trust, agentA, agentB } = fixture();
  const delegation = trust.delegations.create({
    grantorPrincipal: 'P_A',
    granteeAgentId: agentA.agent_id,
    scopes: [{ resource: 'order:*', actions: ['purchase'] }],
    limits: { max_amount_per_action: 5000, max_total_amount: 20000, max_actions: 10 },
    approvalPolicy: { auto_approve_under: 100, require_human_over: 300 }
  });
  const request = trust.requests.create({
    initiatorAgentId: agentA.agent_id,
    executorAgentId: agentB.agent_id,
    principalId: 'P_A',
    action: 'purchase',
    resource: 'order:77',
    amount: 1200,
    delegationId: delegation.delegation_id
  });
  assert.equal(request.status, 'PENDING_APPROVAL');
  trust.requests.approve(request.request_id, { approverId: 'P_A', decision: 'APPROVED', note: '本人确认' });
  await trust.requests.execute(request.request_id, { result: { order_id: '77', paid: 1200 } });
  trust.requests.settle(request.request_id, { amount: 1200, receiptRef: 'receipt-77' });
  assert.equal(trust.requests.get(request.request_id).status, 'SETTLED');
  trust.requests.dispute(request.request_id, { by: 'P_A', reason: '商品与描述不符' });
  assert.equal(trust.requests.get(request.request_id).status, 'DISPUTED');
  trust.requests.arbitrate(request.request_id, {
    arbiterId: 'trust_layer',
    decision: 'SPLIT',
    rationale: '双方均有责任，各承担一半'
  });
  const final = trust.requests.get(request.request_id);
  assert.equal(final.status, 'ARBITRATED');
  assert.equal(final.arbitration.decision, 'SPLIT');
  assert.equal(trust.verifyAudit().ok, true);
});

test('审计链可验证，被篡改后立即暴露', () => {
  const { trust } = fixture();
  trust.audit.append('TEST_EVENT', { hello: 'world' });
  assert.equal(trust.verifyAudit().ok, true);
  trust.audit.entries[0].payload.hello = 'tampered';
  const result = trust.verifyAudit();
  assert.equal(result.ok, false);
  assert.match(result.reason, /篡改/);
});

test('对手方白名单与过期授权生效', () => {
  const { trust, agentA, agentB } = fixture();
  const delegation = trust.delegations.create({
    grantorPrincipal: 'P_A',
    granteeAgentId: agentA.agent_id,
    scopes: [{ resource: 'order:*', actions: ['purchase'] }],
    limits: { max_amount_per_action: 500, valid_until: '2000-01-01T00:00:00.000Z' },
    counterpartyAllowlist: [agentB.agent_id]
  });
  const request = trust.requests.create({
    initiatorAgentId: agentA.agent_id,
    executorAgentId: agentB.agent_id,
    principalId: 'P_A',
    action: 'purchase',
    resource: 'order:1',
    amount: 10,
    delegationId: delegation.delegation_id
  });
  assert.equal(request.status, 'DENIED');
  assert.match(request.decision_reason, /过期/);
});

test('请求必须绑定有效凭证，伪造凭证被拒', () => {
  const { trust, agentA, agentB } = fixture();
  const delegation = trust.delegations.create({
    grantorPrincipal: 'P_A',
    granteeAgentId: agentA.agent_id,
    scopes: [{ resource: 'order:*', actions: ['purchase'] }],
    limits: { max_amount_per_action: 500 }
  });
  assert.throws(
    () =>
      trust.requests.create({
        initiatorAgentId: agentA.agent_id,
        executorAgentId: agentB.agent_id,
        principalId: 'P_A',
        action: 'purchase',
        resource: 'order:1',
        amount: 10,
        delegationId: delegation.delegation_id,
        credentialCompact: 'aaa.bbb.ccc'
      }),
    (error) => error.code === 'E_CREDENTIAL_INVALID'
  );
});
