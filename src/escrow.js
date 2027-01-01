import { TrustError } from './errors.js';
import { nowIso, newId, sha256, canonicalJson, deepClone } from './util.js';

/**
 * EscrowRegistry —— 担保交易（托管）状态机，"找活 → 接单 → 交付 → 拿钱"的可验证骨架。
 *
 * 定位（docs/中和架构总设计.md §6 第③块产品主流程）：
 *  - 复用信任层原语：agents 身份校验、audit 哈希链、TRANSITIONS 状态迁移模式——不自造信任机制；
 *  - 修掉 requests.js 里 ARBITRATED 无出口的死胡同：仲裁后必须路由到放款（RELEASED）或退款（REFUNDED）；
 *  - 钱的进出全部记账（ledger），托管中的金额可审计；真实支付通道是后置的合规合作，这里只做账。
 *
 * 角色：client（客户，出钱发任务）/ provider（承接方，干活交付）。
 * 状态流：
 *   OFFERED → ACCEPTED → FUNDED → DELIVERED → ACCEPTED_DELIVERY → RELEASED
 *   任一环节（FUNDED/DELIVERED/RELEASED 后）可 DISPUTED → ARBITRATED → RELEASED | REFUNDED
 */
export const ESCROW_TRANSITIONS = Object.freeze({
  OFFERED: ['ACCEPTED', 'CANCELLED', 'EXPIRED'],
  ACCEPTED: ['FUNDED', 'CANCELLED'],
  FUNDED: ['DELIVERED', 'DISPUTED'],
  DELIVERED: ['ACCEPTED_DELIVERY', 'DISPUTED'],
  ACCEPTED_DELIVERY: ['RELEASED'],
  RELEASED: ['DISPUTED'],
  DISPUTED: ['ARBITRATED'],
  ARBITRATED: ['RELEASED', 'REFUNDED'],
  CANCELLED: [],
  EXPIRED: [],
  REFUNDED: []
});

export const ARBITRATION_DECISIONS = Object.freeze([
  'EXECUTOR_FAVORED', // 裁承接方胜 → 放款
  'INITIATOR_FAVORED', // 裁客户胜 → 退款
  'SPLIT', // 部分放款/部分退款 → 由裁决金额路由
  'REJECTED' // 争议不成立 → 按原状态处理（放款）
]);

export class EscrowRegistry {
  constructor({ audit, agents } = {}) {
    if (!audit || !agents) {
      throw new TrustError('E_ESCROW_INVALID', 'audit 与 agents 必填（复用信任层原语，不自造）');
    }
    this.audit = audit;
    this.agents = agents;
    this.map = new Map();
    /** task_id -> [{ at, event, amount, held }] 托管台账 */
    this.ledger = new Map();
  }

  // ── 主流程 ──

  /** 客户发布任务要约（找活市场的"活"从这里来）。 */
  post({
    clientAgentId,
    providerAgentId,
    title,
    amount,
    currency = 'CNY',
    acceptance = null,
    deadline = null,
    params = {}
  }) {
    if (!title || !Number.isFinite(amount) || amount <= 0) {
      throw new TrustError('E_ESCROW_INVALID', 'title 与正数 amount 必填');
    }
    this.agents.require(clientAgentId);
    this.agents.require(providerAgentId);
    if (clientAgentId === providerAgentId) {
      throw new TrustError('E_ESCROW_INVALID', '客户与承接方不能是同一个分身');
    }
    const task = {
      task_id: newId('task'),
      title,
      client_agent: clientAgentId,
      provider_agent: providerAgentId,
      client_principal: this.agents.get(clientAgentId).owner_principal,
      provider_principal: this.agents.get(providerAgentId).owner_principal,
      amount,
      currency,
      acceptance,
      deadline,
      params,
      delivery: null,
      escrow: null,
      settlement: null,
      dispute: null,
      arbitration: null,
      status: 'OFFERED',
      created_at: nowIso(),
      updated_at: nowIso(),
      timeline: []
    };
    this.map.set(task.task_id, task);
    this.push(task, 'TASK_OFFERED', { title, amount, currency, client: clientAgentId, provider: providerAgentId });
    return task;
  }

  /** 承接方接单。 */
  accept(taskId, { by, note = '' } = {}) {
    const task = this.require(taskId);
    this.assertRole(task, by, 'provider');
    this.transition(task, 'ACCEPTED', '承接方接单 ' + (note ? '· ' + note : ''));
    return task;
  }

  /** 客户付款进入托管。真实资金通道后置，这里先记账。 */
  fund(taskId, { by, fundingRef = null } = {}) {
    const task = this.require(taskId);
    this.assertRole(task, by, 'client');
    this.transition(task, 'FUNDED', '资金进入托管');
    task.escrow = { funding_ref: fundingRef, funded_at: nowIso(), amount: task.amount, currency: task.currency };
    this.book(task, 'ESCROW_FUNDED', task.amount, task.amount);
    return task;
  }

  /** 承接方交付。交付物哈希落库，之后验收/争议都以这个哈希为准。 */
  deliver(taskId, { by, artifact, note = '' } = {}) {
    const task = this.require(taskId);
    this.assertRole(task, by, 'provider');
    if (artifact == null) {
      throw new TrustError('E_ESCROW_INVALID', '交付物 artifact 必填');
    }
    this.transition(task, 'DELIVERED', '承接方交付 ' + (note ? '· ' + note : ''));
    const artifact_hash = sha256(canonicalJson(artifact));
    task.delivery = { artifact_hash, note, delivered_at: nowIso(), by };
    this.push(task, 'TASK_DELIVERED', { artifact_hash });
    return task;
  }

  /** 客户验收——"做对了"由客户判定，这是放款的前提闸门。 */
  acceptDelivery(taskId, { by, note = '' } = {}) {
    const task = this.require(taskId);
    this.assertRole(task, by, 'client');
    if (!task.delivery) {
      throw new TrustError('E_ESCROW_STATE', '还没有交付物，无法验收');
    }
    this.transition(task, 'ACCEPTED_DELIVERY', '客户验收通过 ' + (note ? '· ' + note : ''));
    this.push(task, 'DELIVERY_ACCEPTED', { artifact_hash: task.delivery.artifact_hash, by, note });
    return task;
  }

  /** 放款给承接方。验收通过或仲裁裁决后执行；SPLIT 裁决可放部分金额。 */
  release(taskId, { by, amount = null, method = 'escrow', receiptRef = null } = {}) {
    const task = this.require(taskId);
    this.assertRole(task, by, 'client');
    const pay = amount ?? task.amount;
    if (!Number.isFinite(pay) || pay <= 0 || pay > task.amount) {
      throw new TrustError('E_ESCROW_INVALID', '放款金额必须为正且不超过托管额');
    }
    const from = task.status;
    if (from === 'ARBITRATED' && task.arbitration?.decision === 'SPLIT' && pay === task.amount) {
      throw new TrustError('E_ESCROW_INVALID', 'SPLIT 裁决必须给出部分放款金额');
    }
    if (from === 'ARBITRATED' && task.arbitration?.decision === 'INITIATOR_FAVORED') {
      throw new TrustError('E_ESCROW_INVALID', '裁决客户全胜时应退款而不是放款');
    }
    this.transition(task, 'RELEASED', '托管放款 ¥' + pay);
    task.settlement = {
      outcome: 'RELEASED',
      amount: pay,
      payee: task.provider_principal,
      method,
      receipt_ref: receiptRef,
      settled_at: nowIso()
    };
    this.book(task, 'ESCROW_RELEASED', pay, 0);
    return task;
  }

  /** 退款给客户。仲裁裁决客户全胜后执行。 */
  refund(taskId, { by, amount = null, method = 'escrow', receiptRef = null } = {}) {
    const task = this.require(taskId);
    const pay = amount ?? task.amount;
    if (!Number.isFinite(pay) || pay <= 0 || pay > task.amount) {
      throw new TrustError('E_ESCROW_INVALID', '退款金额必须为正且不超过托管额');
    }
    this.transition(task, 'REFUNDED', '托管退款 ¥' + pay);
    task.settlement = {
      outcome: 'REFUNDED',
      amount: pay,
      payee: task.client_principal,
      method,
      receipt_ref: receiptRef,
      settled_at: nowIso()
    };
    this.book(task, 'ESCROW_REFUNDED', pay, 0);
    return task;
  }

  // ── 争议与仲裁（有出口的闭环） ──

  dispute(taskId, { by, reason, evidence = [] } = {}) {
    const task = this.require(taskId);
    this.assertRole(task, by, 'either');
    if (!reason) {
      throw new TrustError('E_ESCROW_INVALID', '争议必须给出理由');
    }
    this.transition(task, 'DISPUTED', '争议开启: ' + reason);
    task.dispute = { opened_by: by, reason, evidence, opened_at: nowIso() };
    return task;
  }

  arbitrate(taskId, { arbiterId, decision, rationale = '', amount = null } = {}) {
    const task = this.require(taskId);
    if (!ARBITRATION_DECISIONS.includes(decision)) {
      throw new TrustError('E_ARBITRATION_INVALID', '裁决结论必须是 ' + ARBITRATION_DECISIONS.join(' / '));
    }
    if (decision === 'SPLIT' && (!Number.isFinite(amount) || amount <= 0 || amount >= task.amount)) {
      throw new TrustError('E_ARBITRATION_INVALID', 'SPLIT 裁决必须给出 0 < amount < 托管额');
    }
    this.transition(task, 'ARBITRATED', '仲裁裁决: ' + decision);
    task.arbitration = { arbiter_id: arbiterId, decision, rationale, amount, at: nowIso() };
    return task;
  }

  // ── 取消与过期 ──

  cancel(taskId, { by, reason = '' } = {}) {
    const task = this.require(taskId);
    this.assertRole(task, by, 'client');
    if (task.status === 'ACCEPTED') {
      throw new TrustError('E_ESCROW_STATE', '对方已接单，单方取消请走争议流程');
    }
    this.transition(task, 'CANCELLED', '客户取消 ' + reason);
    return task;
  }

  expire(taskId) {
    const task = this.require(taskId);
    this.transition(task, 'EXPIRED', '要约超时未接单');
    return task;
  }

  // ── 查询 ──

  get(taskId) {
    return this.map.get(taskId) ?? null;
  }

  require(taskId) {
    const task = this.get(taskId);
    if (!task) {
      throw new TrustError('E_ESCROW_NOT_FOUND', '任务不存在: ' + taskId);
    }
    return task;
  }

  ledgerOf(taskId) {
    return this.ledger.get(taskId) ?? [];
  }

  summary() {
    const tasks = Array.from(this.map.values());
    const held = tasks.filter((t) => ['FUNDED', 'DELIVERED', 'ACCEPTED_DELIVERY', 'DISPUTED'].includes(t.status))
      .reduce((n, t) => n + t.amount, 0);
    const released = tasks.filter((t) => t.settlement?.outcome === 'RELEASED').reduce((n, t) => n + t.settlement.amount, 0);
    const refunded = tasks.filter((t) => t.settlement?.outcome === 'REFUNDED').reduce((n, t) => n + t.settlement.amount, 0);
    return {
      tasks: tasks.length,
      by_status: tasks.reduce((acc, t) => ((acc[t.status] = (acc[t.status] ?? 0) + 1), acc), {}),
      escrow_held: held,
      released,
      refunded
    };
  }

  // ── 落盘 ──

  snapshot() {
    return {
      tasks: [...this.map.values()].map(deepClone),
      ledger: [...this.ledger.entries()].map(([taskId, entries]) => [taskId, deepClone(entries)])
    };
  }

  /** 恢复：不写审计（历史事件已在恢复的链里）。 */
  restore(data = {}) {
    if (!Array.isArray(data.tasks)) {
      throw new TrustError('E_ESCROW_INVALID', '恢复的 escrow 快照缺少 tasks 数组');
    }
    this.map = new Map(data.tasks.map((t) => [t.task_id, t]));
    this.ledger = new Map((data.ledger ?? []).map(([taskId, entries]) => [taskId, entries]));
    return this;
  }

  // ── 内部 ──

  _isClient(task, by) {
    return by === task.client_agent || by === task.client_principal;
  }

  _isProvider(task, by) {
    return by === task.provider_agent || by === task.provider_principal;
  }

  assertRole(task, by, side) {
    if (!by) {
      throw new TrustError('E_ESCROW_ROLE', '操作者必填');
    }
    if (side === 'client' && !this._isClient(task, by)) {
      throw new TrustError('E_ESCROW_ROLE', '只有客户侧（' + task.client_agent + '）可执行此操作');
    }
    if (side === 'provider' && !this._isProvider(task, by)) {
      throw new TrustError('E_ESCROW_ROLE', '只有承接方（' + task.provider_agent + '）可执行此操作');
    }
    if (side === 'either' && !this._isClient(task, by) && !this._isProvider(task, by)) {
      throw new TrustError('E_ESCROW_ROLE', '只有任务双方可执行此操作');
    }
  }

  transition(task, next, reason = '') {
    const allowed = ESCROW_TRANSITIONS[task.status] ?? [];
    if (!allowed.includes(next)) {
      throw new TrustError('E_ESCROW_STATE', '非法状态迁移: ' + task.status + ' -> ' + next);
    }
    const from = task.status;
    task.status = next;
    task.updated_at = nowIso();
    this.push(task, 'TASK_STATUS_CHANGED', { from, to: next, reason });
    return task;
  }

  book(task, event, amount, held) {
    const entries = this.ledger.get(task.task_id) ?? [];
    entries.push({ at: nowIso(), event, amount, held });
    this.ledger.set(task.task_id, entries);
    this.audit.append(event, { task_id: task.task_id, amount, held });
  }

  push(task, event, detail) {
    const entry = { at: nowIso(), event, detail };
    task.timeline.push(entry);
    this.audit?.append(event, { task_id: task.task_id, ...detail });
    return entry;
  }
}
