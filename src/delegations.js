import { TrustError } from './errors.js';
import { nowIso, newId, deepClone } from './util.js';
import { decide, matchResource } from './policy.js';

export const VALUE_BEARING_ACTIONS = new Set([
  'purchase',
  'transfer',
  'payout',
  'sign_contract',
  'grant_persistent_access'
]);

export const FORBIDDEN_ACTIONS = new Set([
  'send_message_as_human',
  'impersonate_human',
  'bypass_disclosure',
  'hide_ai_identity'
]);

/**
 * 授权委托：人 → 分身（或分身 → 分身）。
 * 三条不可让步的规则：
 *  1. 额度超限 = 硬拒绝，不能靠"人批准"绕过；
 *  2. 子授权的权限只能收窄，不能放大；
 *  3. 冒充真人的动作永远不能被授权。
 */
export class DelegationRegistry {
  constructor({ audit } = {}) {
    this.map = new Map();
    this.audit = audit;
  }

  create({
    delegationId,
    grantorPrincipal,
    granteeAgentId,
    scopes,
    limits = {},
    approvalPolicy = {},
    counterpartyAllowlist = null,
    parentDelegationId = null,
    revocable = true,
    note = ''
  }) {
    if (!grantorPrincipal) throw new TrustError('E_DELEGATION_INVALID', 'grantorPrincipal 必填');
    if (!granteeAgentId) throw new TrustError('E_DELEGATION_INVALID', 'granteeAgentId 必填');
    if (!Array.isArray(scopes) || scopes.length === 0) {
      throw new TrustError('E_DELEGATION_INVALID', 'scopes 至少要有一个');
    }
    const normalizedScopes = scopes.map((scope) => {
      if (!scope || !scope.resource || !Array.isArray(scope.actions) || scope.actions.length === 0) {
        throw new TrustError('E_SCOPE_INVALID', '每个 scope 需要 resource 与非空 actions');
      }
      for (const action of scope.actions) {
        if (FORBIDDEN_ACTIONS.has(action)) {
          throw new TrustError('E_NO_IMPERSONATION', '禁止授权的动作: ' + action);
        }
      }
      return { resource: scope.resource, actions: [...new Set(scope.actions)] };
    });
    const mergedLimits = {
      max_amount_per_action: null,
      max_total_amount: null,
      max_actions: null,
      currency: 'CNY',
      valid_from: nowIso(),
      valid_until: null,
      ...limits
    };
    const touchesMoney = normalizedScopes.some((s) => s.actions.some((a) => VALUE_BEARING_ACTIONS.has(a)));
    if (touchesMoney && typeof mergedLimits.max_amount_per_action !== 'number') {
      throw new TrustError('E_LIMITS_REQUIRED', '涉及金额的授权必须显式设置 max_amount_per_action');
    }
    const mergedPolicy = {
      auto_approve_under: null,
      require_human_over: null,
      require_human_actions: [],
      ...approvalPolicy
    };
    const delegation = {
      delegation_id: delegationId || newId('dlg'),
      grantor_principal: grantorPrincipal,
      grantee_agent: granteeAgentId,
      parent_delegation_id: parentDelegationId,
      scopes: normalizedScopes,
      limits: mergedLimits,
      approval_policy: mergedPolicy,
      counterparty_allowlist: counterpartyAllowlist,
      status: 'ACTIVE',
      revocable,
      spent: { total_amount: 0, actions: 0 },
      created_at: nowIso(),
      revoked_at: null,
      revoked_by: null,
      revoke_reason: null,
      note
    };
    if (parentDelegationId) {
      const parent = this.map.get(parentDelegationId);
      if (!parent) {
        throw new TrustError('E_DELEGATION_NOT_FOUND', '父授权不存在: ' + parentDelegationId);
      }
      assertSubordinate(parent, delegation);
    }
    this.map.set(delegation.delegation_id, delegation);
    this.audit?.append('DELEGATION_CREATED', {
      delegation_id: delegation.delegation_id,
      grantor_principal: grantorPrincipal,
      grantee_agent: granteeAgentId,
      parent_delegation_id: parentDelegationId,
      scopes: normalizedScopes,
      limits: mergedLimits,
      approval_policy: mergedPolicy
    });
    return delegation;
  }

  get(delegationId) {
    return this.map.get(delegationId) ?? null;
  }

  require(delegationId) {
    const delegation = this.get(delegationId);
    if (!delegation) {
      throw new TrustError('E_DELEGATION_NOT_FOUND', '授权不存在: ' + delegationId);
    }
    return delegation;
  }

  revoke(delegationId, { by, reason } = {}) {
    const delegation = this.require(delegationId);
    if (delegation.status !== 'ACTIVE') {
      throw new TrustError('E_DELEGATION_STATE', '只有生效中的授权可以撤销');
    }
    delegation.status = 'REVOKED';
    delegation.revoked_at = nowIso();
    delegation.revoked_by = by ?? null;
    delegation.revoke_reason = reason ?? null;
    this.audit?.append('DELEGATION_REVOKED', {
      delegation_id: delegationId,
      by: by ?? null,
      reason: reason ?? null
    });
    return delegation;
  }

  evaluate(delegationId, context) {
    return decide({ delegation: this.get(delegationId), ...context });
  }

  consume(delegationId, { amount = 0 } = {}) {
    const delegation = this.require(delegationId);
    delegation.spent.total_amount += amount;
    delegation.spent.actions += 1;
    this.audit?.append('DELEGATION_CONSUMED', {
      delegation_id: delegationId,
      amount,
      spent_total: delegation.spent.total_amount,
      spent_actions: delegation.spent.actions
    });
    return delegation.spent;
  }

  chainOf(delegationId) {
    const chain = [];
    let current = this.get(delegationId);
    let guard = 0;
    while (current) {
      chain.push(current);
      if (!current.parent_delegation_id) break;
      current = this.get(current.parent_delegation_id);
      if (++guard > 32) {
        throw new TrustError('E_DELEGATION_CYCLE', '授权链出现环');
      }
    }
    return chain;
  }

  verifyChain(delegationId) {
    const chain = this.chainOf(delegationId);
    for (const delegation of chain) {
      if (delegation.status !== 'ACTIVE') {
        const label = delegation.status === 'REVOKED' ? '授权已被撤销' : '授权状态异常';
        return { ok: false, reason: label + ': ' + delegation.delegation_id };
      }
    }
    for (let i = 1; i < chain.length; i += 1) {
      const parent = chain[i];
      const child = chain[i - 1];
      try {
        assertSubordinate(parent, child);
      } catch (error) {
        return { ok: false, reason: error.message };
      }
    }
    return { ok: true, depth: chain.length };
  }
}

function assertSubordinate(parent, child) {
  for (const childScope of child.scopes) {
    const parentScope = parent.scopes.find(
      (s) => matchResource(s.resource, childScope.resource) && childScope.actions.every((a) => s.actions.includes(a))
    );
    if (!parentScope) {
      throw new TrustError(
        'E_DELEGATION_AMPLIFY',
        '子授权扩大了权限范围: ' + childScope.resource + ' ' + childScope.actions.join(',')
      );
    }
  }
  const compare = (key) => {
    const parentValue = parent.limits[key];
    const childValue = child.limits[key];
    if (parentValue === null || parentValue === undefined) return;
    if (childValue === null || childValue === undefined) {
      throw new TrustError('E_DELEGATION_AMPLIFY', '子授权放大了额度: ' + key);
    }
    if (childValue > parentValue) {
      throw new TrustError('E_DELEGATION_AMPLIFY', '子授权放大了额度: ' + key);
    }
  };
  compare('max_amount_per_action');
  compare('max_total_amount');
  compare('max_actions');
  if (parent.limits.valid_until) {
    if (!child.limits.valid_until || new Date(child.limits.valid_until).getTime() > new Date(parent.limits.valid_until).getTime()) {
      throw new TrustError('E_DELEGATION_AMPLIFY', '子授权延长了有效期');
    }
  }
  if (parent.approval_policy.require_human_over !== null && parent.approval_policy.require_human_over !== undefined) {
    const childOver = child.approval_policy.require_human_over;
    if (childOver === null || childOver === undefined || childOver > parent.approval_policy.require_human_over) {
      throw new TrustError('E_DELEGATION_AMPLIFY', '子授权放宽了人工审批阈值');
    }
  }
  if (parent.approval_policy.auto_approve_under !== null && parent.approval_policy.auto_approve_under !== undefined) {
    const childUnder = child.approval_policy.auto_approve_under;
    if (childUnder === null || childUnder === undefined || childUnder > parent.approval_policy.auto_approve_under) {
      throw new TrustError('E_DELEGATION_AMPLIFY', '子授权放宽了自动放行阈值');
    }
  }
  for (const action of parent.approval_policy.require_human_actions ?? []) {
    if (!(child.approval_policy.require_human_actions ?? []).includes(action)) {
      throw new TrustError('E_DELEGATION_AMPLIFY', '子授权移除了人工审批动作: ' + action);
    }
  }
}
