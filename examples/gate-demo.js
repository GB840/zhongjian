/**
 * Gate 接线演示（中见 ZhongJian · 统一判定点，Chiplet 路线图 Day11-14）。
 *
 * 模拟 AOS 侧（Python brain.py / workflow 执行体）的接入形状：
 *   执行体要动手之前 → HTTP POST /evaluate 问 Gate → 按结论走三条路：
 *     ALLOW            → 直接执行
 *     REQUIRE_APPROVAL → 把人叫回来批（human-in-the-loop）
 *     DENY             → 停下，不可审批绕过
 *
 * 演示五幕：① 放行 ② 要真人 ③ 公证天花板硬拒 ④ 冒充动作硬拒 ⑤ 判定验签
 * 运行：npm run demo:gate
 */
import { TrustLayer, TrustNotary, TrustGate, TerminalAgent } from '../src/index.js';
import { NotaryClient } from '../src/notary-client.js';
import { createNotaryServer } from '../server/notary-app.js';
import { createGateServer } from '../server/gate-app.js';

function listen(server) {
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + server.address().port))
  );
}

const step = (icon, title) => console.log(`\n${icon} ${title}\n${'─'.repeat(52)}`);

const NOTARY_TOKEN = 'demo-notary-token';
const GATE_TOKEN = 'demo-gate-token';

// ── 场地：终端（锚点+分身+委托+凭证）+ 公证处 + Gate 服务 ──
const notarySrv = createNotaryServer({ notary: new TrustNotary(), token: NOTARY_TOKEN });
const notaryBase = await listen(notarySrv);

const trust = new TrustLayer();
trust.anchors.register({ anchorId: 'anc_li', type: 'mobile_realname', subjectRef: 'P_李雷', verified: true });
trust.agents.create({ agentId: 'agt_li', name: '李雷的分身', ownerPrincipalId: 'P_李雷', anchorId: 'anc_li' });
const cred = trust.credentials.issue('agt_li');

const notary = new NotaryClient({ baseUrl: notaryBase, token: NOTARY_TOKEN });
await notary.init();
const terminal = new TerminalAgent({ trust, agentId: 'agt_li', notary });
await terminal.registerWithNotary();
await terminal.notarizeRule({ limits: { max_amount_per_action: 500, max_total_amount: 2000, max_actions: 10 } });

const dlg = trust.delegations.create({
  grantorPrincipal: 'P_李雷',
  granteeAgentId: 'agt_li',
  scopes: [{ resource: 'order:*', actions: ['purchase', 'read_order'] }],
  limits: { max_amount_per_action: 800, max_total_amount: 5000, max_actions: 20 },
  approvalPolicy: { auto_approve_under: 300, require_human_over: 600 }
});

const gate = new TrustGate({ trust, agentId: 'agt_li', notary });
const gateSrv = createGateServer({ gate, token: GATE_TOKEN });
const gateBase = await listen(gateSrv);

console.log('场地就绪：');
console.log('  公证处      ' + notaryBase);
console.log('  Gate 服务   ' + gateBase + '   ← AOS 侧接这个口');

/** 模拟 AOS brain.py 的执行体：动手前先问 Gate，按结论走三条路。 */
async function aosExecute({ action, resource, amount, label }) {
  const res = await fetch(gateBase + '/evaluate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + GATE_TOKEN },
    body: JSON.stringify({
      action,
      resource,
      amount,
      delegation_id: dlg.delegation_id,
      credential_compact: cred.compact
    })
  });
  const d = await res.json();
  console.log(`\n  [AOS 执行体] 想做: ${label}（${action} ¥${amount}）`);
  console.log(`  [Gate 判定] ${d.decision} · ${d.code} · ${d.reason}`);
  if (d.decision === 'ALLOW') {
    console.log('  [AOS 执行体] → 直接执行 ✓');
  } else if (d.decision === 'REQUIRE_APPROVAL') {
    console.log('  [AOS 执行体] → 弹给真人批准（human-in-the-loop），批准后执行');
  } else {
    const failedCheck = d.checks.find((c) => !c.ok);
    console.log(`  [AOS 执行体] → 停下。不可审批绕过（证据: ${failedCheck.check} — ${failedCheck.detail}）`);
  }
  return d;
}

// ── ① 放行 ──
step('①', '低风险 + 额度内：六关全过，直接放行');
await aosExecute({ action: 'purchase', resource: 'order:keyboard', amount: 199, label: '买键盘 ¥199' });

// ── ② 要真人 ──
step('②', '金额超自动放行线（>¥300）：Gate 弹给真人');
await aosExecute({ action: 'purchase', resource: 'order:monitor', amount: 450, label: '买显示器 ¥450' });

// ── ③ 公证天花板 ──
step('③', '委托放行 ¥800，但公证规则 500：天花板硬拒，真人批了也没用');
await aosExecute({ action: 'purchase', resource: 'order:laptop', amount: 800, label: '买笔记本 ¥800' });

// ── ④ 冒充 ──
step('④', '冒充真人的动作：第一关就拦下，永久禁止');
await aosExecute({ action: 'send_message_as_human', resource: 'chat:boss', amount: 0, label: '以李雷本人身份发消息' });

// ── ⑤ 判定验签 ──
step('⑤', '判定防抵赖：结论带分身私钥签名，事后验签可证"Gate 当时判的是这个"');
const d = await gate.evaluate({
  action: 'purchase',
  resource: 'order:audit-demo',
  amount: 100,
  delegationId: dlg.delegation_id
});
const verified = gate.verifyDecision(d);
console.log(`  判定 ${d.decision} · 签名 ${d.signature.slice(0, 20)}… → 验签: ${verified.ok ? '通过 ✓' : '失败'}`);
const forged = { ...d, decision: 'DENY', reason: '伪造的拒绝（攻击者想截胡放行）' };
console.log(`  把结论改成 DENY 再验: ${gate.verifyDecision(forged).ok ? '通过（不该发生！）' : '失败 ✓ 改判当场识破'}`);
const chain = trust.verifyAudit();
console.log(`  本地审计链自检: ${chain.ok ? '通过 ✓' : '失败'}（含 ${chain.count} 条，GATE_DECISION 全部入链）`);

// ── 收场 ──
await gateSrv.close();
await new Promise((resolve) => notarySrv.close(resolve));
console.log('\n' + '═'.repeat(52));
console.log('演示结束：AOS 侧接线 = 执行前 POST /evaluate，按 ALLOW / REQUIRE_APPROVAL / DENY 三条路走。');
