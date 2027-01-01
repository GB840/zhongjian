import { TrustError } from './errors.js';
import { nowIso, newId, deepClone } from './util.js';

/**
 * TaskMarket —— 任务市场（中见 ZhongJian · 产品轨：找活 → 报价 → 成单 → 信誉）。
 *
 * 定位（docs/中和架构总设计.md §4 产品主流程第 1 块缺口）：
 *  - 市场层只做"发现与撮合"：卖方挂牌、买方发需求、承接方报价、客户接单；
 *  - 成单的那一刻落进 EscrowRegistry 担保交易状态机——市场不管钱，钱走托管；
 *  - 信誉不另建系统：从 escrow 结局（完成/争议/退款）+ 客户评分推导，市场的排序就是信誉排序。
 *
 * 与信任层的关系：audit / agents / escrow 全部注入复用，不自造信任机制。
 * 每个市场动作进审计哈希链。
 *
 * 三张板：
 *   listings —— 卖方目录：我能干什么、多少钱（OPEN / PAUSED / CLOSED）
 *   jobs     —— 买方需求板：我要找人做什么、预算多少（OPEN / ASSIGNED / CLOSED）
 *   offers   —— 报价：谁想接这个活、要多少钱（PENDING / ACCEPTED / REJECTED / WITHDRAWN）
 */

export const LISTING_STATUS = Object.freeze(['OPEN', 'PAUSED', 'CLOSED']);
export const JOB_STATUS = Object.freeze(['OPEN', 'ASSIGNED', 'CLOSED']);
export const OFFER_STATUS = Object.freeze(['PENDING', 'ACCEPTED', 'REJECTED', 'WITHDRAWN']);

/** 信誉分公式（可解释、确定性）：50*完成率 + 10*平均评分 − 15*退款笔数，夹在 0-100。 */
export function reputationScore({ completed, refunded, disputed, avgRating }) {
  const total = completed + refunded;
  if (total === 0 && disputed === 0) return null; // 无记录 ≠ 0 分：新人与差评分开
  const completionRate = total > 0 ? completed / total : 0;
  const ratingPart = avgRating == null ? 25 : 10 * avgRating; // 无评分时按中性 2.5 折算
  const raw = 50 * completionRate + ratingPart - 15 * refunded;
  return Math.max(0, Math.min(100, Math.round(raw)));
}

export class TaskMarket {
  constructor({ audit, agents, escrow }) {
    if (!audit || !agents || !escrow) {
      throw new TrustError('E_MARKET_INVALID', 'audit、agents、escrow 必填（复用信任层原语，不自造）');
    }
    this.audit = audit;
    this.agents = agents;
    this.escrow = escrow;
    /** listing_id -> listing */
    this.listings = new Map();
    /** job_id -> job */
    this.jobs = new Map();
    /** offer_id -> offer */
    this.offers = new Map();
    /** deal task_id -> [{ rater, ratee, rating, comment, at }]（一个 deal 每方只评一次） */
    this.ratings = new Map();
  }

  // ── 卖方目录 ──

  /** 分身挂牌：我能干什么、多少钱。 */
  publishListing({ agentId, skill, title, description = '', priceMin = 0, priceMax = 0, tags = [] }) {
    this.agents.require(agentId);
    if (!skill || !title) {
      throw new TrustError('E_MARKET_INVALID', 'skill 与 title 必填');
    }
    if (!Number.isFinite(priceMin) || !Number.isFinite(priceMax) || priceMin < 0 || priceMax < priceMin) {
      throw new TrustError('E_MARKET_INVALID', '价格区间不合法：需要 0 ≤ priceMin ≤ priceMax');
    }
    const listing = {
      listing_id: newId('lst'),
      agent_id: agentId,
      owner_principal: this.agents.get(agentId).owner_principal,
      skill,
      title,
      description,
      price_min: priceMin,
      price_max: priceMax,
      tags: [...new Set(tags)],
      status: 'OPEN',
      created_at: nowIso()
    };
    this.listings.set(listing.listing_id, listing);
    this.audit.append('MARKET_LISTING_PUBLISHED', {
      listing_id: listing.listing_id,
      agent_id: agentId,
      skill,
      price_min: priceMin,
      price_max: priceMax
    });
    return listing;
  }

  /** 只有挂牌人本人（分身或其主体）能改挂牌状态。 */
  setListingStatus(listingId, { by, status }) {
    const listing = this.requireListing(listingId);
    if (!LISTING_STATUS.includes(status)) {
      throw new TrustError('E_MARKET_INVALID', '挂牌状态必须是 ' + LISTING_STATUS.join(' / '));
    }
    this.assertOwner(listing, by, '挂牌');
    const from = listing.status;
    listing.status = status;
    this.audit.append('MARKET_LISTING_STATUS', { listing_id: listingId, from, to: status, by });
    return listing;
  }

  /**
   * 搜服务目录：只返回 OPEN 的挂牌，按承接方信誉分降序、同分按最低价升序。
   * 信誉排序是市场层的核心：履约记录直接决定曝光。
   */
  searchListings({ skill = null, tag = null, maxPrice = null, q = null } = {}) {
    let results = [...this.listings.values()].filter((l) => l.status === 'OPEN');
    if (skill) results = results.filter((l) => l.skill === skill);
    if (tag) results = results.filter((l) => l.tags.includes(tag));
    if (maxPrice != null) results = results.filter((l) => l.price_min <= maxPrice);
    if (q) {
      const needle = String(q).toLowerCase();
      results = results.filter(
        (l) =>
          l.title.toLowerCase().includes(needle) ||
          l.description.toLowerCase().includes(needle) ||
          l.tags.some((t) => t.toLowerCase().includes(needle))
      );
    }
    return results
      .map((l) => ({ ...l, reputation: this.reputation(l.agent_id) }))
      .sort((a, b) => {
        const sa = a.reputation?.score ?? -1;
        const sb = b.reputation?.score ?? -1;
        if (sa !== sb) return sb - sa;
        return a.price_min - b.price_min;
      });
  }

  // ── 买方需求板 ──

  /** 客户发需求：找谁干活、预算多少。 */
  postJob({ clientAgentId, title, requirement = '', budget, deadline = null, tags = [] }) {
    this.agents.require(clientAgentId);
    if (!title) {
      throw new TrustError('E_MARKET_INVALID', 'title 必填');
    }
    if (!Number.isFinite(budget) || budget <= 0) {
      throw new TrustError('E_MARKET_INVALID', 'budget 必须为正数');
    }
    const job = {
      job_id: newId('job'),
      client_agent: clientAgentId,
      client_principal: this.agents.get(clientAgentId).owner_principal,
      title,
      requirement,
      budget,
      deadline,
      tags: [...new Set(tags)],
      status: 'OPEN',
      created_at: nowIso()
    };
    this.jobs.set(job.job_id, job);
    this.audit.append('MARKET_JOB_POSTED', { job_id: job.job_id, client: clientAgentId, budget });
    return job;
  }

  listOpenJobs({ tag = null } = {}) {
    let jobs = [...this.jobs.values()].filter((j) => j.status === 'OPEN');
    if (tag) jobs = jobs.filter((j) => j.tags.includes(tag));
    return jobs;
  }

  closeJob(jobId, { by, reason = '' } = {}) {
    const job = this.requireJob(jobId);
    this.assertJobClient(job, by, '关闭需求');
    if (job.status !== 'OPEN') {
      throw new TrustError('E_MARKET_STATE', '只有 OPEN 的需求可以关闭，当前: ' + job.status);
    }
    job.status = 'CLOSED';
    this.audit.append('MARKET_JOB_CLOSED', { job_id: jobId, by, reason });
    return job;
  }

  // ── 报价 ──

  /** 承接方对需求报价。预算是硬约束（本版产品规则：报价不许超预算）。 */
  submitOffer({ jobId, workerAgentId, price, message = '', etaDays = null }) {
    const job = this.requireJob(jobId);
    this.agents.require(workerAgentId);
    if (job.status !== 'OPEN') {
      throw new TrustError('E_MARKET_STATE', '需求不在接单状态，当前: ' + job.status);
    }
    if (workerAgentId === job.client_agent) {
      throw new TrustError('E_MARKET_INVALID', '不能对自己发的需求报价');
    }
    if (!Number.isFinite(price) || price <= 0) {
      throw new TrustError('E_MARKET_INVALID', '报价必须为正数');
    }
    if (price > job.budget) {
      throw new TrustError('E_OFFER_OVER_BUDGET', '报价 ¥' + price + ' 超出预算 ¥' + job.budget);
    }
    const dup = [...this.offers.values()].find(
      (o) => o.job_id === jobId && o.worker_agent === workerAgentId && ['PENDING', 'ACCEPTED'].includes(o.status)
    );
    if (dup) {
      throw new TrustError('E_OFFER_DUPLICATE', '该分身已有在途报价: ' + dup.offer_id);
    }
    const offer = {
      offer_id: newId('ofr'),
      job_id: jobId,
      worker_agent: workerAgentId,
      worker_principal: this.agents.get(workerAgentId).owner_principal,
      price,
      message,
      eta_days: etaDays,
      status: 'PENDING',
      created_at: nowIso()
    };
    this.offers.set(offer.offer_id, offer);
    this.audit.append('MARKET_OFFER_SUBMITTED', {
      offer_id: offer.offer_id,
      job_id: jobId,
      worker: workerAgentId,
      price
    });
    return offer;
  }

  /**
   * 客户接受报价 = 成单：落 EscrowRegistry 担保交易（OFFERED→立即 ACCEPTED），
   * 需求板转 ASSIGNED，其余在途报价自动拒绝。
   */
  acceptOffer(offerId, { by } = {}) {
    const offer = this.requireOffer(offerId);
    const job = this.requireJob(offer.job_id);
    this.assertJobClient(job, by, '接受报价');
    if (offer.status !== 'PENDING') {
      throw new TrustError('E_MARKET_STATE', '报价不在待定状态，当前: ' + offer.status);
    }
    if (job.status !== 'OPEN') {
      throw new TrustError('E_MARKET_STATE', '需求不在接单状态，当前: ' + job.status);
    }

    const task = this.escrow.post({
      clientAgentId: job.client_agent,
      providerAgentId: offer.worker_agent,
      title: job.title,
      amount: offer.price,
      acceptance: job.requirement || null,
      deadline: job.deadline,
      params: { job_id: job.job_id, offer_id: offer.offer_id, requirement: job.requirement }
    });
    this.escrow.accept(task.task_id, { by: offer.worker_agent, note: '报价被接受，成单成立' });

    offer.status = 'ACCEPTED';
    job.status = 'ASSIGNED';
    job.assigned_task_id = task.task_id;
    for (const o of this.offers.values()) {
      if (o.job_id === job.job_id && o.offer_id !== offer.offer_id && o.status === 'PENDING') {
        o.status = 'REJECTED';
        this.audit.append('MARKET_OFFER_REJECTED', { offer_id: o.offer_id, job_id: job.job_id, by: 'auto' });
      }
    }
    this.audit.append('MARKET_OFFER_ACCEPTED', {
      offer_id: offer.offer_id,
      job_id: job.job_id,
      deal_task_id: task.task_id,
      price: offer.price
    });
    return { job, offer, task };
  }

  rejectOffer(offerId, { by, reason = '' } = {}) {
    const offer = this.requireOffer(offerId);
    const job = this.requireJob(offer.job_id);
    this.assertJobClient(job, by, '拒绝报价');
    if (offer.status !== 'PENDING') {
      throw new TrustError('E_MARKET_STATE', '报价不在待定状态，当前: ' + offer.status);
    }
    offer.status = 'REJECTED';
    this.audit.append('MARKET_OFFER_REJECTED', { offer_id: offerId, job_id: offer.job_id, by, reason });
    return offer;
  }

  /** 承接方撤回报价（仅 PENDING）。 */
  withdrawOffer(offerId, { by } = {}) {
    const offer = this.requireOffer(offerId);
    if (by !== offer.worker_agent && by !== offer.worker_principal) {
      throw new TrustError('E_MARKET_ROLE', '只有报价方本人可撤回报价');
    }
    if (offer.status !== 'PENDING') {
      throw new TrustError('E_MARKET_STATE', '报价不在待定状态，当前: ' + offer.status);
    }
    offer.status = 'WITHDRAWN';
    this.audit.append('MARKET_OFFER_WITHDRAWN', { offer_id: offerId, by });
    return offer;
  }

  offersOf(jobId) {
    return [...this.offers.values()].filter((o) => o.job_id === jobId);
  }

  // ── 信誉（从 escrow 结局 + 评分推导，不另建系统） ──

  /** 客户给已完成的 deal 评分（1-5）。只有放款成功的 deal 可评，且只评承接方。 */
  rateDeal(dealTaskId, { by, rating, comment = '' } = {}) {
    const task = this.escrow.require(dealTaskId);
    if (by !== task.client_agent && by !== task.client_principal) {
      throw new TrustError('E_MARKET_ROLE', '只有客户侧可评分');
    }
    if (task.settlement?.outcome !== 'RELEASED') {
      throw new TrustError('E_MARKET_STATE', '只有放款成功的 deal 可以评分，当前: ' + (task.settlement?.outcome ?? task.status));
    }
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      throw new TrustError('E_MARKET_INVALID', '评分必须是 1-5 的整数');
    }
    const entries = this.ratings.get(dealTaskId) ?? [];
    if (entries.some((r) => r.rater === by)) {
      throw new TrustError('E_MARKET_DUPLICATE', '该 deal 已评过分');
    }
    const entry = { deal_id: dealTaskId, rater: by, ratee: task.provider_agent, rating, comment, at: nowIso() };
    entries.push(entry);
    this.ratings.set(dealTaskId, entries);
    this.audit.append('MARKET_DEAL_RATED', {
      deal_id: dealTaskId,
      ratee: entry.ratee,
      rating,
      rater: by
    });
    return entry;
  }

  /**
   * 信誉档案：escrow 结局 + 评分推导。
   * score 公式见 reputationScore；completed/refunded/disputed 全部来自 escrow 台账（可审计）。
   */
  reputation(agentId) {
    let completed = 0;
    let refunded = 0;
    let disputed = 0;
    let earned = 0;
    for (const task of this.escrow.map.values()) {
      if (task.provider_agent !== agentId) continue;
      if (task.settlement?.outcome === 'RELEASED') {
        completed += 1;
        earned += task.settlement.amount;
      } else if (task.settlement?.outcome === 'REFUNDED') {
        refunded += 1;
      }
      if (task.dispute) disputed += 1;
    }
    const mine = [...this.ratings.values()].flat().filter((r) => r.ratee === agentId);
    const avgRating = mine.length ? mine.reduce((n, r) => n + r.rating, 0) / mine.length : null;
    return {
      agent_id: agentId,
      score: reputationScore({ completed, refunded, disputed, avgRating }),
      completed,
      refunded,
      disputed,
      earned,
      avg_rating: avgRating == null ? null : Math.round(avgRating * 10) / 10,
      rating_count: mine.length
    };
  }

  // ── 查询与内部 ──

  // ── 落盘 ──

  snapshot() {
    return {
      listings: [...this.listings.values()].map(deepClone),
      jobs: [...this.jobs.values()].map(deepClone),
      offers: [...this.offers.values()].map(deepClone),
      ratings: [...this.ratings.entries()].map(([dealId, entries]) => [dealId, deepClone(entries)])
    };
  }

  /** 恢复：不写审计（历史事件已在恢复的链里）。 */
  restore(data = {}) {
    for (const field of ['listings', 'jobs', 'offers']) {
      if (!Array.isArray(data[field])) {
        throw new TrustError('E_MARKET_INVALID', '恢复的市场快照缺少 ' + field + ' 数组');
      }
    }
    this.listings = new Map(data.listings.map((l) => [l.listing_id, l]));
    this.jobs = new Map(data.jobs.map((j) => [j.job_id, j]));
    this.offers = new Map(data.offers.map((o) => [o.offer_id, o]));
    this.ratings = new Map((data.ratings ?? []).map(([dealId, entries]) => [dealId, entries]));
    return this;
  }

  requireListing(listingId) {
    const l = this.listings.get(listingId);
    if (!l) throw new TrustError('E_MARKET_NOT_FOUND', '挂牌不存在: ' + listingId);
    return l;
  }

  requireJob(jobId) {
    const j = this.jobs.get(jobId);
    if (!j) throw new TrustError('E_MARKET_NOT_FOUND', '需求不存在: ' + jobId);
    return j;
  }

  requireOffer(offerId) {
    const o = this.offers.get(offerId);
    if (!o) throw new TrustError('E_MARKET_NOT_FOUND', '报价不存在: ' + offerId);
    return o;
  }

  assertOwner(listing, by, what) {
    if (!by) throw new TrustError('E_MARKET_ROLE', '操作者必填');
    if (by !== listing.agent_id && by !== listing.owner_principal) {
      throw new TrustError('E_MARKET_ROLE', '只有挂牌方本人可' + what);
    }
  }

  assertJobClient(job, by, what) {
    if (!by) throw new TrustError('E_MARKET_ROLE', '操作者必填');
    if (by !== job.client_agent && by !== job.client_principal) {
      throw new TrustError('E_MARKET_ROLE', '只有需求方（' + job.client_agent + '）可' + what);
    }
  }
}
