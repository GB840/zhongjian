import { test } from 'node:test';
import assert from 'node:assert/strict';

import { TrustLayer, TrustError, EscrowRegistry, AttestationRegistry, ATTESTABLE_OUTCOMES } from '../src/index.js';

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

/** 跑到 RELEASED 终态的正常闭环任务。 */
function completedTask(escrow, overrides = {}) {
  const task = escrow.post({
    clientAgentId: 'agt_a',
    providerAgentId: 'agt_b',
    title: '整理 500 条客户反馈为结构化表格',
    amount: 120,
    acceptance: { min_rows: 500, fields: ['反馈ID', '分类', '情绪', '建议动作'] },
    ...overrides
  });
  escrow.accept(task.task_id, { by: 'agt_b' });
  escrow.fund(task.task_id, { by: 'P_A', fundingRef: 'pay_001' });
  escrow.deliver(task.task_id, { by: 'agt_b', artifact: { rows: 500, file: 'feedback.csv' } });
  escrow.acceptDelivery(task.task_id, { by: 'agt_a', note: '500 行齐全' });
  escrow.release(task.task_id, { by: 'agt_a' });
  return task;
}

/** 跑到 REFUNDED 终态的仲裁退款任务。 */
function refundedTask(escrow) {
  const task = escrow.post({
    clientAgentId: 'agt_a',
    providerAgentId: 'agt_b',
    title: '撰写 30 篇短视频脚本',
    amount: 90
  });
  escrow.accept(task.task_id, { by: 'agt_b' });
  escrow.fund(task.task_id, { by: 'P_A', fundingRef: 'pay_002' });
  escrow.deliver(task.task_id, { by: 'agt_b', artifact: { scripts: 12 } });
  escrow.dispute(task.task_id, { by: 'agt_a', reason: '只交 12 篇，约定 30 篇' });
  escrow.arbitrate(task.task_id, { arbiterId: 'notary_panel', decision: 'INITIATOR_FAVORED', rationale: '交付量严重不足' });
  escrow.refund(task.task_id, { by: 'agt_a' });
  return task;
}

test('中间态不可签发：只有 RELEASED/REFUNDED 终态可出凭证', () => {
  const trust = makeTrust();
  const escrow = new EscrowRegistry({ audit: trust.audit, agents: trust.agents });
  const att = new AttestationRegistry({ escrow, agents: trust.agents, audit: trust.audit });
  const task = escrow.post({ clientAgentId: 'agt_a', providerAgentId: 'agt_b', title: 'x', amount: 10 });
  assertTrustError(() => att.coreOf(task.task_id), 'E_ATTEST_STATE');

  escrow.accept(task.task_id, { by: 'agt_b' });
  escrow.fund(task.task_id, { by: 'P_A' });
  escrow.deliver(task.task_id, { by: 'agt_b', artifact: { a: 1 } });
  assertTrustError(() => att.coreOf(task.task_id), 'E_ATTEST_STATE');
});

test('正常闭环签发：RELEASED 凭证双签可离线验证', () => {
  const trust = makeTrust();
  const escrow = new EscrowRegistry({ audit: trust.audit, agents: trust.agents });
  const att = new AttestationRegistry({ escrow, agents: trust.agents, audit: trust.audit });
  const task = completedTask(escrow);

  const { compact, payload } = att.issue(task.task_id);
  assert.equal(payload.core.outcome, 'RELEASED');
  assert.equal(payload.core.task.amount, 120);
  assert.match(payload.core.deliverable.artifact_hash, /^[0-9a-f]{64}$/);
  assert.match(payload.core.acceptance_digest, /^[0-9a-f]{64}$/);
  assert.equal(payload.signatures.length, 2);

  const result = att.verify(compact);
  assert.equal(result.ok, true);
});

test('单签拒绝：缺任一交易方签名无法组装', () => {
  const trust = makeTrust();
  const escrow = new EscrowRegistry({ audit: trust.audit, agents: trust.agents });
  const att = new AttestationRegistry({ escrow, agents: trust.agents, audit: trust.audit });
  const task = completedTask(escrow);
  const { core, coreHash } = att.coreOf(task.task_id);

  assertTrustError(() => att.assemble(core, []), 'E_ATTEST_SIGNATURE');
  assertTrustError(() => att.assemble(core, [att.signCore(coreHash, 'agt_a')]), 'E_ATTEST_SIGNATURE');
});

test('冒名签名拒绝：非交易方（外部 agent）签了也不算', () => {
  const trust = makeTrust();
  trust.anchors.register({ anchorId: 'anc_x', type: 'mobile_realname', subjectRef: 'P_X', verified: true });
  trust.agents.create({ agentId: 'agt_x', name: '无关分身', ownerPrincipalId: 'P_X', anchorId: 'anc_x' });
  const escrow = new EscrowRegistry({ audit: trust.audit, agents: trust.agents });
  const att = new AttestationRegistry({ escrow, agents: trust.agents, audit: trust.audit });
  const task = completedTask(escrow);
  const { core, coreHash } = att.coreOf(task.task_id);

  assertTrustError(() => att.assemble(core, [att.signCore(coreHash, 'agt_x'), att.signCore(coreHash, 'agt_b')]), 'E_ATTEST_SIGNATURE');
});

test('篡改检出：改结论 / 改金额 / 改交付哈希 / 改签名，任一改动 verify 都失败', () => {
  const trust = makeTrust();
  const escrow = new EscrowRegistry({ audit: trust.audit, agents: trust.agents });
  const att = new AttestationRegistry({ escrow, agents: trust.agents, audit: trust.audit });
  const task = completedTask(escrow);
  const { compact } = att.issue(task.task_id);
  const decode = (c) => JSON.parse(Buffer.from(c.split('.')[1], 'base64url').toString('utf8'));
  const reencode = (payload) => {
    const header = compact.split('.')[0];
    return header + '.' + Buffer.from(JSON.stringify(payload)).toString('base64url');
  };

  const base = decode(compact);

  // 改结论 RELEASED → REFUNDED
  const tampered1 = { ...base, core: { ...base.core, outcome: 'REFUNDED' } };
  assert.equal(att.verify(reencode(tampered1)).ok, false);

  // 改金额
  const tampered2 = { ...base, core: { ...base.core, settlement: { ...base.core.settlement, amount: 999 } } };
  assert.equal(att.verify(reencode(tampered2)).ok, false);

  // 改交付哈希
  const tampered3 = {
    ...base,
    core: { ...base.core, deliverable: { ...base.core.deliverable, artifact_hash: 'f'.repeat(64) } }
  };
  assert.equal(att.verify(reencode(tampered3)).ok, false);

  // 改一份签名
  const tampered4 = { ...base, signatures: [base.signatures[0], { ...base.signatures[1], signature: 'AAA=' }] };
  assert.equal(att.verify(reencode(tampered4)).ok, false);

  // 抽掉一份签名
  const tampered5 = { ...base, signatures: [base.signatures[0]] };
  assert.equal(att.verify(reencode(tampered5)).ok, false);
});

test('交付物复验：传入原文重算哈希，相符通过、被调包拒绝', () => {
  const trust = makeTrust();
  const escrow = new EscrowRegistry({ audit: trust.audit, agents: trust.agents });
  const att = new AttestationRegistry({ escrow, agents: trust.agents, audit: trust.audit });
  const task = completedTask(escrow);
  const { compact } = att.issue(task.task_id);

  // 原件复验通过
  assert.equal(att.verify(compact, { artifact: { rows: 500, file: 'feedback.csv' } }).ok, true);
  // 调包（内容不同但哈希声明还是凭证里的）→ 拒
  const result = att.verify(compact, { artifact: { rows: 12, file: 'feedback.csv' } });
  assert.equal(result.ok, false);
  assert.match(result.reason, /交付物复验失败/);
});

test('仲裁退款路径：REFUNDED 凭证带仲裁记录，可签发可验证', () => {
  const trust = makeTrust();
  const escrow = new EscrowRegistry({ audit: trust.audit, agents: trust.agents });
  const att = new AttestationRegistry({ escrow, agents: trust.agents, audit: trust.audit });
  const task = refundedTask(escrow);

  const { compact, payload } = att.issue(task.task_id);
  assert.equal(payload.core.outcome, 'REFUNDED');
  assert.equal(payload.core.arbitration.decision, 'INITIATOR_FAVORED');
  assert.equal(payload.core.settlement.amount, 90);
  assert.equal(att.verify(compact).ok, true);
});

test('签发入审计链：ATTESTATION_ISSUED 事件可查', () => {
  const trust = makeTrust();
  const escrow = new EscrowRegistry({ audit: trust.audit, agents: trust.agents });
  const att = new AttestationRegistry({ escrow, agents: trust.agents, audit: trust.audit });
  const task = completedTask(escrow);
  att.issue(task.task_id);

  const found = trust.audit.entries.find((e) => e.type === 'ATTESTATION_ISSUED');
  assert.ok(found, '审计链里应有 ATTESTATION_ISSUED 事件');
  assert.equal(found.payload.task_id, task.task_id);
  assert.equal(found.payload.outcome, 'RELEASED');
});

test('跨平台离线验证：全新实例只带登记簿公钥（registerRemote）即可验证', () => {
  const trustA = makeTrust();
  const escrowA = new EscrowRegistry({ audit: trustA.audit, agents: trustA.agents });
  const attA = new AttestationRegistry({ escrow: escrowA, agents: trustA.agents, audit: trustA.audit });
  const task = completedTask(escrowA);
  const { compact } = attA.issue(task.task_id);

  // 平台 B：与 A 零共享内存，公钥只来自登记簿拉取的 Agent Card
  const trustB = new TrustLayer();
  trustB.agents.registerRemote({ card: trustA.agents.card('agt_a') });
  trustB.agents.registerRemote({ card: trustA.agents.card('agt_b') });
  const attB = new AttestationRegistry({
    escrow: new EscrowRegistry({ audit: trustB.audit, agents: trustB.agents }),
    agents: trustB.agents,
    audit: trustB.audit
  });
  const result = attB.verify(compact);
  assert.equal(result.ok, true);
  assert.equal(result.payload.core.outcome, 'RELEASED');

  // 公钥不符的登记簿（key conflict / 错公钥）会验不出来
  const trustC = new TrustLayer();
  trustC.agents.registerRemote({ card: { ...trustA.agents.card('agt_a') } });
  trustC.agents.registerRemote({
    card: { ...trustA.agents.card('agt_b'), public_key: trustA.agents.card('agt_a').public_key }
  });
  const attC = new AttestationRegistry({
    escrow: new EscrowRegistry({ audit: trustC.audit, agents: trustC.agents }),
    agents: trustC.agents,
    audit: trustC.audit
  });
  assert.equal(attC.verify(compact).ok, false);
});

test('常量导出：ATTESTABLE_OUTCOMES 只含两个终态', () => {
  assert.deepEqual([...ATTESTABLE_OUTCOMES], ['RELEASED', 'REFUNDED']);
});
