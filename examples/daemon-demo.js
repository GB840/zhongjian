/**
 * 终端常驻 / 离线唤醒演示（中见 ZhongJian · 产品轨最后一块）。
 *
 * 故事：韩梅梅的分身终端关机了，李雷的分身照样能把活派过去——
 *   ① 投信：李雷备好规则+委托 → 信封投进韩梅梅在公证处的信箱（对方离线）
 *   ② 开机补收：韩梅梅终端上线（daemon.start）→ 补收 → 验签 → 执行 → 收据 → 回执投回李雷信箱
 *   ③ 回签闭环：李雷上线收信 → 核对公钥 → 验签收据 → 回签 → 公证处双签齐全 → 双方锚定
 *   ④ 反面教材：调包信封投进来 → 验签失败当场拒收，审计留证
 *
 * 运行：npm run demo:daemon
 */
import { TrustLayer, TrustNotary, TerminalAgent, TerminalDaemon } from '../src/index.js';
import { NotaryClient } from '../src/notary-client.js';
import { createNotaryServer } from '../server/notary-app.js';

function listen(server) {
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + server.address().port))
  );
}

const step = (icon, title) => console.log(`\n${icon} ${title}\n${'─'.repeat(52)}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const NOTARY_TOKEN = 'demo-notary-token';

// ── 场地：一个公证处（含邮局）+ 两台可关机的终端 ──
const notarySrv = createNotaryServer({ notary: new TrustNotary(), token: NOTARY_TOKEN });
const notaryBase = await listen(notarySrv);

async function mkTerminal({ agentId, principal, anchorId, handler }) {
  const notary = new NotaryClient({ baseUrl: notaryBase, token: NOTARY_TOKEN });
  await notary.init();
  const trust = new TrustLayer();
  trust.anchors.register({ anchorId, type: 'mobile_realname', subjectRef: principal, verified: true });
  trust.agents.create({ agentId, name: '分身-' + agentId, ownerPrincipalId: principal, anchorId, capabilities: ['procurement'] });
  const terminal = new TerminalAgent({ trust, agentId, notary });
  await terminal.registerWithNotary();
  const daemon = new TerminalDaemon({ terminal, notary, handler, pollIntervalMs: 100 });
  return { trust, terminal, notary, daemon };
}

const A = await mkTerminal({ agentId: 'agt_li', principal: 'P_李雷', anchorId: 'anc_li' });
const B = await mkTerminal({
  agentId: 'agt_han',
  principal: 'P_韩梅梅',
  anchorId: 'anc_han',
  handler: async (payload) => ({ ordered: payload.resource, paid: payload.amount, eta: '次日达' })
});

// 李雷的规则 + 委托（本地闸门）
await A.terminal.notarizeRule({ limits: { max_amount_per_action: 500, max_total_amount: 2000, max_actions: 5 } });
const dlg = A.trust.delegations.create({
  grantorPrincipal: 'P_李雷',
  granteeAgentId: 'agt_li',
  scopes: [{ resource: 'order:*', actions: ['purchase'] }],
  limits: { max_amount_per_action: 800, max_total_amount: 2000, max_actions: 10 },
  approvalPolicy: { auto_approve_under: 1000, require_human_over: 2000 }
});

console.log('场地就绪：公证处 ' + notaryBase + '（邮局挂在公证处上，只暂存已签信封）');

// ── ① 投信：对方离线也能送达 ──
step('①', '投信：李雷把信封投进韩梅梅的信箱（韩梅梅终端此时关机）');
const cardB = await A.notary.pullAgent('agt_han');
const { request } = A.terminal.initiate({
  executorCard: cardB,
  action: 'purchase',
  resource: 'order:book-1',
  amount: 400,
  params: {
    disclosure: {
      is_ai: true,
      agent_id: 'agt_han',
      agent_name: cardB.name ?? 'agt_han',
      principal_ref: 'P_韩梅梅',
      label: '本内容由 AI 分身生成',
      standard: 'AI生成合成内容标识办法'
    },
    item: '签名版图书'
  },
  delegationId: dlg.delegation_id
});
const envelope = A.terminal.buildEnvelope(request);
await A.daemon.deposit({ to: 'agt_han', envelope, text: '请帮下单' });

const pB = await A.notary.presenceOf('agt_han');
console.log(`  韩梅梅在线状态: ${pB.online ? 'ONLINE' : 'OFFLINE（离线）'}`);
console.log(`  韩梅梅信箱待收: ${(await A.notary.listMail('agt_han')).length} 封`);
console.log(`  请求号: ${envelope.payload.request_id}  金额: ¥${envelope.payload.amount}`);

// ── ② 开机补收 ──
step('②', '开机补收：韩梅梅终端上线 → daemon 轮询到信 → 验签 → 执行 → 回执投回');
await B.daemon.start();
await sleep(250); // 等 daemon 至少跑完一轮轮询
await B.daemon.stop();

console.log(`  韩梅梅在线状态: ${(await A.notary.presenceOf('agt_han')).online ? 'ONLINE' : 'OFFLINE'}`);
console.log(`  韩梅梅信箱: ${(await A.notary.listMail('agt_han')).length} 封（已取走并 ack）`);
console.log(`  执行结果: 收据哈希 ${B.trust.audit.entries.find((e) => e.type === 'RECEIPT_ISSUED')?.payload?.receipt_hash?.slice(0, 16)}… 已落公证处（执行方单签）`);
const replies = await A.notary.listMail('agt_li');
console.log(`  李雷信箱: ${replies.length} 封回执（等李雷上线）`);

// ── ③ 回签闭环 ──
step('③', '回签闭环：李雷上线收信 → 核对公钥 → 验签收据 → 回签 → 公证处双签齐全');
await A.daemon.start();
await sleep(250);
await A.daemon.stop();

const rec = await A.terminal.notary.pullReceipt(envelope.payload.request_id);
console.log(`  公证处收据签名方: ${rec.signatures.map((s) => s.by).join(' + ')}（${rec.signatures.length} 签）`);
console.log(`  李雷信箱: ${(await A.notary.listMail('agt_li')).length} 封（已取空）`);
await A.terminal.anchorToNotary();
await B.terminal.anchorToNotary();
const checkA = A.trust.verifyAudit();
const checkB = B.trust.verifyAudit();
console.log(`  双方审计链自检: 李雷 ${checkA.ok ? '✓' : '✗'} (${checkA.count} 条) / 韩梅梅 ${checkB.ok ? '✓' : '✗'} (${checkB.count} 条)`);

// ── ④ 反面教材：调包信封拒收 ──
step('④', '反面教材：调包信封（金额 400 改成 450）投进来 → 验签失败当场拒收，审计留证');
const { request: req2 } = A.terminal.initiate({
  executorCard: cardB,
  action: 'purchase',
  resource: 'order:book-2',
  amount: 400,
  params: {
    disclosure: {
      is_ai: true,
      agent_id: 'agt_han',
      agent_name: cardB.name ?? 'agt_han',
      principal_ref: 'P_韩梅梅',
      label: '本内容由 AI 分身生成',
      standard: 'AI生成合成内容标识办法'
    }
  },
  delegationId: dlg.delegation_id
});
const env2 = A.terminal.buildEnvelope(req2);
const tampered = { ...env2, payload: { ...env2.payload, amount: 450 } };
await A.daemon.deposit({ to: 'agt_han', envelope: tampered });
await B.daemon.start();
await sleep(250);
await B.daemon.stop();
const rejected = B.trust.audit.entries.find((e) => e.type === 'MAIL_REJECTED');
console.log(`  韩梅梅拒收记录: ${rejected ? rejected.payload.code + '（' + rejected.payload.reason + '）' : '无（不该发生）'}`);
console.log(`  韩梅梅信箱: ${(await A.notary.listMail('agt_han')).length} 封（毒邮件取走丢弃，不无限重试）`);

console.log('\n演示完成：两台终端全程没有同时在线过，协作照样闭环。');
await new Promise((r) => notarySrv.close(r));
