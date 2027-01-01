import { TrustLayer } from '../src/index.js';
import { TrustNotary } from '../src/notary.js';
import { TerminalAgent } from '../src/agentkit.js';

/**
 * 端云混合形态演示（docs/中和架构总设计.md §5.6）：
 *  - 两台"终端"各自持有完整本地信任层（私钥不出终端）；
 *  - 公证处（TrustNotary）只做登记 / 规则签名 / 收据见证 / 哈希锚定，不碰内容与动作；
 *  - 演示四件事：正常闭环 / 规则天花板硬拒绝 / 真人审批路径 / 本地链篡改被锚定检出。
 */

const line = (s = '') => console.log(s);
const step = (n, s) => console.log(`${n} ${s}`);

const notary = new TrustNotary();
line('═══ 端云混合 · 双终端演示 ═══');
line('公证处公钥指纹: ' + notary.publicJwk.x?.slice(0, 12) + '…（只做登记/签名/锚定，不碰内容）');

// ── 终端 A：李雷的分身 ──
const trustA = new TrustLayer();
trustA.anchors.register({ anchorId: 'anc_li', type: 'mobile_realname', subjectRef: 'P_li', verified: true });
trustA.agents.create({ agentId: 'agt_li', name: '李雷的分身', ownerPrincipalId: 'P_li', anchorId: 'anc_li' });
const A = new TerminalAgent({ trust: trustA, agentId: 'agt_li', notary });
await A.registerWithNotary();
const credA = trustA.credentials.issue('agt_li');
const dlgA = trustA.delegations.create({
  grantorPrincipal: 'P_li',
  granteeAgentId: 'agt_li',
  scopes: [{ resource: 'order:*', actions: ['purchase'] }],
  limits: { max_amount_per_action: 800, max_total_amount: 2000, max_actions: 10 },
  approvalPolicy: { auto_approve_under: 1000, require_human_over: 300 }
});
const ruleA = await A.notarizeRule({ limits: { max_amount_per_action: 500, max_total_amount: 1200, max_actions: 5 } });
line(`\n终端A 本地授权：单笔≤¥800 · 公证规则天花板：单笔≤¥500（规则ID ${ruleA.rule_id.slice(0, 14)}…）`);

// ── 终端 B：航司代理的分身 ──
const trustB = new TrustLayer();
trustB.anchors.register({ anchorId: 'anc_ca', type: 'enterprise_credit', subjectRef: 'P_ca', verified: true });
trustB.agents.create({ agentId: 'agt_ca', name: '航司代理分身', ownerPrincipalId: 'P_ca', anchorId: 'anc_ca' });
const B = new TerminalAgent({ trust: trustB, agentId: 'agt_ca', notary });
await B.registerWithNotary();
const cardB = trustB.agents.card('agt_ca');
const disclosureB = {
  is_ai: true,
  agent_id: cardB.agent_id,
  agent_name: cardB.name,
  principal_ref: cardB.owner_principal,
  label: '本内容由 AI 分身生成',
  standard: 'AI生成合成内容标识办法'
};

line('\n────── 场景一：本地授权放行，但公证规则挡住（¥600）──────');
const r1 = A.initiate({
  executorCard: cardB,
  action: 'purchase',
  resource: 'order:flight-1',
  amount: 600,
  params: { disclosure: disclosureB },
  delegationId: dlgA.delegation_id,
  credentialCompact: credA.compact
});
line(`判定: ${r1.request.status}${r1.ruleOverride ? ' · ' + r1.ruleOverride : ''}`);
line('→ 本地授权 800 够用，但公证规则 500 是硬天花板——本地改授权也绕不过。');

line('\n────── 场景二：¥450 正常闭环（走真人审批）──────');
const r2 = A.initiate({
  executorCard: cardB,
  action: 'purchase',
  resource: 'order:flight-1',
  amount: 450,
  params: { disclosure: disclosureB },
  delegationId: dlgA.delegation_id,
  credentialCompact: credA.compact
});
step('①', `本地闸门: ${r2.request.status}（¥450 > 300 触发人工）`);
A.approve(r2.request.request_id, { note: '确认为本人差旅订单' });
step('②', `真人审批通过: ${r2.request.status}`);
const envelope = A.buildEnvelope(r2.request);
step('③', '信封发出（卡片+载荷+A的签名），执行方五关验签通过');
B.verifyEnvelope(envelope);
const { receipt, receiptHash } = await B.executeFor(envelope, async (p) => ({
  ticket_no: 'MU5137-NEW',
  total: p.amount
}));
step('④', `执行方出票并签收据（hash ${receiptHash.slice(0, 16)}…）`);
await A.verifyAndCountersign({ receipt, receiptHash, executorCard: cardB });
step('⑤', '发起方验收回签');
await A.anchorToNotary();
await B.anchorToNotary();
step('⑥', '双方审计链头锚定公证处');
const rec = notary.receiptOf(r2.request.request_id);
line(`公证处存证: 收据 ${rec.receipt_hash.slice(0, 16)}… 签名方 ${rec.signatures.map((s) => s.by).join(' + ')}`);

line('\n────── 场景三：本地链被重写，锚定当场检出 ──────');
const head = trustA.audit.entries.length;
try {
  notary.anchor('agt_li', { seq: head, head_hash: 'f'.repeat(64) });
} catch (e) {
  line(`公证处拒绝: [${e.code}] ${e.message}`);
}
line('→ 防不住作恶第一秒，但作恶必留痕：同 seq 出现不同哈希 = 本地链被重写。');

line('\n═══ 终态 ═══');
line('公证处审计链: ' + JSON.stringify(notary.audit.verify()));
line('公证处台账: ' + JSON.stringify({
  registered_agents: notary.agentRegistry.size,
  rules_issued: notary.signedRules.size,
  anchors: Array.from(notary.anchorHeads.values()).reduce((n, l) => n + l.length, 0),
  receipts: notary.receipts.size
}));
line('终端A 本地链: ' + JSON.stringify(trustA.audit.verify()));
line('终端B 本地链: ' + JSON.stringify(trustB.audit.verify()));
