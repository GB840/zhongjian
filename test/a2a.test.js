import { test } from 'node:test';
import assert from 'node:assert/strict';

import { TrustLayer, TrustError, TrustNotary, TerminalAgent } from '../src/index.js';
import { NotaryClient } from '../src/notary-client.js';
import { createNotaryServer } from '../server/notary-app.js';

const NOTARY_TOKEN = 'zj-test-notary-token';
import {
  A2aAgentServer,
  A2aClient,
  toAgentCard,
  selectInterface,
  trustCardFromA2a,
  EXT_TRUST_ENVELOPE,
  A2A_VERSION
} from '../src/a2a.js';

/** 断言抛出的 TrustError 带指定错误码（错误码是契约） */
function assertTrustError(fn, code) {
  assert.throws(fn, (err) => err instanceof TrustError && err.code === code, '期望错误码 ' + code);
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

function listen(server) {
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + server.address().port))
  );
}

/**
 * 搭一套"跨机"环境：共享 HTTP 公证处 + 两台互相独立的终端
 * （各自 TrustLayer + 各自 NotaryClient + 各自 A2A 服务）。
 * 全部真走 HTTP，除同进程内存外没有任何共享状态。
 */
async function setupPair() {
  const notarySrv = createNotaryServer({ notary: new TrustNotary(), token: NOTARY_TOKEN });
  const notaryBase = await listen(notarySrv);

  async function mkSide({ agentId, principal, anchorId, description, handler }) {
    const notary = new NotaryClient({ baseUrl: notaryBase, token: NOTARY_TOKEN });
    await notary.init();
    const trust = new TrustLayer();
    trust.anchors.register({ anchorId, type: 'mobile_realname', subjectRef: principal, verified: true });
    trust.agents.create({ agentId, name: '分身-' + agentId, ownerPrincipalId: principal, anchorId });
    const terminal = new TerminalAgent({ trust, agentId, notary });
    await terminal.registerWithNotary();
    const cred = trust.credentials.issue(agentId);
    const srv = new A2aAgentServer({ terminal, notary, url: 'http://127.0.0.1:0/a2a/v1', description, handler });
    const base = await srv.listen();
    return { trust, terminal, cred, srv, base, notary };
  }

  const A = await mkSide({
    agentId: 'agt_a',
    principal: 'P_A',
    anchorId: 'anc_a',
    description: '李雷的差旅分身'
  });
  const B = await mkSide({
    agentId: 'agt_b',
    principal: 'P_B',
    anchorId: 'anc_b',
    description: '韩梅梅的采购分身',
    handler: async (payload) => ({ done: true, bought: payload.resource, amount: payload.amount })
  });

  const closeAll = async () => {
    await A.srv.close();
    await B.srv.close();
    await new Promise((resolve) => notarySrv.close(resolve));
  };

  return { A, B, notaryBase, closeAll };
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

test('Agent Card 符合 A2A v1.0 必填形状，接口可选，信任卡可抽', () => {
  const trust = new TrustLayer();
  trust.anchors.register({ anchorId: 'anc_x', type: 'mobile_realname', subjectRef: 'P_X', verified: true });
  trust.agents.create({
    agentId: 'agt_x',
    name: '分身X',
    ownerPrincipalId: 'P_X',
    anchorId: 'anc_x',
    capabilities: ['travel-booking', 'price-comparison']
  });
  const terminal = new TerminalAgent({ trust, agentId: 'agt_x', notary: new TrustNotary() });
  const card = toAgentCard(terminal, { url: 'http://127.0.0.1:9/a2a/v1', description: '测试分身' });

  for (const k of ['name', 'description', 'version', 'supportedInterfaces', 'capabilities', 'defaultInputModes', 'defaultOutputModes', 'skills']) {
    assert.ok(card[k] != null, '缺少必填字段 ' + k);
  }
  assert.equal(card.supportedInterfaces[0].protocolBinding, 'JSONRPC');
  assert.equal(card.supportedInterfaces[0].protocolVersion, A2A_VERSION);
  const ext = card.capabilities.extensions.find((e) => e.uri === EXT_TRUST_ENVELOPE);
  assert.equal(ext.required, true, '信任信封扩展必须声明为 required');
  assert.equal(card.skills.length, 2, 'capabilities 应映射为 skills');
  assert.equal(card.zhongjian.agent_id, 'agt_x');
  assert.ok(card.zhongjian.public_key.kty, '信任卡必须带公钥');

  assert.equal(selectInterface(card), 'http://127.0.0.1:9/a2a/v1');
  const tc = trustCardFromA2a(card);
  assert.equal(tc.agent_id, 'agt_x');
  assert.equal(tc.owner_principal, 'P_X');
  assertTrustError(() => trustCardFromA2a({ name: 'no-zhongjian' }), 'E_A2A_CARD_INVALID');
});

test('发现：fetchCard 拉卡校验并抽出信任卡', async () => {
  const { A, B, closeAll } = await setupPair();
  try {
    const client = new A2aClient({ terminal: A.terminal, notary: A.notary });
    const { a2aCard, endpoint, trustCard } = await client.fetchCard(B.base);
    assert.equal(a2aCard.name, '分身-agt_b');
    assert.equal(trustCard.agent_id, 'agt_b');
    assert.ok(endpoint.startsWith('http://127.0.0.1:'));
    assert.ok(endpoint.endsWith('/a2a/v1'));
    assertTrustError(() => selectInterface({ supportedInterfaces: [{ protocolBinding: 'GRPC' }] }), 'E_A2A_CARD_INVALID');
  } finally {
    await closeAll();
  }
});

test('跨机闭环：executeRemote 发现→闸门→信封过网→验签→执行→回签→双方锚定', async () => {
  const { A, B, closeAll } = await setupPair();
  try {
    await A.terminal.notarizeRule({ limits: { max_amount_per_action: 500, max_total_amount: 2000, max_actions: 5 } });
    const dlg = makeDelegation(A.trust, { grantee: 'agt_a' });

    const client = new A2aClient({ terminal: A.terminal, notary: A.notary });
    const { endpoint, trustCard } = await client.fetchCard(B.base);

    const { request, task, receipt, receiptHash, countersig } = await client.executeRemote({
      endpoint,
      executorCard: trustCard,
      action: 'purchase',
      resource: 'order:flight-1',
      amount: 400,
      params: { disclosure: disclosureFor(trustCard) },
      delegationId: dlg.delegation_id,
      credentialCompact: A.cred.compact
    });

    assert.equal(request.status, 'AUTHORIZED');
    assert.equal(task.status.state, 'TASK_STATE_COMPLETED');
    assert.equal(task.id, request.request_id);
    assert.equal(receipt.executed_by, 'agt_b');
    assert.equal(receipt.output.bought, 'order:flight-1', '执行方 handler 的业务输出必须带回');
    assert.ok(countersig, '发起方回签必须返回');

    const rec = await A.notary.pullReceipt(request.request_id);
    assert.equal(rec.receipt_hash, receiptHash);
    assert.deepEqual(rec.signatures.map((s) => s.by).sort(), ['agt_a', 'agt_b'], '收据必须双签');

    assert.equal((await A.terminal.anchorToNotary()).ok, true);
    assert.equal((await B.terminal.anchorToNotary()).ok, true);
  } finally {
    await closeAll();
  }
});

test('规则天花板跨机生效：发起方绕过本地闸门直签信封也被执行方拒绝（pullRule 修复回归）', async () => {
  const { A, B, closeAll } = await setupPair();
  try {
    await A.terminal.notarizeRule({ limits: { max_amount_per_action: 500 } });

    // 模拟发起方终端被攻破：不走 terminal.initiate（它会在本地拦），
    // 直接用底层 requests.create 绕过规则天花板，签名后强行发出。
    B.trust.agents.card; // noop 保持形状一致
    const cardB = B.trust.agents.card('agt_b');
    A.trust.agents.registerRemote({ card: cardB });
    const request = A.trust.requests.create({
      initiatorAgentId: 'agt_a',
      executorAgentId: 'agt_b',
      principalId: 'P_A',
      action: 'purchase',
      resource: 'order:lux-1',
      amount: 600,
      params: { disclosure: disclosureFor(cardB) }
    });
    if (request.status === 'PENDING_APPROVAL') {
      A.terminal.approve(request.request_id, { note: '被攻破的终端强行批准' });
    }
    const envelope = A.terminal.buildEnvelope(request);

    const client = new A2aClient({ terminal: A.terminal, notary: A.notary });
    const { endpoint } = await client.fetchCard(B.base);
    await assert.rejects(
      () => client.sendEnvelope({ endpoint, envelope, text: '强行下单' }),
      (err) => err instanceof TrustError && err.code === 'E_ENVELOPE_OVER_RULE',
      '执行方必须用公证规则天花板拦下 600'
    );
  } finally {
    await closeAll();
  }
});

test('需要真人审批：autoApprove=false 抛 E_APPROVAL_REQUIRED，true 走通', async () => {
  const { A, B, closeAll } = await setupPair();
  try {
    const dlg = makeDelegation(A.trust, { grantee: 'agt_a', requireOver: 300 });
    const client = new A2aClient({ terminal: A.terminal, notary: A.notary });
    const { endpoint, trustCard } = await client.fetchCard(B.base);

    const args = {
      endpoint,
      executorCard: trustCard,
      action: 'purchase',
      resource: 'order:need-human',
      amount: 400,
      params: { disclosure: disclosureFor(trustCard) },
      delegationId: dlg.delegation_id
    };
    await assert.rejects(
      () => client.executeRemote({ ...args, autoApprove: false }),
      (err) => err instanceof TrustError && err.code === 'E_APPROVAL_REQUIRED'
    );

    const { task } = await client.executeRemote({ ...args, autoApprove: true });
    assert.equal(task.status.state, 'TASK_STATE_COMPLETED');
  } finally {
    await closeAll();
  }
});

test('协议层防御：缺信封/错版本头/未知方法/篡改载荷全部被拒', async () => {
  const { A, B, closeAll } = await setupPair();
  try {
    const client = new A2aClient({ terminal: A.terminal, notary: A.notary });
    const { endpoint, trustCard } = await client.fetchCard(B.base);

    // 缺信封
    let res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'A2A-Version': A2A_VERSION },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'SendMessage',
        params: { message: { role: 'ROLE_USER', messageId: 'm1', parts: [{ text: 'hi' }], metadata: {} } }
      })
    });
    let body = await res.json();
    assert.equal(body.error.data[0].reason, 'E_ENVELOPE_MISSING');

    // 错版本头
    res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'A2A-Version': '0.3' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'SendMessage', params: {} })
    });
    body = await res.json();
    assert.equal(body.error.data[0].reason, 'A2A_VERSION_NOT_SUPPORTED');

    // 未知方法
    res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'A2A-Version': A2A_VERSION },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'SendStreamingMessage', params: {} })
    });
    body = await res.json();
    assert.equal(body.error.code, -32601);

    // 篡改载荷（摘要与签名不变 → 调包被检出）
    A.terminal.notarizeRule({ limits: { max_amount_per_action: 5000 } });
    const cardB = B.trust.agents.card('agt_b');
    A.trust.agents.registerRemote({ card: cardB });
    const request = A.trust.requests.create({
      initiatorAgentId: 'agt_a',
      executorAgentId: 'agt_b',
      principalId: 'P_A',
      action: 'purchase',
      resource: 'order:sku-1',
      amount: 100,
      params: { disclosure: disclosureFor(cardB) }
    });
    if (request.status === 'PENDING_APPROVAL') {
      A.terminal.approve(request.request_id, { note: '批准' });
    }
    const envelope = A.terminal.buildEnvelope(request);
    const tampered = {
      ...envelope,
      payload: { ...envelope.payload, amount: 9999, params: { ...envelope.payload.params } }
    };
    await assert.rejects(
      () => client.sendEnvelope({ endpoint, envelope: tampered, text: '调包' }),
      (err) => err instanceof TrustError && err.code === 'E_ENVELOPE_TAMPERED'
    );
  } finally {
    await closeAll();
  }
});
