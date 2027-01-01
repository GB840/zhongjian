import { TrustError } from './errors.js';
import { nowIso, newId } from './util.js';
import { verifyCredential } from './credentials.js';

export const TRANSITIONS = Object.freeze({
  DRAFT: ['PENDING_APPROVAL', 'AUTHORIZED', 'DENIED'],
  PENDING_APPROVAL: ['AUTHORIZED', 'REJECTED', 'CANCELLED', 'EXPIRED'],
  AUTHORIZED: ['EXECUTING', 'CANCELLED', 'EXPIRED'],
  EXECUTING: ['EXECUTED', 'FAILED'],
  EXECUTED: ['SETTLED', 'DISPUTED'],
  SETTLED: ['DISPUTED'],
  DISPUTED: ['ARBITRATED'],
  DENIED: [],
  REJECTED: [],
  CANCELLED: [],
  EXPIRED: [],
  FAILED: [],
  ARBITRATED: ['SETTLED', 'REFUNDED'],
  REFUNDED: []
});

export const DISCLOSURE_REQUIRED_ACTIONS = new Set([
  'send_message',
  'draft_message',
  'publish_post',
  'send_email',
  'comment_reply'
]);

/**
 * 合规披露载荷：AI 生成的对外内容必须带上。
 * 对应《人工智能生成合成内容标识办法》(2025-09-01) 的显式标识要求。
 */
export function buildDisclosure(agent) {
  return {
    is_ai: true,
    agent_id: agent.agent_id,
    agent_name: agent.name,
    principal_ref: agent.owner_principal,
    label: '本内容由 AI 分身生成',
    standard: 'AI生成合成内容标识办法'
  };
}

export class RequestRegistry {
  constructor({ audit, delegations, agents, anchors } = {}) {
    this.audit = audit;
    this.delegations = delegations;
    this.agents = agents;
    this.anchors = anchors;
    this.map = new Map();
  }

  create({
    initiatorAgentId,
    executorAgentId,
    principalId,
    action,
    resource,
    params = {},
    amount = 0,
    currency = 'CNY',
    delegationId,
    credentialCompact = null,
    counterpartyAgentId = null,
    additionalApprovals = [],
    decisionOverride = null,
    at = nowIso()
  }) {
    if (!action || !resource) {
      throw new TrustError('E_REQUEST_INVALID', 'action 与 resource 必填');
    }
    this.agents.require(initiatorAgentId);
    this.agents.require(executorAgentId);

    if (credentialCompact) {
      const verified = verifyCredential(credentialCompact, {
        agentRegistry: this.agents,
        anchorRegistry: this.anchors
      });
      if (!verified.ok) {
        throw new TrustError('E_CREDENTIAL_INVALID', '凭证校验失败: ' + verified.reason);
      }
      if (verified.payload.subject.agent_id !== initiatorAgentId) {
        throw new TrustError('E_CREDENTIAL_MISMATCH', '凭证主体与发起 agent 不一致');
      }
    }

    const delegation = this.delegations.get(delegationId);
    const chainCheck = delegation ? this.delegations.verifyChain(delegation.delegation_id) : { ok: false, reason: '缺少授权' };
    let decision;
    if (!chainCheck.ok) {
      decision = { decision: 'DENY', reason: '授权链校验失败: ' + chainCheck.reason, risk: null, requiresApproval: false };
    } else {
      decision = this.delegations.evaluate(delegationId, {
        action,
        resource,
        amount,
        counterpartyAgentId: counterpartyAgentId ?? executorAgentId,
        at
      });
    }

    if (decisionOverride) {
      // 外部硬边界（如公证规则天花板）：在状态机启动前直接判 DENY，
      // 不可审批、不可绕过；理由进入审计链。
      decision = {
        decision: 'DENY',
        reason: decisionOverride,
        risk: decision.risk,
        requiresApproval: false
      };
    }

    if (decision.decision !== 'DENY' && Array.isArray(additionalApprovals) && additionalApprovals.length > 0) {
      const extra = '附加审批条件: ' + additionalApprovals.join('、');
      decision = {
        decision: 'REQUIRE_APPROVAL',
        reason: decision.decision === 'REQUIRE_APPROVAL' ? extra + '；同时命中：' + decision.reason : extra,
        risk: decision.risk,
        requiresApproval: true
      };
    }
    const request = {
      request_id: newId('req'),
      initiator_agent: initiatorAgentId,
      executor_agent: executorAgentId,
      principal_id: principalId ?? null,
      action,
      resource,
      params,
      amount,
      currency,
      delegation_id: delegationId ?? null,
      counterparty_agent: counterpartyAgentId ?? executorAgentId,
      status: 'DRAFT',
      decision: decision.decision,
      decision_reason: decision.reason,
      additional_approvals: Array.isArray(additionalApprovals) ? [...additionalApprovals] : [],
      risk: decision.risk,
      requires_approval: Boolean(decision.requiresApproval),
      approvals: [],
      result: null,
      settlement: null,
      dispute: null,
      arbitration: null,
      created_at: at,
      updated_at: at,
      timeline: []
    };
    this.map.set(request.request_id, request);
    this.push(request, 'REQUEST_CREATED', { action, resource, amount, decision: decision.decision, reason: decision.reason });

    if (decision.decision === 'DENY') {
      this.transition(request, 'DENIED', '授权判定拒绝');
    } else if (decision.decision === 'REQUIRE_APPROVAL') {
      this.transition(request, 'PENDING_APPROVAL', '等待人工审批');
    } else {
      this.transition(request, 'AUTHORIZED', '自动放行');
    }
    return request;
  }

  get(requestId) {
    return this.map.get(requestId) ?? null;
  }

  require(requestId) {
    const request = this.get(requestId);
    if (!request) {
      throw new TrustError('E_REQUEST_NOT_FOUND', '请求不存在: ' + requestId);
    }
    return request;
  }

  approve(requestId, { approverId, principalId, decision, note = '' }) {
    const request = this.require(requestId);
    if (request.status !== 'PENDING_APPROVAL') {
      throw new TrustError('E_REQUEST_STATE', '只有待审批的请求可以审批，当前状态: ' + request.status);
    }
    if (!approverId) {
      throw new TrustError('E_APPROVAL_INVALID', 'approverId 必填');
    }
    const approval = {
      approver_id: approverId,
      principal_id: principalId ?? null,
      decision,
      note,
      at: nowIso()
    };
    request.approvals.push(approval);
    this.push(request, 'APPROVAL_RECORDED', approval);
    if (decision === 'REJECTED') {
      this.transition(request, 'REJECTED', '人工审批拒绝');
    } else {
      this.transition(request, 'AUTHORIZED', '人工审批通过');
    }
    return request;
  }

  async execute(requestId, { handler, result } = {}) {
    const request = this.require(requestId);
    if (request.status !== 'AUTHORIZED') {
      throw new TrustError('E_REQUEST_STATE', '只有已授权的请求可以执行，当前状态: ' + request.status);
    }
    this.assertDisclosure(request);
    this.transition(request, 'EXECUTING', '开始执行');
    let payload;
    try {
      payload = typeof handler === 'function' ? await handler(request) : result ?? { ok: true };
    } catch (error) {
      this.transition(request, 'FAILED', '执行异常: ' + error.message);
      throw new TrustError('E_EXECUTION_FAILED', '执行失败: ' + error.message, { cause: error.message });
    }
    request.result = { ok: true, output: payload, at: nowIso() };
    this.transition(request, 'EXECUTED', '执行完成');
    if (request.delegation_id) {
      this.delegations.consume(request.delegation_id, { amount: request.amount });
    }
    return request;
  }

  assertDisclosure(request) {
    const params = request.params ?? {};
    if (params.is_human === true || params.identity_claim === 'human') {
      throw new TrustError('E_NO_IMPERSONATION', '参数中包含冒充真人的声明');
    }
    if (!DISCLOSURE_REQUIRED_ACTIONS.has(request.action)) {
      return;
    }
    const disclosure = params.disclosure;
    if (!disclosure || disclosure.is_ai !== true) {
      throw new TrustError('E_DISCLOSURE_REQUIRED', '对外内容必须携带 AI 身份披露');
    }
    if (disclosure.agent_id !== request.executor_agent) {
      throw new TrustError('E_DISCLOSURE_MISMATCH', '披露信息中的 agent 与执行方不一致');
    }
  }

  settle(requestId, { amount = 0, method = 'transfer', receiptRef = null, currency = 'CNY' } = {}) {
    const request = this.require(requestId);
    if (request.status !== 'EXECUTED' && request.status !== 'ARBITRATED') {
      throw new TrustError('E_REQUEST_STATE', '只有已执行或已仲裁的请求可以结算，当前状态: ' + request.status);
    }
    request.settlement = {
      amount,
      currency,
      method,
      receipt_ref: receiptRef,
      settled_at: nowIso()
    };
    this.transition(request, 'SETTLED', '履约完成');
    return request;
  }

  /** 仲裁后退款（裁决发起方全胜或争议不成立时）。修复原 ARBITRATED 无出口的死胡同。 */
  refund(requestId, { amount = 0, method = 'transfer', receiptRef = null, currency = 'CNY' } = {}) {
    const request = this.require(requestId);
    if (request.status !== 'ARBITRATED') {
      throw new TrustError('E_REQUEST_STATE', '只有已仲裁的请求可以退款，当前状态: ' + request.status);
    }
    request.settlement = {
      amount,
      currency,
      method,
      receipt_ref: receiptRef,
      kind: 'REFUND',
      settled_at: nowIso()
    };
    this.transition(request, 'REFUNDED', '仲裁后退款');
    return request;
  }

  dispute(requestId, { by, reason, evidence = [] }) {
    const request = this.require(requestId);
    if (request.status !== 'EXECUTED' && request.status !== 'SETTLED') {
      throw new TrustError('E_REQUEST_STATE', '只有已执行或已结算的请求可以发起争议，当前状态: ' + request.status);
    }
    request.dispute = { opened_by: by ?? null, reason, evidence, opened_at: nowIso() };
    this.transition(request, 'DISPUTED', '争议已开启');
    return request;
  }

  arbitrate(requestId, { arbiterId, decision, rationale = '' }) {
    const request = this.require(requestId);
    if (request.status !== 'DISPUTED') {
      throw new TrustError('E_REQUEST_STATE', '只有争议中的请求可以仲裁，当前状态: ' + request.status);
    }
    const allowed = ['INITIATOR_FAVORED', 'EXECUTOR_FAVORED', 'SPLIT', 'REJECTED'];
    if (!allowed.includes(decision)) {
      throw new TrustError('E_ARBITRATION_INVALID', '裁决结论必须是 ' + allowed.join(' / '));
    }
    request.arbitration = { arbiter_id: arbiterId, decision, rationale, at: nowIso() };
    this.transition(request, 'ARBITRATED', '争议已裁决');
    return request;
  }

  cancel(requestId, { by, reason = '' }) {
    const request = this.require(requestId);
    if (!['DRAFT', 'PENDING_APPROVAL', 'AUTHORIZED'].includes(request.status)) {
      throw new TrustError('E_REQUEST_STATE', '当前状态不可取消: ' + request.status);
    }
    this.transition(request, 'CANCELLED', '已取消 by ' + (by ?? 'unknown'));
    return request;
  }

  transition(request, next, reason = '') {
    const allowed = TRANSITIONS[request.status] ?? [];
    if (!allowed.includes(next)) {
      throw new TrustError('E_REQUEST_STATE', '非法状态迁移: ' + request.status + ' -> ' + next);
    }
    const from = request.status;
    request.status = next;
    request.updated_at = nowIso();
    this.push(request, 'STATUS_CHANGED', { from, to: next, reason });
    return request;
  }

  push(request, event, detail) {
    const entry = { at: nowIso(), event, detail };
    request.timeline.push(entry);
    this.audit?.append('REQUEST_EVENT', {
      request_id: request.request_id,
      event,
      detail,
      action: request.action,
      status: request.status
    });
    return entry;
  }
}
