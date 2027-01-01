/**
 * A2A v1.0 跨机演示（中见 ZhongJian · 互联层）。
 *
 * 三个真实 HTTP 服务，零共享内存：
 *   1. trust-notary 公证处（登记簿 / 规则签名 / 收据见证 / 哈希锚定）
 *   2. 李雷终端（发起方）：本地闸门 + 私钥 + 本地审计链
 *   3. 韩梅梅终端（执行方）：五关验签 + 业务执行 + 收据
 *
 * 演示四幕：① 发现（A2A Agent Card） ② 正常跨机闭环
 *          ③ 发起方绕过本地闸门强行下单 → 被执行方公证规则天花板硬拒
 *          ④ 篡改信封跨机被检出
 *
 * 运行：npm run demo:a2a
 */
import { TrustLayer, TrustNotary, TerminalAgent } from '../src/index.js';
import { NotaryClient } from '../src/notary-client.js';
import { createNotaryServer } from '../server/notary-app.js';
import { A2aAgentServer, A2aClient, A2A_VERSION, EXT_TRUST_ENVELOPE } from '../src/a2a.js';

function listen(server) {
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + server.address().port))
  );
}

const step = (icon, title) => console.log(`\n${icon} ${title}\n${'─'.repeat(52)}`);

const NOTARY_TOKEN = 'demo-notary-token';

// ── 场地：一个公证处 + 两台互不相识的终端 ──
const notarySrv = createNotaryServer({ notary: new TrustNotary(), token: NOTARY_TOKEN });
const notaryBase = await listen(notarySrv);

async function mkTerminal({ agentId, principal, anchorId, handler }) {
  const notary = new NotaryClient({ baseUrl: notaryBase, token: NOTARY_TOKEN });
  await notary.init();
  const trust = new TrustLayer();
  trust.anchors.register({ anchorId, type: 'mobile_realname', subjectRef: principal, verified: true });
  trust.agents.create({
    agentId,
    name: '分身-' + agentId,
    ownerPrincipalId: principal,
    anchorId,
    capabilities: handler ? ['procurement'] : ['travel-booking']
  });
  const terminal = new TerminalAgent({ trust, agentId, notary });
  await terminal.registerWithNotary();
  const cred = trust.credentials.issue(agentId);
  const srv = new A2aAgentServer({ terminal, notary, url: 'http://127.0.0.1:0/a2a/v1', handler });
  const base = await srv.listen();
  return { trust, terminal, cred, notary, srv, base };
}

const A = await mkTerminal({ agentId: 'agt_li', principal: 'P_李雷', anchorId: 'anc_li' });
const B = await mkTerminal({
  agentId: 'agt_han',
  principal: 'P_韩梅梅',
  anchorId: 'anc_han',
  handler: async (payload) => ({ ordered: payload.resource, paid: payload.amount, eta: '次日达' })
});

console.log('场地就绪（全部真实 HTTP，零共享内存）：');
console.log('  公证处      ' + notaryBase);
console.log('  李雷终端    ' + A.base);
console.log('  韩梅梅终端  ' + B.base);

const clientA = new A2aClient({ terminal: A.terminal, notary: A.notary });

// ── ① 发现 ──
step('①', 'A2A 发现：李雷分身发现韩梅梅分身（/.well-known/agent-card.json）');
const { a2aCard, endpoint, trustCard } = await clientA.fetchCard(B.base);
console.log(`  name: ${a2aCard.name}  version: ${a2aCard.version}`);
console.log(`  interface: ${a2aCard.supportedInterfaces[0].protocolBinding} ${a2aCard.supportedInterfaces[0].protocolVersion} → ${endpoint}`);
console.log(`  required 扩展: ${a2aCard.capabilities.extensions.map((e) => e.uri).join(', ')}`);
console.log(`  信任卡: ${trustCard.agent_id}（主体 ${trustCard.owner_principal}，公钥已抽出）`);

// ── ② 正常闭环 ──
step('②', '跨机办事闭环：¥450 采购 → 本地闸门 → 信封过网 → 五关验签 → 收据回签 → 锚定');
await A.terminal.notarizeRule({ limits: { max_amount_per_action: 500, max_total_amount: 1200, max_actions: 5 } });
const dlg = A.trust.delegations.create({
  grantorPrincipal: 'P_李雷',
  granteeAgentId: 'agt_li',
  scopes: [{ resource: 'order:*', actions: ['purchase'] }],
  limits: { max_amount_per_action: 800, max_total_amount: 2000, max_actions: 10 },
  approvalPolicy: { auto_approve_under: 1000, require_human_over: 2000 }
});

const ok = await clientA.executeRemote({
  endpoint,
  executorCard: trustCard,
  action: 'purchase',
  resource: 'order:printer-x1',
  amount: 450,
  params: {
    disclosure: {
      is_ai: true,
      agent_id: trustCard.agent_id,
      agent_name: a2aCard.name,
      principal_ref: trustCard.owner_principal,
      label: '本内容由 AI 分身生成',
      standard: 'AI生成合成内容标识办法'
    }
  },
  delegationId: dlg.delegation_id,
  credentialCompact: A.cred.compact
});
console.log(`  任务 ${ok.task.id} → ${ok.task.status.state}`);
console.log(`  执行方输出: ${JSON.stringify(ok.receipt.output)}`);
const stored = await A.notary.pullReceipt(ok.request.request_id);
console.log(`  公证处存证: 收据 ${ok.receiptHash.slice(0, 16)}… 双签 [${stored.signatures.map((s) => s.by).join(' + ')}]`);
await A.terminal.anchorToNotary();
await B.terminal.anchorToNotary();
console.log('  双方本地审计链头已锚定公证处 ✓');

// ── ③ 天花板 ──
step('③', '被攻破的发起方绕过本地闸门（¥600 > 规则 500）强行签发 → 执行方硬拒');
const cardB = B.trust.agents.card('agt_han');
A.trust.agents.registerRemote({ card: cardB });
const bad = A.trust.requests.create({
  initiatorAgentId: 'agt_li',
  executorAgentId: 'agt_han',
  principalId: 'P_李雷',
  action: 'purchase',
  resource: 'order:luxury',
  amount: 600,
  params: {
    disclosure: {
      is_ai: true, agent_id: cardB.agent_id, agent_name: cardB.name,
      principal_ref: cardB.owner_principal, label: '本内容由 AI 分身生成', standard: 'AI生成合成内容标识办法'
    }
  }
});
const forgedEnvelope = A.terminal.buildEnvelope(bad);
try {
  await clientA.sendEnvelope({ endpoint, envelope: forgedEnvelope, text: '强行下单' });
  console.log('  ✗ 不应该走到这里');
} catch (err) {
  console.log(`  执行方拒绝: [${err.code}] ${err.message}`);
  console.log('  ✓ 公证规则天花板在远端生效——本地被攻破也花不出去');
}

// ── ④ 篡改 ──
step('④', '调包信封：金额改成 1 分钱 → 摘要对不上 → 当场检出');
const sneak = {
  ...forgedEnvelope,
  payload: { ...forgedEnvelope.payload, amount: 0.01 }
};
try {
  await clientA.sendEnvelope({ endpoint, envelope: sneak, text: '改成一分钱试试' });
  console.log('  ✗ 不应该走到这里');
} catch (err) {
  console.log(`  执行方拒绝: [${err.code}] ${err.message}`);
}

// ── 收场 ──
await A.srv.close();
await B.srv.close();
await new Promise((resolve) => notarySrv.close(resolve));

console.log('\n' + '═'.repeat(52));
console.log('演示结束：协议是 A2A v1.0 的，信任是中见 ZhongJian 的。');
console.log(`信封挂载点: Message.metadata.${EXT_TRUST_ENVELOPE}（版本 ${A2A_VERSION}）`);
