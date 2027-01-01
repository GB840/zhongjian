import { test } from 'node:test';
import assert from 'node:assert/strict';

import { TrustLayer, TrustError, EscrowRegistry } from '../src/index.js';

function assertTrustError(fn, code) {
  assert.throws(fn, (err) => err instanceof TrustError && err.code === code, '期望错误码 ' + code);
}

/** 造一套最小信任环境：客户 agt_a（P_A）+ 承接方 agt_b（P_B） */
function makeTrust() {
  const trust = new TrustLayer();
  trust.anchors.register({ anchorId: 'anc_a', type: 'mobile_realname', subjectRef: 'P_A', verified: true });
  trust.anchors.register({ anchorId: 'anc_b', type: 'enterprise_credit', subjectRef: 'P_B', verified: true });
  trust.agents.create({ agentId: 'agt_a', name: '客户分身', ownerPrincipalId: 'P_A', anchorId: 'anc_a' });
  trust.agents.create({ agentId: 'agt_b', name: '承接分身', ownerPrincipalId: 'P_B', anchorId: 'anc_b' });
  return trust;
}

function makeEscrow(trust) {
  return new EscrowRegistry({ audit: trust.audit, agents: trust.agents });
}

function postTask(escrow, overrides = {}) {
  return escrow.post({
    clientAgentId: 'agt_a',
    providerAgentId: 'agt_b',
    title: '整理 500 条客户反馈为结构化表格',
    amount: 120,
    acceptance: { min_rows: 500, fields: ['反馈ID', '分类', '情绪', '建议动作'] },
    ...overrides
  });
}

test('担保交易正常闭环：要约→接单→托管→交付→验收→放款', () => {
  const trust = makeTrust();
  const escrow = makeEscrow(trust);
  const task = postTask(escrow);
  assert.equal(task.status, 'OFFERED');

  escrow.accept(task.task_id, { by: 'agt_b' });
  assert.equal(task.status, 'ACCEPTED');

  escrow.fund(task.task_id, { by: 'P_A', fundingRef: 'pay_001' });
  assert.equal(task.status, 'FUNDED');
  assert.equal(task.escrow.amount, 120);

  escrow.deliver(task.task_id, { by: 'agt_b', artifact: { rows: 500, file: 'feedback.csv' } });
  assert.equal(task.status, 'DELIVERED');
  assert.ok(task.delivery.artifact_hash.match(/^[0-9a-f]{64}$/));

  escrow.acceptDelivery(task.task_id, { by: 'agt_a', note: '500 行齐全，字段符合验收标准' });
  assert.equal(task.status, 'ACCEPTED_DELIVERY');

  escrow.release(task.task_id, { by: 'agt_a' });
  assert.equal(task.status, 'RELEASED');
  assert.equal(task.settlement.outcome, 'RELEASED');
  assert.equal(task.settlement.amount, 120);
  assert.equal(task.settlement.payee, 'P_B');

  const ledger = escrow.ledgerOf(task.task_id);
  assert.deepEqual(ledger.map((e) => e.event), ['ESCROW_FUNDED', 'ESCROW_RELEASED']);
  assert.equal(ledger[1].held, 0);
  assert.equal(escrow.summary().released, 120);
});

test('非法迁移全被挡：托管前不能交付、未验收不能放款、重复操作被拒', () => {
  const trust = makeTrust();
  const escrow = makeEscrow(trust);
  const task = postTask(escrow);

  assertTrustError(() => escrow.deliver(task.task_id, { by: 'agt_b', artifact: {} }), 'E_ESCROW_STATE');
  assertTrustError(() => escrow.release(task.task_id, { by: 'agt_a' }), 'E_ESCROW_STATE');
  assertTrustError(() => escrow.acceptDelivery(task.task_id, { by: 'agt_a' }), 'E_ESCROW_STATE');
  assertTrustError(() => escrow.fund(task.task_id, { by: 'P_A', fundingRef: 'pay_002' }), 'E_ESCROW_STATE');

  escrow.accept(task.task_id, { by: 'agt_b' });
  escrow.fund(task.task_id, { by: 'P_A' });
  escrow.deliver(task.task_id, { by: 'agt_b', artifact: { rows: 500 } });
  assertTrustError(() => escrow.deliver(task.task_id, { by: 'agt_b', artifact: { rows: 501 } }), 'E_ESCROW_STATE');
  assertTrustError(() => escrow.release(task.task_id, { by: 'agt_a' }), 'E_ESCROW_STATE');

  // 交付物哈希绑定：验收引用的就是交付那一刻的哈希
  escrow.acceptDelivery(task.task_id, { by: 'agt_a' });
  const hashAtDelivery = task.delivery.artifact_hash;
  escrow.release(task.task_id, { by: 'agt_a' });
  assert.equal(task.delivery.artifact_hash, hashAtDelivery);
});

test('角色权限：只有承接方能交付，只有客户能托管/验收/放款，冒名被拒', () => {
  const trust = makeTrust();
  const escrow = makeEscrow(trust);
  const task = postTask(escrow);

  assertTrustError(() => escrow.accept(task.task_id, { by: 'agt_a' }), 'E_ESCROW_ROLE');
  assertTrustError(() => escrow.fund(task.task_id, { by: 'agt_b' }), 'E_ESCROW_ROLE');
  assertTrustError(() => escrow.accept(task.task_id, { by: 'agt_ghost' }), 'E_ESCROW_ROLE');

  escrow.accept(task.task_id, { by: 'agt_b' });
  escrow.fund(task.task_id, { by: 'agt_a' });
  assertTrustError(() => escrow.deliver(task.task_id, { by: 'agt_a', artifact: {} }), 'E_ESCROW_ROLE');
  assertTrustError(() => escrow.deliver(task.task_id, { by: 'P_B_冒名', artifact: {} }), 'E_ESCROW_ROLE');

  escrow.deliver(task.task_id, { by: 'agt_b', artifact: { ok: 1 } });
  assertTrustError(() => escrow.acceptDelivery(task.task_id, { by: 'agt_b' }), 'E_ESCROW_ROLE');
  assertTrustError(() => escrow.release(task.task_id, { by: 'agt_b' }), 'E_ESCROW_ROLE');

  // 主人可以替自己的分身操作（by = principal 也可）
  assert.doesNotThrow(() => escrow.acceptDelivery(task.task_id, { by: 'P_A' }));
});

test('争议→仲裁有出口：承接方胜放款、客户胜退款、SPLIT 部分放款', () => {
  const trust = makeTrust();
  const escrow = makeEscrow(trust);

  // 路径一：客户质疑，仲裁裁承接方胜 → 放款
  const t1 = postTask(escrow, { title: '任务一' });
  escrow.accept(t1.task_id, { by: 'agt_b' });
  escrow.fund(t1.task_id, { by: 'agt_a' });
  escrow.deliver(t1.task_id, { by: 'agt_b', artifact: { ok: 1 } });
  escrow.dispute(t1.task_id, { by: 'agt_a', reason: '认为格式不符' });
  assert.equal(t1.status, 'DISPUTED');
  escrow.arbitrate(t1.task_id, { arbiterId: 'arb_1', decision: 'EXECUTOR_FAVORED', rationale: '交付符合验收标准' });
  assert.equal(t1.status, 'ARBITRATED');
  escrow.release(t1.task_id, { by: 'agt_a' });
  assert.equal(t1.status, 'RELEASED');

  // 路径二：交付不合格，仲裁裁客户胜 → 退款
  const t2 = postTask(escrow, { title: '任务二', amount: 80 });
  escrow.accept(t2.task_id, { by: 'agt_b' });
  escrow.fund(t2.task_id, { by: 'agt_a' });
  escrow.deliver(t2.task_id, { by: 'agt_b', artifact: { rows: 30 } });
  escrow.dispute(t2.task_id, { by: 'agt_a', reason: '只交付了 30 行，远低于 500' });
  escrow.arbitrate(t2.task_id, { arbiterId: 'arb_1', decision: 'INITIATOR_FAVORED', rationale: '验收标准 500 行只完成 30 行' });
  escrow.refund(t2.task_id, { by: 'agt_a' });
  assert.equal(t2.status, 'REFUNDED');
  assert.equal(t2.settlement.outcome, 'REFUNDED');
  assert.equal(t2.settlement.payee, 'P_A');

  // 路径三：SPLIT 部分放款，且必须给金额
  const t3 = postTask(escrow, { title: '任务三', amount: 100 });
  escrow.accept(t3.task_id, { by: 'agt_b' });
  escrow.fund(t3.task_id, { by: 'agt_a' });
  escrow.deliver(t3.task_id, { by: 'agt_b', artifact: { rows: 250 } });
  escrow.dispute(t3.task_id, { by: 'agt_a', reason: '完成一半' });
  escrow.arbitrate(t3.task_id, { arbiterId: 'arb_1', decision: 'SPLIT', amount: 50, rationale: '按完成比例' });
  assertTrustError(() => escrow.release(t3.task_id, { by: 'agt_a' }), 'E_ESCROW_INVALID');
  escrow.release(t3.task_id, { by: 'agt_a', amount: 50 });
  assert.equal(t3.settlement.amount, 50);

  assertTrustError(
    () => escrow.arbitrate(t3.task_id, { arbiterId: 'arb_1', decision: ' nonsense ' }),
    'E_ARBITRATION_INVALID'
  );
});

test('取消与过期：接单前客户可取消，接单后单方取消被拒', () => {
  const trust = makeTrust();
  const escrow = makeEscrow(trust);

  const t1 = postTask(escrow, { title: '将取消的任务' });
  escrow.cancel(t1.task_id, { by: 'agt_a', reason: '需求变更' });
  assert.equal(t1.status, 'CANCELLED');
  assertTrustError(() => escrow.accept(t1.task_id, { by: 'agt_b' }), 'E_ESCROW_STATE');

  const t2 = postTask(escrow, { title: '将过期的任务' });
  escrow.expire(t2.task_id);
  assert.equal(t2.status, 'EXPIRED');

  const t3 = postTask(escrow, { title: '已接单不可单方取消' });
  escrow.accept(t3.task_id, { by: 'agt_b' });
  assertTrustError(() => escrow.cancel(t3.task_id, { by: 'agt_a' }), 'E_ESCROW_STATE');
});

test('入参校验：客户=承接方、非正金额、缺 title 全部拒绝', () => {
  const trust = makeTrust();
  const escrow = makeEscrow(trust);

  assertTrustError(
    () => escrow.post({ clientAgentId: 'agt_a', providerAgentId: 'agt_a', title: 'x', amount: 1 }),
    'E_ESCROW_INVALID'
  );
  assertTrustError(
    () => escrow.post({ clientAgentId: 'agt_a', providerAgentId: 'agt_b', title: 'x', amount: 0 }),
    'E_ESCROW_INVALID'
  );
  assertTrustError(
    () => escrow.post({ clientAgentId: 'agt_a', providerAgentId: 'agt_b', title: '', amount: 1 }),
    'E_ESCROW_INVALID'
  );
  assertTrustError(
    () => escrow.post({ clientAgentId: 'agt_ghost', providerAgentId: 'agt_b', title: 'x', amount: 1 }),
    'E_AGENT_NOT_FOUND'
  );
});

test('requests 状态机死胡同已修复：仲裁后可结算可退款', async () => {
  const trust = makeTrust();
  const cred = trust.credentials.issue('agt_a');
  const dlg = trust.delegations.create({
    grantorPrincipal: 'P_A',
    granteeAgentId: 'agt_a',
    scopes: [{ resource: 'order:*', actions: ['purchase'] }],
    limits: { max_amount_per_action: 800, max_total_amount: 2000, max_actions: 10 },
    approvalPolicy: { auto_approve_under: 1000, require_human_over: 300 }
  });

  const mkRequest = () =>
    trust.requests.create({
      initiatorAgentId: 'agt_a',
      executorAgentId: 'agt_b',
      principalId: 'P_A',
      action: 'purchase',
      resource: 'order:x',
      amount: 100,
      delegationId: dlg.delegation_id,
      credentialCompact: cred.compact
    });

  // 路径一：仲裁裁执行方胜 → 结算放款
  const r1 = mkRequest();
  assert.equal(r1.status, 'AUTHORIZED');
  await trust.requests.execute(r1.request_id, { result: { ok: true } });
  trust.requests.dispute(r1.request_id, { by: 'P_A', reason: '质量争议' });
  trust.requests.arbitrate(r1.request_id, { arbiterId: 'arb_1', decision: 'EXECUTOR_FAVORED' });
  trust.requests.settle(r1.request_id, { amount: 100 });
  assert.equal(r1.status, 'SETTLED');

  // 路径二：仲裁裁发起方胜 → 退款
  const r2 = mkRequest();
  await trust.requests.execute(r2.request_id, { result: { ok: true } });
  trust.requests.dispute(r2.request_id, { by: 'P_A', reason: '交付不符' });
  trust.requests.arbitrate(r2.request_id, { arbiterId: 'arb_1', decision: 'INITIATOR_FAVORED' });
  trust.requests.refund(r2.request_id, { amount: 100 });
  assert.equal(r2.status, 'REFUNDED');
  assert.equal(r2.settlement.kind, 'REFUND');

  // 未仲裁不能退款
  const r3 = mkRequest();
  await trust.requests.execute(r3.request_id, { result: { ok: true } });
  assertTrustError(() => trust.requests.refund(r3.request_id, { amount: 100 }), 'E_REQUEST_STATE');
});
