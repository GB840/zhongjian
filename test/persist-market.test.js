import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createDataLayer } from '../server/data-layer.js';
import { TrustError } from '../src/index.js';

/**
 * 应用数据层落盘（createDataLayer）回归：
 * escrow / 市场 / 存证凭证 / 分身密钥重启不丢，审计链与凭证自校验，被改拒绝启动。
 */
function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'zj-appstore-'));
}

/** 走一笔完整的真实交易：挂牌 → 发需求 → 报价 → 成单 → 托管 → 交付 → 验收 → 放款 → 评分 → 签发凭证。 */
function seedDeal(layer) {
  const { trust, market, escrow, attestations } = layer;
  const a1 = trust.anchors.register({ anchorId: 'anc_x1', type: 'enterprise_credit', subjectRef: 'P_X1', provider: 'demo-kyc', verified: true });
  const a2 = trust.anchors.register({ anchorId: 'anc_x2', type: 'mobile_realname', subjectRef: 'P_X2', provider: 'demo-kyc', verified: true });
  trust.agents.create({ agentId: 'agt_buyer', name: '买家分身', ownerPrincipalId: 'P_X1', anchorId: a1.anchor_id });
  trust.agents.create({ agentId: 'agt_worker', name: '工人分身', ownerPrincipalId: 'P_X2', anchorId: a2.anchor_id });
  market.publishListing({ agentId: 'agt_worker', skill: 'dev', title: '做个小站', priceMin: 100, priceMax: 200 });
  market.postJob({ clientAgentId: 'agt_buyer', title: '官网重做', requirement: '交付源码与部署说明', budget: 500 });
  const job = [...market.jobs.values()][0];
  market.submitOffer({ jobId: job.job_id, workerAgentId: 'agt_worker', price: 300 });
  const offer = [...market.offers.values()][0];
  const { task } = market.acceptOffer(offer.offer_id, { by: 'agt_buyer' });
  escrow.fund(task.task_id, { by: 'agt_buyer', fundingRef: 'f-1' });
  escrow.deliver(task.task_id, { by: 'agt_worker', artifact: { content: 'site.zip + README' } });
  escrow.acceptDelivery(task.task_id, { by: 'agt_buyer' });
  escrow.release(task.task_id, { by: 'agt_buyer', method: 'escrow_demo', receiptRef: 'r-1' });
  market.rateDeal(task.task_id, { by: 'agt_buyer', rating: 5 });
  attestations.issue(task.task_id);
  return task;
}

test('重启不丢：escrow / 市场 / 凭证 / 信誉 / 分身密钥原样恢复，凭证重启后仍验得过', () => {
  const dir = tmpDir();
  try {
    const l1 = createDataLayer({ dir });
    assert.equal(l1.restored, false);
    const task = seedDeal(l1);
    const auditLen = l1.trust.audit.entries.length;
    const att = l1.attestations.issued.get(task.task_id);
    assert.ok(att, '签发后注册表应有登记');

    const l2 = createDataLayer({ dir });
    assert.equal(l2.restored, true);
    assert.equal(l2.trust.audit.entries.length, auditLen, '审计链条数一致');
    assert.equal(l2.trust.audit.verify().ok, true);

    // escrow：状态机与台账
    const t2 = l2.escrow.get(task.task_id);
    assert.equal(t2.status, 'RELEASED');
    assert.equal(t2.settlement.amount, 300);
    assert.equal(t2.delivery.artifact_hash, task.delivery.artifact_hash);
    assert.equal(l2.escrow.ledgerOf(task.task_id).length, l1.escrow.ledgerOf(task.task_id).length);

    // 市场：需求 / 报价 / 评分 / 信誉
    assert.equal(l2.market.jobs.size, 1);
    assert.equal([...l2.market.jobs.values()][0].status, 'ASSIGNED');
    assert.equal([...l2.market.offers.values()][0].status, 'ACCEPTED');
    assert.equal([...l2.market.ratings.values()][0][0].rating, 5);
    assert.equal(l2.market.reputation('agt_worker').score, 100);

    // 凭证：原样恢复且第三方验证通过
    const att2 = l2.attestations.issued.get(task.task_id);
    assert.equal(att2.payload.id, att.payload.id);
    assert.equal(l2.attestations.verify(att2.compact).ok, true);

    // 分身私钥沿用：重启后还能以同一身份签名，且公钥验得过
    const sig = l2.trust.agents.sign('agt_worker', 'hello-after-restart');
    assert.equal(l2.trust.agents.verifyWith('agt_worker', 'hello-after-restart', sig), true);

    // 恢复的凭证不可重复签发
    assert.throws(
      () => l2.attestations.issue(task.task_id),
      (e) => e instanceof TrustError && e.code === 'E_ATTEST_DUPLICATE'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('落盘审计链被改一条：拒绝启动（E_APP_STORE_TAMPERED）', () => {
  const dir = tmpDir();
  try {
    const l1 = createDataLayer({ dir });
    seedDeal(l1);

    const statePath = path.join(dir, 'state.json');
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    state.audit.entries[2].payload.task_id = 'task_attacker';
    fs.writeFileSync(statePath, JSON.stringify(state));

    assert.throws(
      () => createDataLayer({ dir }),
      (e) => e instanceof TrustError && e.code === 'E_APP_STORE_TAMPERED'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('分身公钥被改：恢复的凭证当场验不过，拒绝启动（E_APP_STORE_TAMPERED）', () => {
  const dir = tmpDir();
  try {
    const l1 = createDataLayer({ dir });
    seedDeal(l1);

    const statePath = path.join(dir, 'state.json');
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const agent = state.agents.find((a) => a.agent_id === 'agt_worker');
    agent.public_key.x = 'A'.repeat(43); // 换掉公钥
    fs.writeFileSync(statePath, JSON.stringify(state));

    assert.throws(
      () => createDataLayer({ dir }),
      (e) => e instanceof TrustError && e.code === 'E_APP_STORE_TAMPERED'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('存档缺件（删 state.json）拒绝启动（E_APP_STORE_CORRUPT）；公钥对不上也拒绝', () => {
  const dir = tmpDir();
  try {
    const l1 = createDataLayer({ dir });
    seedDeal(l1);

    fs.rmSync(path.join(dir, 'state.json'));
    assert.throws(
      () => createDataLayer({ dir }),
      (e) => e instanceof TrustError && e.code === 'E_APP_STORE_CORRUPT'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('恢复后继续交易：新动作正常落盘，链继续有效', () => {
  const dir = tmpDir();
  try {
    const l1 = createDataLayer({ dir });
    seedDeal(l1);

    const l2 = createDataLayer({ dir });
    // 恢复后继续：给同一工人再发一个需求并报价（新事件进同一条链）
    l2.market.postJob({ clientAgentId: 'agt_buyer', title: '二期迭代', requirement: '增量交付', budget: 200 });
    const job2 = [...l2.market.jobs.values()].find((j) => j.title === '二期迭代');
    l2.market.submitOffer({ jobId: job2.job_id, workerAgentId: 'agt_worker', price: 150 });

    const l3 = createDataLayer({ dir });
    assert.equal(l3.trust.audit.verify().ok, true);
    assert.equal(l3.market.jobs.size, 2);
    const offer2 = [...l3.market.offers.values()].find((o) => o.price === 150);
    assert.equal(offer2.status, 'PENDING');
    assert.equal(l3.attestations.issued.size, 1, '老凭证不丢');
    assert.equal(l3.attestations.verify([...l3.attestations.issued.values()][0].compact).ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
