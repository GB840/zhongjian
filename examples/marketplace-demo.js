import { TrustLayer, TrustNotary, TerminalAgent, EscrowRegistry } from '../src/index.js';

/**
 * 找活市场演示（docs/中和架构总设计.md §6 第③块产品主流程）：
 * 每个人终端上的本地分身，在任务板上看活（找活）→ 接单 → 客户托管 → 交付 → 验收 → 放款。
 * 演示三件事：正常闭环 / 交付不合格走争议退款 / 台账与审计全程可验证。
 */

const line = (s = '') => console.log(s);

const trust = new TrustLayer();
const notary = new TrustNotary();

// ── 终端与身份 ──
trust.anchors.register({ anchorId: 'anc_li', type: 'mobile_realname', subjectRef: 'P_li', verified: true });
trust.anchors.register({ anchorId: 'anc_han', type: 'enterprise_credit', subjectRef: 'P_han', verified: true });
trust.agents.create({ agentId: 'agt_li', name: '李雷的分身', ownerPrincipalId: 'P_li', anchorId: 'anc_li' });
trust.agents.create({ agentId: 'agt_han', name: '韩梅梅的分身', ownerPrincipalId: 'P_han', anchorId: 'anc_han' });

const LI = new TerminalAgent({ trust, agentId: 'agt_li', notary });
const HAN = new TerminalAgent({ trust, agentId: 'agt_han', notary });
await LI.registerWithNotary();
await HAN.registerWithNotary();

const escrow = new EscrowRegistry({ audit: trust.audit, agents: trust.agents });

line('═══ 找活市场 · 担保交易演示 ═══');
line('角色：李雷（客户）→ 韩梅梅（承接方）。钱不过分身的手，进托管，验收后才放。');

// ── 找活：任务板 ──
const board = [
  escrow.post({
    clientAgentId: 'agt_li',
    providerAgentId: 'agt_han',
    title: '把 500 条客户反馈整理成结构化表格',
    amount: 120,
    acceptance: { min_rows: 500, fields: ['反馈ID', '分类', '情绪', '建议动作'] }
  }),
  escrow.post({
    clientAgentId: 'agt_li',
    providerAgentId: 'agt_han',
    title: '给 30 个商品写小红书风格文案（合格标准见附件）',
    amount: 90,
    acceptance: { min_count: 30, style: '小红书' }
  })
];

line('\n────── 任务板（韩梅梅的分身在"找活"）──────');
for (const t of board) {
  line(`  [${t.status}] ¥${t.amount} · ${t.title}`);
}

// ── 场景一：正常闭环 ──
line('\n────── 场景一：接单 → 托管 → 交付 → 验收 → 放款 ──────');
const t1 = board[0];
escrow.accept(t1.task_id, { by: HAN.agentId, note: '可在 24 小时内完成' });
line(`① 接单: ${t1.status}`);
escrow.fund(t1.task_id, { by: LI.agentId, fundingRef: 'pay_demo_001' });
line(`② 客户托管 ¥${t1.amount}: ${t1.status}（托管台账: ${JSON.stringify(escrow.ledgerOf(t1.task_id)[0])}）`);
escrow.deliver(t1.task_id, {
  by: HAN.agentId,
  artifact: { rows: 500, file: 'feedback_structured.csv', fields: ['反馈ID', '分类', '情绪', '建议动作'] },
  note: '500 行齐全'
});
line(`③ 交付（哈希 ${t1.delivery.artifact_hash.slice(0, 16)}…）: ${t1.status}`);
escrow.acceptDelivery(t1.task_id, { by: LI.agentId, note: '验收标准全过' });
line(`④ 客户验收: ${t1.status}`);
escrow.release(t1.task_id, { by: LI.agentId, receiptRef: 'rcpt_demo_001' });
line(`⑤ 放款 ¥${t1.settlement.amount} → ${t1.settlement.payee}: ${t1.status}`);

// ── 场景二：交付不合格 → 争议 → 仲裁 → 退款 ──
line('\n────── 场景二：交付不合格，争议仲裁退款（钱不白花）──────');
const t2 = board[1];
escrow.accept(t2.task_id, { by: HAN.agentId });
escrow.fund(t2.task_id, { by: LI.agentId, fundingRef: 'pay_demo_002' });
escrow.deliver(t2.task_id, { by: HAN.agentId, artifact: { count: 12, style: '随便写的' }, note: '先交一版' });
line(`① 交付只有 12 篇（验收标准 30 篇）: ${t2.status}`);
escrow.dispute(t2.task_id, { by: LI.agentId, reason: '数量与风格均不达验收标准', evidence: ['acceptance.min_count=30'] });
line(`② 客户开争议: ${t2.status}`);
escrow.arbitrate(t2.task_id, {
  arbiterId: 'notary-arbiter',
  decision: 'INITIATOR_FAVORED',
  rationale: '30 篇只交 12 篇，不达标'
});
escrow.refund(t2.task_id, { by: LI.agentId });
line(`③ 仲裁裁客户胜 → 退款 ¥${t2.settlement.amount} → ${t2.settlement.payee}: ${t2.status}`);

// ── 终态：锚定与台账 ──
line('\n────── 终态：双方审计链锚定公证处 + 市场台账 ──────');
await LI.anchorToNotary();
await HAN.anchorToNotary();
line('双方本地链（含全部任务事件）已锚定公证处，篡改必被检出。');
line('公证处验链: ' + JSON.stringify(notary.audit.verify()));
line('市场台账:   ' + JSON.stringify(escrow.summary()));
line('本地链自检: ' + JSON.stringify(trust.audit.verify()));
