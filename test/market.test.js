import { test } from 'node:test';
import assert from 'node:assert/strict';

import { TrustLayer, TrustError, EscrowRegistry, TaskMarket, reputationScore } from '../src/index.js';

function assertTrustError(fn, code) {
  assert.throws(fn, (err) => err instanceof TrustError && err.code === code, '期望错误码 ' + code);
}

/** 造一套市场环境：一个信任层 + escrow + market 共享审计链与身份注册表 */
function mkMarket() {
  const trust = new TrustLayer();
  const escrow = new EscrowRegistry({ audit: trust.audit, agents: trust.agents });
  const market = new TaskMarket({ audit: trust.audit, agents: trust.agents, escrow });
  return { trust, escrow, market };
}

function mkAgent(trust, agentId, principal) {
  const anchorId = 'anc_' + agentId;
  trust.anchors.register({ anchorId, type: 'mobile_realname', subjectRef: principal, verified: true });
  trust.agents.create({ agentId, name: '分身-' + agentId, ownerPrincipalId: principal, anchorId });
  return agentId;
}

test('挂牌与搜索：过滤、只返 OPEN、信誉排序、撤牌不可见、非本人不可改', () => {
  const { trust, escrow, market } = mkMarket();
  const han = mkAgent(trust, 'agt_han', 'P_han');
  const wang = mkAgent(trust, 'agt_wang', 'P_wang');

  const l1 = market.publishListing({
    agentId: han,
    skill: 'copywriting',
    title: '小红书种草文案 30 篇',
    description: '爆款结构，包改 2 次',
    priceMin: 80,
    priceMax: 120,
    tags: ['文案', '种草']
  });
  const l2 = market.publishListing({
    agentId: wang,
    skill: 'copywriting',
    title: '公众号长文代写',
    priceMin: 200,
    priceMax: 400,
    tags: ['文案', '长文']
  });
  const l3 = market.publishListing({
    agentId: wang,
    skill: 'design',
    title: 'Logo 设计',
    priceMin: 500,
    priceMax: 800,
    tags: ['设计']
  });

  // skill 过滤
  let hits = market.searchListings({ skill: 'copywriting' });
  assert.equal(hits.length, 2);
  assert.ok(hits.every((h) => h.skill === 'copywriting'));

  // tag 过滤
  hits = market.searchListings({ tag: '种草' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].listing_id, l1.listing_id);

  // 价格上限过滤
  hits = market.searchListings({ maxPrice: 150 });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].listing_id, l1.listing_id);

  // 只返回 OPEN：王五把 logo 挂牌暂停后搜 design 不再出现
  market.setListingStatus(l3.listing_id, { by: wang, status: 'PAUSED' });
  assert.equal(market.searchListings({ skill: 'design' }).length, 0);

  // 非本人不能改挂牌（韩梅梅的分身动王五的挂牌 → 拒）
  assertTrustError(() => market.setListingStatus(l2.listing_id, { by: han, status: 'CLOSED' }), 'E_MARKET_ROLE');

  // 恢复后可见
  market.setListingStatus(l3.listing_id, { by: 'P_wang', status: 'OPEN' }); // 主体也能操作
  assert.equal(market.searchListings({ skill: 'design' }).length, 1);
});

test('发需求与报价：预算硬约束、重复报价拒绝、自报价拒绝', () => {
  const { trust, escrow, market } = mkMarket();
  const li = mkAgent(trust, 'agt_li', 'P_li');
  const han = mkAgent(trust, 'agt_han', 'P_han');

  const job = market.postJob({
    clientAgentId: li,
    title: '写 30 篇种草文案',
    requirement: '30 篇，含标题与正文，爆款结构',
    budget: 120,
    tags: ['文案']
  });
  assert.equal(job.status, 'OPEN');
  assert.equal(market.listOpenJobs().length, 1);

  // 超预算 → 拒
  assertTrustError(
    () => market.submitOffer({ jobId: job.job_id, workerAgentId: han, price: 150 }),
    'E_OFFER_OVER_BUDGET'
  );
  // 非正数 → 拒
  assertTrustError(() => market.submitOffer({ jobId: job.job_id, workerAgentId: han, price: 0 }), 'E_MARKET_INVALID');
  // 客户自报价 → 拒
  assertTrustError(
    () => market.submitOffer({ jobId: job.job_id, workerAgentId: li, price: 100 }),
    'E_MARKET_INVALID'
  );

  const offer = market.submitOffer({ jobId: job.job_id, workerAgentId: han, price: 90, etaDays: 3 });
  assert.equal(offer.status, 'PENDING');
  // 重复在途报价 → 拒
  assertTrustError(
    () => market.submitOffer({ jobId: job.job_id, workerAgentId: han, price: 95 }),
    'E_OFFER_DUPLICATE'
  );
});

test('接受报价成单：落 escrow 且直达 ACCEPTED，其余报价自动拒，需求板转 ASSIGNED', () => {
  const { trust, escrow, market } = mkMarket();
  const li = mkAgent(trust, 'agt_li', 'P_li');
  const han = mkAgent(trust, 'agt_han', 'P_han');
  const wang = mkAgent(trust, 'agt_wang', 'P_wang');

  const job = market.postJob({ clientAgentId: li, title: '30 篇种草文案', budget: 120, tags: ['文案'] });
  const oHan = market.submitOffer({ jobId: job.job_id, workerAgentId: han, price: 90 });
  const oWang = market.submitOffer({ jobId: job.job_id, workerAgentId: wang, price: 110 });

  // 非客户不能接受报价
  assertTrustError(() => market.acceptOffer(oWang.offer_id, { by: han }), 'E_MARKET_ROLE');

  const { job: j2, offer, task } = market.acceptOffer(oHan.offer_id, { by: li });
  assert.equal(offer.status, 'ACCEPTED');
  assert.equal(j2.status, 'ASSIGNED');
  assert.equal(task.status, 'ACCEPTED', '成单即直达 escrow ACCEPTED');
  assert.equal(task.amount, 90);
  assert.equal(task.provider_agent, han);
  assert.equal(task.params.job_id, job.job_id);
  assert.equal(j2.assigned_task_id, task.task_id);

  const oWangAfter = market.requireOffer(oWang.offer_id);
  assert.equal(oWangAfter.status, 'REJECTED', '落选报价自动拒绝');

  // 成单后不能再对同一需求报价
  assertTrustError(
    () => market.submitOffer({ jobId: job.job_id, workerAgentId: wang, price: 100 }),
    'E_MARKET_STATE'
  );
});

test('市场全链路到信誉：接单→托管→交付→验收→放款→评分→信誉上涨', () => {
  const { trust, escrow, market } = mkMarket();
  const li = mkAgent(trust, 'agt_li', 'P_li');
  const han = mkAgent(trust, 'agt_han', 'P_han');

  // 成单前：无记录 → score 为 null（新人与差评分开）
  const before = market.reputation(han);
  assert.equal(before.score, null);

  const job = market.postJob({ clientAgentId: li, title: '30 篇种草文案', requirement: '30 篇', budget: 120 });
  const offer = market.submitOffer({ jobId: job.job_id, workerAgentId: han, price: 90 });
  const { task } = market.acceptOffer(offer.offer_id, { by: li });

  escrow.fund(task.task_id, { by: li, fundingRef: 'pay_001' });
  escrow.deliver(task.task_id, { by: han, artifact: { posts: 30, words: 9000 }, note: '30 篇齐' });
  escrow.acceptDelivery(task.task_id, { by: li, note: '验收通过' });
  escrow.release(task.task_id, { by: li, receiptRef: 'rcp_001' });

  // 评分
  market.rateDeal(task.task_id, { by: li, rating: 5, comment: '快且好' });
  const rep = market.reputation(han);
  assert.equal(rep.completed, 1);
  assert.equal(rep.earned, 90);
  assert.equal(rep.avg_rating, 5);
  assert.equal(rep.score, Math.round(50 * 1 + 10 * 5), '公式：50*完成率 + 10*平均评分 = 100');

  // 排序里应该体现信誉
  market.publishListing({ agentId: han, skill: 'copywriting', title: '种草文案', priceMin: 80, priceMax: 120 });
  const hits = market.searchListings({ skill: 'copywriting' });
  assert.equal(hits[0].reputation.score, 100);
});

test('信誉区分好坏：退款拉分，公式可解释；争议计入 disputed', () => {
  const { trust, escrow, market } = mkMarket();
  const li = mkAgent(trust, 'agt_li', 'P_li');
  const bad = mkAgent(trust, 'agt_bad', 'P_bad');
  const good = mkAgent(trust, 'agt_good', 'P_good');

  // bad：一笔完成（评分 2）+ 一笔退款
  const j1 = market.postJob({ clientAgentId: li, title: '活1', budget: 100 });
  const o1 = market.submitOffer({ jobId: j1.job_id, workerAgentId: bad, price: 100 });
  const t1 = market.acceptOffer(o1.offer_id, { by: li }).task;
  escrow.fund(t1.task_id, { by: li });
  escrow.deliver(t1.task_id, { by: bad, artifact: { ok: true } });
  escrow.acceptDelivery(t1.task_id, { by: li });
  escrow.release(t1.task_id, { by: li });
  market.rateDeal(t1.task_id, { by: li, rating: 2, comment: '质量一般' });

  const j2 = market.postJob({ clientAgentId: li, title: '活2', budget: 100 });
  const o2 = market.submitOffer({ jobId: j2.job_id, workerAgentId: bad, price: 100 });
  const t2 = market.acceptOffer(o2.offer_id, { by: li }).task;
  escrow.fund(t2.task_id, { by: li });
  escrow.deliver(t2.task_id, { by: bad, artifact: { posts: 3 } });
  escrow.dispute(t2.task_id, { by: li, reason: '只交了 3 篇' });
  escrow.arbitrate(t2.task_id, { arbiterId: 'arbiter', decision: 'INITIATOR_FAVORED', rationale: '严重缺量' });
  escrow.refund(t2.task_id, { by: li });

  const repBad = market.reputation(bad);
  assert.equal(repBad.completed, 1);
  assert.equal(repBad.refunded, 1);
  assert.equal(repBad.disputed, 1);
  assert.equal(
    repBad.score,
    reputationScore({ completed: 1, refunded: 1, disputed: 1, avgRating: 2 }),
    '分数与公式一致'
  );
  assert.ok(repBad.score < 60, '完成+退款各一笔、评分 2 → 分数必须明显低于满分: ' + repBad.score);

  // good：无记录
  assert.equal(market.reputation(good).score, null);

  // 排序：good（null 分排最后但视为 -1）——实际上 bad 有分，good 无分排后
  market.publishListing({ agentId: bad, skill: 'copywriting', title: 'bad 的挂牌' });
  market.publishListing({ agentId: good, skill: 'copywriting', title: 'good 的挂牌' });
  const hits = market.searchListings({ skill: 'copywriting' });
  assert.equal(hits[0].agent_id, bad, '有记录的 bad 排在无记录的 good 前（有分 > 无分）');
});

test('评分规则：未放款不能评、重复评分拒绝、非客户不能评', () => {
  const { trust, escrow, market } = mkMarket();
  const li = mkAgent(trust, 'agt_li', 'P_li');
  const han = mkAgent(trust, 'agt_han', 'P_han');

  const job = market.postJob({ clientAgentId: li, title: '活', budget: 100 });
  const offer = market.submitOffer({ jobId: job.job_id, workerAgentId: han, price: 80 });
  const { task } = market.acceptOffer(offer.offer_id, { by: li });
  escrow.fund(task.task_id, { by: li });
  escrow.deliver(task.task_id, { by: han, artifact: { ok: true } });

  // 未放款 → 不能评
  assertTrustError(() => market.rateDeal(task.task_id, { by: li, rating: 5 }), 'E_MARKET_STATE');

  escrow.acceptDelivery(task.task_id, { by: li });
  escrow.release(task.task_id, { by: li });

  // 非客户不能评
  assertTrustError(() => market.rateDeal(task.task_id, { by: han, rating: 5 }), 'E_MARKET_ROLE');
  // 非法分值
  assertTrustError(() => market.rateDeal(task.task_id, { by: li, rating: 6 }), 'E_MARKET_INVALID');
  // 正常评一次
  market.rateDeal(task.task_id, { by: li, rating: 4 });
  // 重复评 → 拒
  assertTrustError(() => market.rateDeal(task.task_id, { by: li, rating: 5 }), 'E_MARKET_DUPLICATE');
});

test('报价管理：worker 撤单、客户拒单、客户关板', () => {
  const { trust, escrow, market } = mkMarket();
  const li = mkAgent(trust, 'agt_li', 'P_li');
  const han = mkAgent(trust, 'agt_han', 'P_han');
  const wang = mkAgent(trust, 'agt_wang', 'P_wang');

  const job = market.postJob({ clientAgentId: li, title: '活', budget: 100 });
  const o1 = market.submitOffer({ jobId: job.job_id, workerAgentId: han, price: 80 });
  const o2 = market.submitOffer({ jobId: job.job_id, workerAgentId: wang, price: 95 });

  // 非 worker 不能撤
  assertTrustError(() => market.withdrawOffer(o1.offer_id, { by: li }), 'E_MARKET_ROLE');
  market.withdrawOffer(o1.offer_id, { by: han });
  assert.equal(market.requireOffer(o1.offer_id).status, 'WITHDRAWN');

  market.rejectOffer(o2.offer_id, { by: li, reason: '价格偏高' });
  assert.equal(market.requireOffer(o2.offer_id).status, 'REJECTED');

  market.closeJob(job.job_id, { by: li, reason: '暂不做了' });
  assert.equal(market.listOpenJobs().length, 0);
});

test('市场动作全部进审计哈希链，链自检通过', () => {
  const { trust, escrow, market } = mkMarket();
  const li = mkAgent(trust, 'agt_li', 'P_li');
  const han = mkAgent(trust, 'agt_han', 'P_han');

  market.publishListing({ agentId: han, skill: 's', title: 't', priceMin: 1, priceMax: 2 });
  const job = market.postJob({ clientAgentId: li, title: '活', budget: 100 });
  const offer = market.submitOffer({ jobId: job.job_id, workerAgentId: han, price: 80 });
  const { task } = market.acceptOffer(offer.offer_id, { by: li });
  escrow.fund(task.task_id, { by: li });
  escrow.deliver(task.task_id, { by: han, artifact: {} });
  escrow.acceptDelivery(task.task_id, { by: li });
  escrow.release(task.task_id, { by: li });
  market.rateDeal(task.task_id, { by: li, rating: 5 });

  const check = trust.verifyAudit();
  assert.equal(check.ok, true);
  assert.ok(check.count >= 8, '发布/发需求/报价/成单/托管/交付/验收/放款/评分都该在链上: ' + check.count);
});
