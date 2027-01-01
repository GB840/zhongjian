import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { TrustLayer, TrustError, TrustNotary, TerminalAgent, TerminalDaemon } from '../src/index.js';
import { NotaryClient } from '../src/notary-client.js';
import { createNotaryServer } from '../server/notary-app.js';

const NOTARY_TOKEN = 'zj-test-notary-token';

/** 断言抛出的 TrustError 带指定错误码（错误码是契约） */
function assertTrustError(fn, code) {
  assert.throws(fn, (err) => err instanceof TrustError && err.code === code, '期望错误码 ' + code);
}

function disclosureFor(executorCard) {
  return {
    is_ai: true,
    agent_id: executorCard.agent_id,
    agent_name: executorCard.name ?? executorCard.agent_id,
    principal_ref: executorCard.owner_principal,
    label: '本内容由 AI 分身生成',
    standard: 'AI生成合成内容标识办法'
  };
}

function listen(server) {
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + server.address().port))
  );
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

/**
 * 一套"跨机"环境：共享 HTTP 公证处（含邮局）+ 两台独立终端（各自 NotaryClient + TerminalAgent + daemon）。
 * B 的 handler 记录每次收到的 payload（B.calls）。
 */
async function setupWorld({ Bhandler } = {}) {
  const notarySrv = createNotaryServer({ notary: new TrustNotary(), token: NOTARY_TOKEN });
  const notaryBase = await listen(notarySrv);

  async function mkSide({ agentId, principal, anchorId, handler }) {
    const notary = new NotaryClient({ baseUrl: notaryBase, token: NOTARY_TOKEN });
    await notary.init();
    const trust = new TrustLayer();
    trust.anchors.register({ anchorId, type: 'mobile_realname', subjectRef: principal, verified: true });
    trust.agents.create({ agentId, name: '分身-' + agentId, ownerPrincipalId: principal, anchorId });
    const terminal = new TerminalAgent({ trust, agentId, notary });
    await terminal.registerWithNotary();
    const daemon = new TerminalDaemon({ terminal, notary, handler });
    return { trust, terminal, notary, daemon, calls: [] };
  }

  const A = await mkSide({ agentId: 'agt_a', principal: 'P_A', anchorId: 'anc_a' });
  const B = await mkSide({
    agentId: 'agt_b',
    principal: 'P_B',
    anchorId: 'anc_b',
    handler:
      Bhandler ??
      (async (payload) => {
        B.calls.push(payload);
        return { done: true, bought: payload.resource, amount: payload.amount };
      })
  });

  const closeAll = async () => {
    await A.daemon.stop();
    await B.daemon.stop();
    await new Promise((r) => notarySrv.close(r));
  };
  return { A, B, notaryBase, closeAll };
}

/** A 侧备好规则 + 委托 + 已签信封（额度 400，当年审批阈内）。 */
async function prepareEnvelope(A) {
  await A.terminal.notarizeRule({ limits: { max_amount_per_action: 500, max_total_amount: 2000, max_actions: 5 } });
  const dlg = makeDelegation(A.trust, { grantee: 'agt_a' });
  const cardB = await A.notary.pullAgent('agt_b');
  const { request, ruleOverride } = A.terminal.initiate({
    executorCard: cardB,
    action: 'purchase',
    resource: 'order:book-1',
    amount: 400,
    params: { disclosure: disclosureFor(cardB), item: '签名版图书' },
    delegationId: dlg.delegation_id
  });
  assert.equal(ruleOverride, null);
  if (request.status === 'PENDING_APPROVAL') {
    A.terminal.approve(request.request_id, { note: 'test 审批' });
  }
  return { request, envelope: A.terminal.buildEnvelope(request), dlg };
}

test('离线补收闭环：B 关机 → A 投信进信箱 → B 上线执行 → 回执投回 → A 上线回签', async () => {
  const W = await setupWorld();
  try {
    const { envelope } = await prepareEnvelope(W.A);
    const requestId = envelope.payload.request_id;

    // 投信时 B 没有 daemon 在跑：presence 为离线
    const presenceBefore = await W.A.notary.presenceOf('agt_b');
    assert.equal(presenceBefore.online, false);

    // A 把信封投进 B 的信箱（B 离线也能送达）
    const mail = await W.A.daemon.deposit({ to: 'agt_b', envelope, text: '请帮下单' });
    assert.equal(mail.kind, 'envelope');
    assert.equal((await W.A.notary.listMail('agt_b')).length, 1);

    // B 开机上线：daemon 补收 → 验签 → 执行 → 回执投回 A 信箱
    await W.B.daemon.tick();
    assert.equal(W.B.calls.length, 1, 'B 的业务 handler 应被调用一次');
    assert.equal((await W.A.notary.listMail('agt_b')).length, 0, 'B 信箱应被取空（ack）');
    assert.equal((await W.A.notary.presenceOf('agt_b')).online, true, 'B tick 后应显示在线');

    // A 的信箱此刻有一封回执信（A 此时也未上线读）
    const replies = await W.A.notary.listMail('agt_a');
    assert.equal(replies.length, 1);
    assert.equal(replies[0].kind, 'receipt');
    assert.equal(replies[0].body.request_id, requestId);

    // A 上线：daemon 收信 → 核对卡公钥 → 验签收据 → 回签
    await W.A.daemon.tick();
    assert.equal((await W.A.notary.listMail('agt_a')).length, 0, 'A 信箱应被取空');

    // 公证处收据：执行方与发起方双签齐全
    const rec = await W.A.notary.pullReceipt(requestId);
    assert.equal(rec.signatures.length, 2);
    assert.deepEqual(rec.signatures.map((s) => s.by).sort(), ['agt_a', 'agt_b']);

    // 双方审计链都有证据
    assert.ok(W.B.trust.audit.entries.some((e) => e.type === 'MAIL_PROCESSED'));
    assert.ok(W.A.trust.audit.entries.some((e) => e.type === 'MAIL_RECEIPT_COUNTERSIGNED'));
  } finally {
    await W.closeAll();
  }
});

test('在线心跳：心跳后 ONLINE，过 TTL 自动 OFFLINE，未登记心跳被拒', async () => {
  let now = 1_000_000;
  const notary = new TrustNotary({ now: () => now });
  const trust = new TrustLayer();
  trust.anchors.register({ anchorId: 'anc_x', type: 'mobile_realname', subjectRef: 'P_X', verified: true });
  trust.agents.create({ agentId: 'agt_x', name: '分身X', ownerPrincipalId: 'P_X', anchorId: 'anc_x' });
  const terminal = new TerminalAgent({ trust, agentId: 'agt_x', notary });
  await terminal.registerWithNotary();

  assert.equal(notary.presenceOf('agt_x').online, false, '未心跳前离线');
  notary.heartbeat('agt_x', { ttlMs: 5000 });
  assert.equal(notary.presenceOf('agt_x').online, true);
  assert.ok(notary.presenceOf('agt_x').last_seen);

  now += 4000;
  assert.equal(notary.presenceOf('agt_x').online, true, 'TTL 内仍在线');
  now += 2000;
  assert.equal(notary.presenceOf('agt_x').online, false, '过 TTL 自动离线');
  assert.equal(notary.presenceOf('agt_x').status, 'OFFLINE');

  assertTrustError(() => notary.heartbeat('agt_ghost', {}), 'E_NOTARY_AGENT_UNKNOWN');
});

test('邮件 TTL：过期即焚并记审计，不再投递', () => {
  let now = 5_000_000;
  const notary = new TrustNotary({ now: () => now });
  const reg = (id) => {
    const { publicKey } = crypto.generateKeyPairSync('ed25519');
    notary.registerAgent({ agentId: id, ownerPrincipal: 'P_' + id, publicKey: publicKey.export({ format: 'jwk' }) });
  };
  reg('agt_t1');
  reg('agt_t2');

  notary.enqueueMail({
    to: 'agt_t1',
    from: 'agt_t2',
    kind: 'envelope',
    body: { envelope: { envelope_version: '1.0' } },
    ttlMs: 1000
  });
  assert.equal(notary.listMail('agt_t1').length, 1);

  now += 1500;
  assert.equal(notary.listMail('agt_t1').length, 0, '过期邮件不再投递');
  assert.ok(
    notary.audit.entries.some((e) => e.type === 'NOTARY_MAIL_EXPIRED'),
    '过期应记审计'
  );
});

test('毒邮件拒收：调包信封（载荷被改）→ 验签失败 → 取走丢弃 + 审计留证，handler 不执行', async () => {
  const W = await setupWorld();
  try {
    const { envelope } = await prepareEnvelope(W.A);
    // 调包：把金额从 400 改成 450（签名摘要对不上）
    const tampered = { ...envelope, payload: { ...envelope.payload, amount: 450 } };
    await W.A.daemon.deposit({ to: 'agt_b', envelope: tampered });

    await W.B.daemon.tick();
    assert.equal(W.B.calls.length, 0, '调包信封不得被执行');
    assert.equal((await W.A.notary.listMail('agt_b')).length, 0, '毒邮件取走丢弃，不无限重试');
    const rejected = W.B.trust.audit.entries.find((e) => e.type === 'MAIL_REJECTED');
    assert.ok(rejected, '拒收必须留审计证据');
    assert.equal(rejected.payload.code, 'E_ENVELOPE_TAMPERED');
    assert.equal(W.B.daemon.counters.rejected, 1);
  } finally {
    await W.closeAll();
  }
});

test('执行失败保留重试：handler 抛错 → 邮件留信箱 → 下次 tick 重试成功', async () => {
  let attempts = 0;
  const W = await setupWorld({
    Bhandler: async (payload) => {
      attempts += 1;
      if (attempts === 1) throw new Error('供应商接口临时故障');
      return { done: true, bought: payload.resource };
    }
  });
  try {
    const { envelope } = await prepareEnvelope(W.A);
    await W.A.daemon.deposit({ to: 'agt_b', envelope });

    await W.B.daemon.tick();
    assert.equal(attempts, 1);
    assert.equal((await W.A.notary.listMail('agt_b')).length, 1, '执行失败不 ack，邮件留在信箱');
    assert.ok(W.B.trust.audit.entries.some((e) => e.type === 'MAIL_DEFERRED'));
    assert.equal(W.B.daemon.counters.deferred, 1);

    await W.B.daemon.tick();
    assert.equal(attempts, 2);
    assert.equal((await W.A.notary.listMail('agt_b')).length, 0, '重试成功后取走');
    const rec = await W.A.notary.pullReceipt(envelope.payload.request_id);
    assert.equal(rec.signatures.length, 1, '执行方收据已落公证处');
  } finally {
    await W.closeAll();
  }
});

test('冒名回执被拒：回执卡片公钥与登记簿不符 → E_MAIL_CARD_MISMATCH', async () => {
  const W = await setupWorld();
  try {
    const fakePub = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' });
    await W.A.notary.enqueueMail({
      to: 'agt_a',
      from: 'agt_b',
      kind: 'receipt',
      body: {
        request_id: 'req_fake_1',
        receipt: { request_id: 'req_fake_1', executed_by: 'agt_b', output: {} },
        receipt_hash: 'f'.repeat(64),
        executed_by: 'agt_b',
        card: { agent_id: 'agt_b', public_key: fakePub }
      }
    });

    await W.A.daemon.tick();
    const rejected = W.A.trust.audit.entries.find((e) => e.type === 'MAIL_REJECTED');
    assert.ok(rejected, '冒名回执应被拒并留证');
    assert.equal(rejected.payload.code, 'E_MAIL_CARD_MISMATCH');
    assert.equal((await W.A.notary.listMail('agt_a')).length, 0);
    assert.equal(W.A.daemon.counters.countersigned, 0);
  } finally {
    await W.closeAll();
  }
});

test('ack 幂等：取走后再 ack 报 E_MAIL_NOT_FOUND；给未登记收件人投信被拒', async () => {
  const W = await setupWorld();
  try {
    const mail = await W.A.notary.enqueueMail({
      to: 'agt_b',
      from: 'agt_a',
      kind: 'envelope',
      body: { envelope: { envelope_version: '1.0' } }
    });
    await W.A.notary.ackMail('agt_b', mail.message_id);
    await assert.rejects(
      () => W.A.notary.ackMail('agt_b', mail.message_id),
      (err) => err instanceof TrustError && err.code === 'E_MAIL_NOT_FOUND'
    );
    await assert.rejects(
      () => W.A.notary.enqueueMail({ to: 'agt_ghost', kind: 'envelope', body: {} }),
      (err) => err instanceof TrustError && err.code === 'E_NOTARY_AGENT_UNKNOWN'
    );
  } finally {
    await W.closeAll();
  }
});

test('真轮询：daemon.start() 自动补收（不手动 tick），stop() 后停轮询', async () => {
  const W = await setupWorld();
  try {
    const { envelope } = await prepareEnvelope(W.A);
    await W.A.daemon.deposit({ to: 'agt_b', envelope });

    W.B.daemon.pollIntervalMs = 30;
    await W.B.daemon.start();
    assert.equal(W.B.daemon.running, true);

    const deadline = Date.now() + 3000;
    while (W.B.calls.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(W.B.calls.length, 1, 'daemon 应自动轮询补收');
    assert.equal((await W.A.notary.presenceOf('agt_b')).online, true, 'start 即心跳上线');

    await W.B.daemon.stop();
    assert.equal(W.B.daemon.running, false);
  } finally {
    await W.closeAll();
  }
});
