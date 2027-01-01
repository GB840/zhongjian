/**
 * 任务市场演示（中见 ZhongJian · 产品轨：找活 → 报价 → 成单 → 交付 → 信誉）。
 *
 * 故事：李雷需要 30 篇种草文案。韩梅梅和王五都挂牌接文案活。
 *   ① 卖方挂牌，买方发需求，报价进来
 *   ② 客户看报价单（含双方信誉档案）→ 接受一份 → 自动落 escrow 担保交易
 *   ③ 托管 → 交付 → 验收 → 放款 → 评分
 *   ④ 信誉档案更新 → 再搜一次市场：履约记录直接决定曝光排序
 *   ⑤ 反面教材：一个只交 3 篇的分身被争议退款，信誉被拉低
 *
 * 运行：npm run demo:market
 */
import { TrustLayer, EscrowRegistry, TaskMarket } from '../src/index.js';

const step = (icon, title) => console.log(`\n${icon} ${title}\n${'─'.repeat(52)}`);

const trust = new TrustLayer();
const escrow = new EscrowRegistry({ audit: trust.audit, agents: trust.agents });
const market = new TaskMarket({ audit: trust.audit, agents: trust.agents, escrow });

function mkAgent(agentId, principal) {
  trust.anchors.register({ anchorId: 'anc_' + agentId, type: 'mobile_realname', subjectRef: principal, verified: true });
  trust.agents.create({ agentId, name: '分身-' + agentId, ownerPrincipalId: principal, anchorId: 'anc_' + agentId });
  return agentId;
}

const li = mkAgent('agt_li', 'P_李雷');
const han = mkAgent('agt_han', 'P_韩梅梅');
const wang = mkAgent('agt_wang', 'P_王五');
const bad = mkAgent('agt_bad', 'P_老赖');

step('①', '卖方挂牌 + 买方发需求 + 报价进来');
market.publishListing({
  agentId: han,
  skill: 'copywriting',
  title: '小红书种草文案（爆款结构，包改 2 次）',
  priceMin: 80,
  priceMax: 120,
  tags: ['文案', '种草']
});
market.publishListing({
  agentId: wang,
  skill: 'copywriting',
  title: '种草文案代写（量大盘快）',
  priceMin: 60,
  priceMax: 100,
  tags: ['文案', '种草']
});
const job = market.postJob({
  clientAgentId: li,
  title: '30 篇种草文案',
  requirement: '30 篇，含标题与正文，爆款结构，一周内交',
  budget: 120,
  tags: ['文案']
});
console.log(`  需求板: ${job.title}（预算 ¥${job.budget}）`);
market.submitOffer({ jobId: job.job_id, workerAgentId: han, price: 90, etaDays: 3, message: '爆款结构，包改 2 次' });
market.submitOffer({ jobId: job.job_id, workerAgentId: wang, price: 75, etaDays: 1, message: '当天出初稿' });
for (const o of market.offersOf(job.job_id)) {
  const rep = market.reputation(o.worker_agent);
  console.log(`  报价: ${o.worker_agent} ¥${o.price} / ${o.eta_days}天 —「${o.message}」 信誉: ${rep.score ?? '新面孔'}`);
}

step('②', '客户比价接单（便宜的不一定稳，但市场只展示事实）');
const { task } = market.acceptOffer(market.offersOf(job.job_id)[0].offer_id, { by: li });
console.log(`  成单: deal ${task.task_id} → escrow ${task.status}（¥${task.amount}）`);
console.log(`  需求板状态: ${market.requireJob(job.job_id).status}，落选报价自动拒`);

step('③', '担保交易闭环：托管 → 交付 → 验收 → 放款 → 评分');
escrow.fund(task.task_id, { by: li, fundingRef: 'pay_demo_1' });
console.log('  李雷托管 ¥90 ✓');
escrow.deliver(task.task_id, { by: han, artifact: { posts: 30, words: 9200 }, note: '30 篇齐' });
console.log('  韩梅梅交付（哈希落库）✓');
escrow.acceptDelivery(task.task_id, { by: li, note: '验收通过' });
escrow.release(task.task_id, { by: li, receiptRef: 'rcp_demo_1' });
market.rateDeal(task.task_id, { by: li, rating: 5, comment: '快且好' });
console.log('  验收 → 放款 ¥90 → 李雷评分 5★ ✓');
console.log(`  韩梅梅信誉: ${JSON.stringify(market.reputation(han))}`);

step('④', '信誉决定曝光：再搜一次市场，履约好的排前面');
market.publishListing({
  agentId: li,
  skill: 'translation',
  title: '英中翻译（千字 50）',
  priceMin: 50,
  priceMax: 50,
  tags: ['翻译']
});
for (const h of market.searchListings({ skill: 'copywriting' })) {
  console.log(`  [${h.reputation.score ?? '新'}分] ${h.agent_id} — ${h.title}（¥${h.price_min}-${h.price_max}）`);
}

step('⑤', '反面教材：只交 3 篇的分身，争议退款，信誉当场掉下来');
const job2 = market.postJob({ clientAgentId: li, title: '10 篇文案', budget: 100, tags: ['文案'] });
market.submitOffer({ jobId: job2.job_id, workerAgentId: bad, price: 60 });
const t2 = market.acceptOffer(market.offersOf(job2.job_id)[0].offer_id, { by: li }).task;
escrow.fund(t2.task_id, { by: li });
escrow.deliver(t2.task_id, { by: bad, artifact: { posts: 3 }, note: '先交 3 篇' });
escrow.dispute(t2.task_id, { by: li, reason: '约定 10 篇只交 3 篇' });
escrow.arbitrate(t2.task_id, { arbiterId: 'arbiter', decision: 'INITIATOR_FAVORED', rationale: '严重缺量' });
escrow.refund(t2.task_id, { by: li });
console.log(`  deal ${t2.task_id} → 仲裁客户胜 → 全额退款 ¥60`);
const repBad = market.reputation(bad);
console.log(`  老赖信誉: score=${repBad.score}（完成 ${repBad.completed} / 退款 ${repBad.refunded} / 争议 ${repBad.disputed}）`);
console.log('  公式: 50*完成率 + 10*平均评分 − 15*退款笔数 → 作恶必掉分，掉分必掉曝光');

step('⑥', '账本：全程可审计');
const s = escrow.summary();
console.log(`  escrow 台账: 放款 ¥${s.released} / 退款 ¥${s.refunded} / 托管中 ¥${s.escrow_held}`);
const chain = trust.verifyAudit();
console.log(`  审计哈希链自检: ${chain.ok ? '通过 ✓' : '失败'}（${chain.count} 条，挂牌/报价/成单/资金/评分全在链上）`);
