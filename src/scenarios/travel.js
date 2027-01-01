import { nowIso, newId } from '../util.js';
import { TerminalAgent } from '../agentkit.js';
import { TrustGate } from '../gate.js';

/**
 * 垂直场景：差旅改期。
 *
 * 选它的原因：履约方真实（航司/代理）、金额真实（改签费与舱位差价）、
 * 有真实的截止时间（起飞前 2 小时不可改），且完全不依赖任何平台的自动化接口。
 *
 * 这个场景要回答的核心问题只有一个：
 * 分身分得清「这件事做不了」（业务规则拒绝）和「不让你做」（授权拒绝）吗？
 */

export const FARE_RULES = Object.freeze({
  domestic: { label: '国内', feeRate: 0.10, minFee: 50, freeChangeHours: 48, cutoffHours: 2 },
  international: { label: '国际/亚太', feeRate: 0.20, minFee: 200, freeChangeHours: 72, cutoffHours: 3 }
});

export const CABIN_MULTIPLIER = Object.freeze({ Y: 1, F: 1.3, J: 2.2 });

export const CABIN_LABEL = Object.freeze({ Y: '经济舱', F: '公务舱', J: '头等舱' });

export const DEFAULT_TRAVELERS = Object.freeze([
  { id: 'li', name: '李明', principal: 'P_李明', anchorType: 'mobile_realname', route: 'SHA→PEK', routeType: 'domestic', date: '2027-01-15', departTime: '08:00', cabin: 'Y', fare: 1280, ticketNo: '784-2211334455' },
  { id: 'wang', name: '王芳', principal: 'P_王芳', anchorType: 'mobile_realname', route: 'PEK→SHA', routeType: 'domestic', date: '2027-01-15', departTime: '13:30', cabin: 'Y', fare: 1460, ticketNo: '784-2211334466' },
  { id: 'zhang', name: '张伟', principal: 'P_张伟', anchorType: 'wechat_openid', route: 'PVG→NRT', routeType: 'international', date: '2027-01-18', departTime: '09:20', cabin: 'Y', fare: 2680, ticketNo: '784-2211334477' },
  { id: 'chen', name: '陈静', principal: 'P_陈静', anchorType: 'alipay_realname', route: 'CTU→PEK', routeType: 'domestic', date: '2027-01-15', departTime: '17:40', cabin: 'Y', fare: 1120, ticketNo: '784-2211334488' },
  { id: 'liu', name: '刘洋', principal: 'P_刘洋', anchorType: 'mobile_realname', route: 'SZX→CAN', routeType: 'domestic', date: '2027-01-16', departTime: '11:05', cabin: 'Y', fare: 990, ticketNo: '784-2211334499' },
  { id: 'zhao', name: '赵六', principal: 'P_赵六', anchorType: 'mobile_realname', route: 'XIY→PEK', routeType: 'domestic', date: '2027-01-15', departTime: '06:50', cabin: 'Y', fare: 880, ticketNo: '784-2211334500',
    limits: { max_amount_per_action: 60, max_total_amount: 100, max_actions: 2 } }
]);

function addDays(dateStr, days) {
  const d = new Date(dateStr + 'T00:00:00+08:00');
  d.setTime(d.getTime() + days * 86400000);
  return d.toISOString().slice(0, 10);
}

export function buildFlights(dateStr, baseFare) {
  const make = (flightId, date, time, fare, cabins) => ({
    flight_id: flightId,
    depart_at: date + 'T' + time + ':00+08:00',
    base_fare: fare,
    cabins
  });
  return [
    make('SAME_DAY_LATE', dateStr, '14:00', baseFare, ['Y', 'F']),
    make('NEXT_DAY_AM', addDays(dateStr, 1), '08:00', baseFare, ['Y', 'F', 'J']),
    make('NEXT_DAY_PM', addDays(dateStr, 1), '18:30', baseFare, ['Y', 'F']),
    make('DAY3_AM', addDays(dateStr, 2), '09:00', baseFare + 70, ['Y', 'F', 'J'])
  ].map((flight, index) => ({ ...flight, flight_no: 'MU' + (5103 + index) }));
}

export class SupplierSimulator {
  constructor({ trust, agent, anchor }) {
    this.trust = trust;
    this.agent = agent;
    this.anchor = anchor;
  }

  quote({ booking, flight, cabin, at }) {
    const rule = FARE_RULES[booking.route_type];
    const hours = (new Date(booking.depart_at).getTime() - new Date(at).getTime()) / 3600000;
    const changeFee = hours >= rule.freeChangeHours ? 0 : Math.max(Math.round(booking.fare * rule.feeRate), rule.minFee);
    const oldFare = Math.round(booking.fare * (CABIN_MULTIPLIER[booking.cabin] ?? 1));
    const newFare = Math.round(flight.base_fare * (CABIN_MULTIPLIER[cabin] ?? 1));
    const fareDiff = Math.max(0, newFare - oldFare);
    const total = changeFee + fareDiff;
    const requiresHumanConfirmation = changeFee > 0;
    return {
      quote_id: newId('q'),
      change_fee: changeFee,
      fare_diff: fareDiff,
      total,
      currency: 'CNY',
      free_change: changeFee === 0,
      requires_human_confirmation: requiresHumanConfirmation,
      reason: requiresHumanConfirmation
        ? '航司收取改签费，要求旅客本人确认接受'
        : '免费改期，额度内自动出票'
    };
  }

  issueTicket({ booking, flight, cabin }) {
    const seat = String.fromCharCode(65 + (Math.abs(hashCode(booking.booking_id)) % 6)) + (10 + (Math.abs(hashCode(flight.flight_id)) % 20));
    return {
      ticket_no: '784-' + String(Math.abs(hashCode(booking.booking_id + flight.flight_id))).padStart(10, '0'),
      seat,
      cabin,
      cabin_label: CABIN_LABEL[cabin] ?? cabin,
      flight_no: flight.flight_no,
      depart_at: flight.depart_at,
      issued_at: nowIso()
    };
  }
}

function hashCode(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i += 1) {
    hash = (hash << 5) - hash + str.charCodeAt(i);
    hash |= 0;
  }
  return hash;
}

/** 公证规则天花板：差旅改期场景的统一上限（所有旅客分身一致）。
 *  本地授权可以被主人调高，但这份由公证处签名下发的天花板本地改不了——
 *  超过它的请求直接 DENY 且【不可审批】（网页上选公务舱+收费窗口即可亲眼验证）。 */
export const NOTARY_RULE_LIMITS = Object.freeze({ max_amount_per_action: 1200, max_total_amount: 2400 });

export class TravelScenario {
  constructor({ trust, notary = null, now = () => new Date(), travelers = DEFAULT_TRAVELERS } = {}) {
    this.trust = trust;
    this.notary = notary;
    this.now = now;
    /** travelerId -> TrustGate（统一判定点，notary 存在时启用） */
    this.gates = new Map();
    /** request_id -> gate.evaluate() 判定（含六关 checks 与判定签名，供网页展示） */
    this.gateDecisions = new Map();
    /** request_id -> { receipt_hash, signatures, anchors }（信封执行后的可验证证据） */
    this.chainProofs = new Map();

    this.supplierAnchor = trust.anchors.register({
      anchorId: 'anc_supplier',
      type: 'enterprise_credit',
      subjectRef: 'P_航司代理',
      provider: 'demo-kyc',
      verified: true
    });
    this.supplierAgent = trust.agents.create({
      name: '航司代理分身',
      ownerPrincipalId: 'P_航司代理',
      anchorId: this.supplierAnchor.anchor_id,
      capabilities: ['quote_change', 'issue_ticket']
    });
    this.supplier = new SupplierSimulator({ trust, agent: this.supplierAgent, anchor: this.supplierAnchor });

    // 新栈（notary 存在时）：执行方也在公证处登记 + 建执行方终端（私钥即此进程内密钥对）。
    if (this.notary) {
      const card = trust.agents.card(this.supplierAgent.agent_id);
      this.notary.registerAgent({
        agentId: card.agent_id,
        ownerPrincipal: card.owner_principal,
        publicKey: card.public_key
      });
      this.supplierCard = card;
      this.supplierTerminal = new TerminalAgent({ trust, agentId: this.supplierAgent.agent_id, notary });
    }

    this.travelers = new Map();
    for (const config of travelers) {
      this.travelers.set(config.id, this.seedTraveler(config));
    }
  }

  seedTraveler(config) {
    const anchor = this.trust.anchors.register({
      anchorId: 'anc_' + config.id,
      type: config.anchorType,
      subjectRef: config.principal,
      provider: 'demo-kyc',
      verified: true
    });
    const agent = this.trust.agents.create({
      name: config.name + '的出行助理',
      ownerPrincipalId: config.principal,
      anchorId: anchor.anchor_id,
      capabilities: ['read_flight', 'quote_change', 'issue_ticket']
    });
    const credential = this.trust.credentials.issue(agent.agent_id);
    const limits = {
      max_amount_per_action: 800,
      max_total_amount: 1600,
      max_actions: 6,
      ...(config.limits ?? {})
    };
    const delegation = this.trust.delegations.create({
      grantorPrincipal: config.principal,
      granteeAgentId: agent.agent_id,
      scopes: [{ resource: 'booking:*', actions: ['read_flight', 'quote_change', 'issue_ticket'] }],
      limits,
      approvalPolicy: { auto_approve_under: 200, require_human_over: 300 },
      counterpartyAllowlist: [this.supplierAgent.agent_id],
      note: '差旅改期授权'
    });
    const booking = {
      booking_id: 'BK-' + config.id,
      traveler: config.id,
      principal: config.principal,
      passenger: config.name,
      route: config.route,
      route_type: config.routeType,
      flight_no: 'MU5103',
      depart_at: config.date + 'T' + config.departTime + ':00+08:00',
      cabin: config.cabin,
      fare: config.fare,
      ticket_no: config.ticketNo,
      status: 'TICKETED'
    };
    const flights = buildFlights(config.date, config.fare);
    booking.flight_no = flights[0].flight_no;

    // 新栈：分身登记到公证处 + 接受公证规则天花板 + 建统一判定点。
    let terminal = null;
    if (this.notary) {
      const card = this.trust.agents.card(agent.agent_id);
      this.notary.registerAgent({
        agentId: card.agent_id,
        ownerPrincipal: card.owner_principal,
        publicKey: card.public_key
      });
      terminal = new TerminalAgent({ trust: this.trust, agentId: agent.agent_id, notary: this.notary });
      terminal.acceptSignedRule(this.notary.issueRule({
        agent_id: agent.agent_id,
        name: '差旅改期 · 公证规则天花板',
        limits: { ...NOTARY_RULE_LIMITS }
      }));
      this.gates.set(agent.agent_id, new TrustGate({ trust: this.trust, agentId: agent.agent_id, notary: this.notary }));
    }

    return { id: config.id, name: config.name, principal: config.principal, agent, credential, delegation, booking, flights, terminal };
  }

  traveler(travelerId) {
    const t = this.travelers.get(travelerId);
    if (!t) throw new Error('未知旅客: ' + travelerId);
    return t;
  }

  flightsOf(travelerId) {
    return this.traveler(travelerId).flights;
  }

  /** 业务可行性预检：航司规则不允许的事，根本不该去打扰用户审批。 */
  quote({ travelerId, flightId, cabin = 'Y', at }) {
    const traveler = this.traveler(travelerId);
    const flight = traveler.flights.find((f) => f.flight_id === flightId);
    if (!flight) return { feasible: false, kind: 'BUSINESS', reason: '航班不存在' };
    if (!flight.cabins.includes(cabin)) {
      return { feasible: false, kind: 'BUSINESS', reason: '该航班没有' + (CABIN_LABEL[cabin] ?? cabin) };
    }
    const rule = FARE_RULES[traveler.booking.route_type];
    const hours = (new Date(traveler.booking.depart_at).getTime() - new Date(at).getTime()) / 3600000;
    if (hours < 0) {
      return { feasible: false, kind: 'BUSINESS', reason: '原航班已经起飞，无法改签' };
    }
    if (hours < rule.cutoffHours) {
      return {
        feasible: false,
        kind: 'BUSINESS',
        reason: '距原航班起飞不足 ' + rule.cutoffHours + ' 小时，航司不支持改签（这是航司规则，与授权无关）'
      };
    }
    const local = this.supplier.quote({ booking: traveler.booking, flight, cabin, at });
    return { feasible: true, kind: 'OK', flight, cabin, ...local, hours_to_depart: Math.round(hours), rule };
  }

  async reschedule({ travelerId, flightId, cabin = 'Y', at = this.now().toISOString() }) {
    const traveler = this.traveler(travelerId);
    if (!traveler.delegation) {
      this.trust.audit.append('TRAVEL_NOT_AUTHORIZED', { traveler_id: travelerId });
      return {
        outcome: 'NOT_AUTHORIZED',
        kind: 'AUTHORITY',
        reason: '你还没给分身授权，它现在什么都不能做',
        request: null,
        quote: null
      };
    }
    const local = this.quote({ travelerId, flightId, cabin, at });
    if (!local.feasible) {
      this.trust.audit.append('TRAVEL_INFEASIBLE', {
        traveler_id: travelerId,
        booking_id: traveler.booking.booking_id,
        flight_id: flightId,
        reason: local.reason
      });
      return { outcome: 'INFEASIBLE', kind: 'BUSINESS', reason: local.reason, request: null, quote: null };
    }
    const additionalApprovals = local.requires_human_confirmation
      ? ['航司收取改签费，要求本人确认接受']
      : [];

    // 新栈：动作放行前先过统一判定点（六关 + 判定签名 + 公证天花板）。
    // Gate 的 DENY（尤其公证天花板）转成 decisionOverride 硬拒绝——审批救不了；
    // ALLOW / REQUIRE_APPROVAL 仍由 requests.create 的权威判定落状态机，两边语义一致。
    let gateDecision = null;
    let decisionOverride = null;
    if (this.notary) {
      gateDecision = await this.gates.get(traveler.agent.agent_id).evaluate({
        action: 'issue_ticket',
        resource: 'booking:' + traveler.booking.booking_id,
        amount: local.total,
        params: { disclosure: this.trust.disclosure.build(this.supplierAgent.agent_id) },
        delegationId: traveler.delegation.delegation_id,
        credentialCompact: traveler.credential.compact,
        counterpartyAgentId: this.supplierAgent.agent_id,
        additionalApprovals
      });
      if (gateDecision.decision === 'DENY') {
        decisionOverride = gateDecision.reason + '（Gate 判定 ' + gateDecision.code + '，不可审批）';
      }
    }

    const request = this.trust.requests.create({
      initiatorAgentId: traveler.agent.agent_id,
      executorAgentId: this.supplierAgent.agent_id,
      principalId: traveler.principal,
      action: 'issue_ticket',
      resource: 'booking:' + traveler.booking.booking_id,
      amount: local.total,
      params: {
        disclosure: this.trust.disclosure.build(this.supplierAgent.agent_id),
        booking_id: traveler.booking.booking_id,
        new_flight: flightId,
        cabin,
        change_fee: local.change_fee,
        fare_diff: local.fare_diff,
        quote_id: local.quote_id
      },
      delegationId: traveler.delegation.delegation_id,
      credentialCompact: traveler.credential.compact,
      counterpartyAgentId: this.supplierAgent.agent_id,
      additionalApprovals,
      decisionOverride,
      at
    });
    if (gateDecision) this.gateDecisions.set(request.request_id, gateDecision);
    if (request.status === 'DENIED') {
      return { outcome: 'DENIED', kind: 'AUTHORITY', reason: request.decision_reason, request, quote: local };
    }
    if (request.status === 'PENDING_APPROVAL') {
      return { outcome: 'PENDING_APPROVAL', kind: 'APPROVAL', reason: request.decision_reason, request, quote: local };
    }
    const done = await this.executeApproved(request.request_id, { travelerId });
    return {
      outcome: 'DONE',
      kind: 'AUTO',
      reason: request.decision_reason,
      request: done.request,
      ticket: done.ticket,
      quote: local
    };
  }

  async executeApproved(requestId, { travelerId }) {
    const traveler = this.traveler(travelerId);
    const request = this.trust.requests.require(requestId);
    await this.trust.requests.execute(requestId, {
      handler: this.notary
        ? this._envelopeHandler(traveler)
        : async () => {
            const flight = traveler.flights.find((f) => f.flight_id === request.params.new_flight);
            const ticket = this.supplier.issueTicket({ booking: traveler.booking, flight, cabin: request.params.cabin });
            traveler.booking.status = 'REISSUED';
            traveler.booking.ticket_no = ticket.ticket_no;
            traveler.booking.cabin = request.params.cabin;
            traveler.booking.depart_at = flight.depart_at;
            traveler.booking.flight_no = flight.flight_no;
            return ticket;
          }
    });
    this.trust.requests.settle(requestId, {
      amount: request.amount,
      method: 'supplier_settlement',
      receiptRef: request.result.output.ticket_no
    });
    const final = this.trust.requests.require(requestId);
    return { request: final, ticket: final.result.output, quote: { total: request.amount } };
  }

  /** 新栈执行路径：信封协议 —— 发起方签名 → 执行方验签+执行+签收据 → 发起方回签 → 双方锚定。 */
  _envelopeHandler(traveler) {
    return async (request) => {
      const tAgent = traveler.terminal;
      const envelope = tAgent.buildEnvelope(request);
      const { receipt, receiptHash } = await this.supplierTerminal.executeFor(envelope, async (payload) => {
        const flight = traveler.flights.find((f) => f.flight_id === payload.params.new_flight);
        const ticket = this.supplier.issueTicket({ booking: traveler.booking, flight, cabin: payload.params.cabin });
        traveler.booking.status = 'REISSUED';
        traveler.booking.ticket_no = ticket.ticket_no;
        traveler.booking.cabin = payload.params.cabin;
        traveler.booking.depart_at = flight.depart_at;
        traveler.booking.flight_no = flight.flight_no;
        return ticket;
      });
      await tAgent.verifyAndCountersign({ receipt, receiptHash, executorCard: this.supplierCard });
      await tAgent.anchorToNotary();
      const stored = this.notary.receiptOf(request.request_id);
      this.chainProofs.set(request.request_id, {
        receipt_hash: receiptHash,
        signatures: stored?.signatures ?? [],
        anchors: (this.notary.anchorHeads.get(tAgent.agentId) ?? []).slice(-1)
      });
      return receipt.output;
    };
  }

  approve(requestId, { approverId, decision, note = '' }) {
    return this.trust.requests.approve(requestId, { approverId, principalId: this.travelerPrincipalOf(requestId), decision, note });
  }

  travelerPrincipalOf(requestId) {
    const request = this.trust.requests.require(requestId);
    return request.principal_id;
  }

  dispute(requestId, { by, reason, evidence = [] }) {
    return this.trust.requests.dispute(requestId, { by, reason, evidence });
  }

  arbitrate(requestId, { arbiterId, decision, rationale }) {
    return this.trust.requests.arbitrate(requestId, { arbiterId, decision, rationale });
  }

  reset(travelerId) {
    const traveler = this.traveler(travelerId);
    if (traveler.delegation && traveler.delegation.status === 'ACTIVE') {
      this.trust.delegations.revoke(traveler.delegation.delegation_id, {
        by: traveler.principal,
        reason: '重置演练状态'
      });
    }
    traveler.delegation = null;
    return traveler;
  }

  reauthorize(travelerId, { limits = {}, approvalPolicy = {}, note = '差旅改期授权' }) {
    const traveler = this.traveler(travelerId);
    if (traveler.delegation && traveler.delegation.status === 'ACTIVE') {
      this.trust.delegations.revoke(traveler.delegation.delegation_id, {
        by: traveler.principal,
        reason: '重新授权，旧授权作废'
      });
    }
    traveler.delegation = this.trust.delegations.create({
      grantorPrincipal: traveler.principal,
      granteeAgentId: traveler.agent.agent_id,
      scopes: [{ resource: 'booking:*', actions: ['read_flight', 'quote_change', 'issue_ticket'] }],
      limits: { max_amount_per_action: 800, max_total_amount: 1600, max_actions: 6, ...limits },
      approvalPolicy: { auto_approve_under: 200, require_human_over: 300, ...approvalPolicy },
      counterpartyAllowlist: [this.supplierAgent.agent_id],
      note
    });
    return traveler.delegation;
  }

  revoke(travelerId, { by, reason }) {
    const traveler = this.traveler(travelerId);
    return this.trust.delegations.revoke(traveler.delegation.delegation_id, { by, reason });
  }

  requestsOf(travelerId) {
    const traveler = this.traveler(travelerId);
    return this.trust.requests.map
      ? Array.from(this.trust.requests.map.values()).filter((r) => r.principal_id === traveler.principal)
      : [];
  }
}
