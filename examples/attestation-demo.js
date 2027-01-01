/**
 * 可验证存证凭证演示 —— "换平台不归零"的完整故事。
 *
 * 场景：A 平台上完成一笔担保交易 → 签发存证凭证（双签）→
 *       凭证被带到 B 平台 / 仲裁机构 → 只用公钥库离线验证 →
 *       篡改检出 → 交付物复验。
 *
 * 对应行业空位（SoK arXiv 2610.01756）：P9a/P9b/P16 "完全支持" 全行业 = 0；
 * 本演示展示的就是把 P16（证据可验证性）做成的样子。
 */
import { TrustLayer, EscrowRegistry, AttestationRegistry } from '../src/index.js';

function step(icon, title) {
  console.log('\n' + icon + ' ' + title);
  console.log('─'.repeat(58));
}

console.log('════════════════════════════════════════════════════════');
console.log('        中见 ZhongJian · 可验证存证凭证（Attestation）');
console.log('   验收/结算结论 → 双签凭证 → 换平台带走，离线可验');
console.log('════════════════════════════════════════════════════════');

// ── 平台 A：交易发生地 ──
step('①', '平台 A：担保交易闭环（韩梅梅 ← 500 条反馈整理 ← 李雷）');
const platformA = new TrustLayer();
platformA.anchors.register({ anchorId: 'anc_han', type: 'mobile_realname', subjectRef: 'P_han', verified: true });
platformA.anchors.register({ anchorId: 'anc_li', type: 'enterprise_credit', subjectRef: 'P_li', verified: true });
platformA.agents.create({ agentId: 'agt_han', name: '韩梅梅分身', ownerPrincipalId: 'P_han', anchorId: 'anc_han' });
platformA.agents.create({ agentId: 'agt_li', name: '李雷分身', ownerPrincipalId: 'P_li', anchorId: 'anc_li' });
const escrowA = new EscrowRegistry({ audit: platformA.audit, agents: platformA.agents });

const task = escrowA.post({
  clientAgentId: 'agt_han',
  providerAgentId: 'agt_li',
  title: '整理 500 条客户反馈为结构化表格',
  amount: 120,
  acceptance: { min_rows: 500, fields: ['反馈ID', '分类', '情绪', '建议动作'] }
});
escrowA.accept(task.task_id, { by: 'agt_li' });
escrowA.fund(task.task_id, { by: 'P_han', fundingRef: 'pay_20270101_001' });
const artifact = { rows: 500, file: 'feedback.csv', by: 'agt_li' };
escrowA.deliver(task.task_id, { by: 'agt_li', artifact });
escrowA.acceptDelivery(task.task_id, { by: 'agt_han', note: '500 行齐全，四字段符合验收标准' });
escrowA.release(task.task_id, { by: 'agt_han' });
console.log(`  任务 ${task.task_id} → ${task.status}，¥${task.settlement.amount} 已放款给 ${task.settlement.payee}`);

// ── 签发 ──
step('②', '签发存证凭证（双签：客户侧 + 承接侧，私钥不出终端）');
const attA = new AttestationRegistry({ escrow: escrowA, agents: platformA.agents, audit: platformA.audit });

// 三步跨终端签法：core 双方可各自重算 → 各自终端签 → 收签组装
const { core, coreHash } = attA.coreOf(task.task_id);
const sigClient = attA.signCore(coreHash, 'agt_han');
const sigProvider = attA.signCore(coreHash, 'agt_li');
const { compact, payload } = attA.assemble(core, [sigClient, sigProvider]);
console.log(`  凭证 ID      : ${payload.id}`);
console.log(`  结论         : ${payload.core.outcome}（¥${payload.core.settlement.amount} → ${payload.core.settlement.payee}）`);
console.log(`  交付物绑定   : ${payload.core.deliverable.artifact_hash.slice(0, 20)}…（content addressing）`);
console.log(`  验收规则摘要 : ${payload.core.acceptance_digest.slice(0, 20)}…（declared predicate）`);
console.log(`  签名         : 2/2（${payload.signatures.map((s) => s.by).join(' + ')}）`);
console.log(`  凭证大小     : ${compact.length} 字符，可存 JSON / 发消息 / 打印`);

// ── 带走 ──
step('③', '平台 B / 仲裁机构：全新环境，只带公钥库，离线验证');
// 平台 B 与平台 A 零共享内存：公钥库从登记簿拉 Agent Card（registerRemote 只存公钥、无私钥）
const platformB = new TrustLayer();
for (const id of ['agt_han', 'agt_li']) {
  const card = platformA.agents.card(id); // 现实中 = 从公证处/登记簿 GET /agents/:id
  platformB.agents.registerRemote({ card });
}
const attB = new AttestationRegistry({ escrow: new EscrowRegistry({ audit: platformB.audit, agents: platformB.agents }), agents: platformB.agents, audit: platformB.audit });

const r1 = attB.verify(compact);
console.log(`  平台 B 验证        : ${r1.ok ? '✓ 通过' : '✗ ' + r1.reason}`);
const r2 = attB.verify(compact, { artifact });
console.log(`  交付物原文复验     : ${r2.ok ? '✓ 通过（重算哈希与凭证一致）' : '✗ ' + r2.reason}`);

// ── 攻击 ──
step('④', '对抗测试：三种篡改全部当场识破');
const decode = (c) => JSON.parse(Buffer.from(c.split('.')[1], 'base64url').toString('utf8'));
const header = compact.split('.')[0];
const reencode = (p) => header + '.' + Buffer.from(JSON.stringify(p)).toString('base64url');
const base = decode(compact);

const forgedAmount = { ...base, core: { ...base.core, settlement: { ...base.core.settlement, amount: 1200 } } };
console.log(`  谎报金额 ¥1200     : ${attB.verify(reencode(forgedAmount)).ok ? '通过（不该发生！）' : '✗ 拒绝（core_hash 对不上）'}`);

const forgedOutcome = { ...base, core: { ...base.core, outcome: 'REFUNDED' } };
console.log(`  谎称已退款         : ${attB.verify(reencode(forgedOutcome)).ok ? '通过（不该发生！）' : '✗ 拒绝'}`);

// 换掉签名冒充双方认可
const forgedSig = { ...base, signatures: [base.signatures[0], { by: base.signatures[1].by, signature: 'AAAA' }] };
console.log(`  伪造承接方签名     : ${attB.verify(reencode(forgedSig)).ok ? '通过（不该发生！）' : '✗ 拒绝'}`);

// 交付物被调包（金额结论都真，但交付的不是那份文件）
const swapped = attB.verify(compact, { artifact: { rows: 12, file: 'feedback.csv' } });
console.log(`  交付物调包复验     : ${swapped.ok ? '通过（不该发生！）' : '✗ 拒绝（' + swapped.reason + '）'}`);

// ── 争议凭证 ──
step('⑤', '争议路径也有凭证：REFUNDED + 仲裁记录入证');
const task2 = escrowA.post({ clientAgentId: 'agt_han', providerAgentId: 'agt_li', title: '30 篇脚本', amount: 90 });
escrowA.accept(task2.task_id, { by: 'agt_li' });
escrowA.fund(task2.task_id, { by: 'P_han' });
escrowA.deliver(task2.task_id, { by: 'agt_li', artifact: { scripts: 12 } });
escrowA.dispute(task2.task_id, { by: 'agt_han', reason: '只交 12 篇' });
escrowA.arbitrate(task2.task_id, { arbiterId: 'notary_panel', decision: 'INITIATOR_FAVORED', rationale: '交付量不足三分之一' });
escrowA.refund(task2.task_id, { by: 'agt_han' });
const { compact: c2 } = attA.issue(task2.task_id);
const p2 = attB.verify(c2);
console.log(`  REFUNDED 凭证      : ${p2.ok ? '✓ 平台 B 验证通过' : '✗ ' + p2.reason}`);
console.log(`  凭证内仲裁记录     : ${JSON.stringify(JSON.parse(JSON.stringify(attB.verify(c2).payload.core.arbitration)))}`);

console.log('\n════════════════════════════════════════════════════════');
console.log('  一句话：别人的验收报告锁在别人平台里，换中继就归零；');
console.log('  我们的凭证双方签名、绑定交付物哈希，拿到哪里都能验。');
console.log('════════════════════════════════════════════════════════');
