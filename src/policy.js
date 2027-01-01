/**
 * 风险分级：决定一个动作是"顺手就做"还是"必须把人叫回来"。
 * 未知动作一律按 HIGH 处理（默认从严）。
 */
export const ACTION_RISK = Object.freeze({
  'read_*': 'LOW',
  'search_*': 'LOW',
  'summarize': 'LOW',
  'draft_message': 'LOW',
  'send_message': 'MEDIUM',
  'schedule_meeting': 'MEDIUM',
  'purchase': 'MEDIUM',
  'share_personal_data': 'HIGH',
  'transfer': 'HIGH',
  'payout': 'HIGH',
  'sign_contract': 'CRITICAL',
  'grant_persistent_access': 'CRITICAL',
  'delete_account': 'CRITICAL'
});

export const RISK_ORDER = Object.freeze({ LOW: 0, MEDIUM: 1, HIGH: 2, CRITICAL: 3 });

export function classifyRisk({ action, amount = 0 }) {
  if (!action) return 'HIGH';
  if (ACTION_RISK[action]) return ACTION_RISK[action];
  for (const key of Object.keys(ACTION_RISK)) {
    if (key.endsWith('*') && action.startsWith(key.slice(0, -1))) {
      return ACTION_RISK[key];
    }
  }
  return 'HIGH';
}

/**
 * 审批闸门判定。
 *
 * 三种结论：
 *   ALLOW            = 可以直接做
 *   REQUIRE_APPROVAL = 有权限，但必须由人点头
 *   DENY             = 没权限 / 超额度 / 授权已失效，永远不能靠审批绕过
 *
 * 策略语义（v2）：
 *   授权本身就是人给的同意，所以"在 scope 内 + 在额度内"默认自动放行；
 *   人工闸门只负责三类事——高风险动作（CRITICAL）、require_human_actions 点名的动作、
 *   以及超过 require_human_over 或 auto_approve_under 的金额。
 *   额度（limits）是硬边界，永远优先于审批。
 */
export function decide({ delegation, action, resource, amount = 0, counterpartyAgentId = null, at = new Date().toISOString() }) {
  if (!delegation) {
    return { decision: 'DENY', reason: '未提供授权', risk: classifyRisk({ action, amount }), requiresApproval: false };
  }
  if (delegation.status === 'REVOKED') {
    return { decision: 'DENY', reason: '授权已被撤销', risk: classifyRisk({ action, amount }), requiresApproval: false };
  }
  if (delegation.status !== 'ACTIVE') {
    return { decision: 'DENY', reason: '授权状态异常: ' + delegation.status, risk: classifyRisk({ action, amount }), requiresApproval: false };
  }
  const time = new Date(at).getTime();
  if (time < new Date(delegation.limits.valid_from).getTime()) {
    return { decision: 'DENY', reason: '授权尚未生效', risk: classifyRisk({ action, amount }), requiresApproval: false };
  }
  if (delegation.limits.valid_until && time > new Date(delegation.limits.valid_until).getTime()) {
    return { decision: 'DENY', reason: '授权已过期', risk: classifyRisk({ action, amount }), requiresApproval: false };
  }
  const scope = delegation.scopes.find(
    (s) => matchResource(s.resource, resource) && s.actions.includes(action)
  );
  if (!scope) {
    return {
      decision: 'DENY',
      reason: '授权范围不覆盖动作 ' + action + ' @ ' + resource,
      risk: classifyRisk({ action, amount }),
      requiresApproval: false
    };
  }
  const allowlist = delegation.counterparty_allowlist;
  if (Array.isArray(allowlist) && allowlist.length > 0 && !allowlist.includes(counterpartyAgentId)) {
    return {
      decision: 'DENY',
      reason: '对手方不在授权白名单内',
      risk: classifyRisk({ action, amount }),
      requiresApproval: false
    };
  }
  const limits = delegation.limits;
  if (limits.max_amount_per_action !== null && amount > limits.max_amount_per_action) {
    return {
      decision: 'DENY',
      reason: '超出单笔额度上限 ' + limits.max_amount_per_action,
      risk: classifyRisk({ action, amount }),
      requiresApproval: false
    };
  }
  if (limits.max_total_amount !== null && delegation.spent.total_amount + amount > limits.max_total_amount) {
    return {
      decision: 'DENY',
      reason: '超出累计额度上限 ' + limits.max_total_amount,
      risk: classifyRisk({ action, amount }),
      requiresApproval: false
    };
  }
  if (limits.max_actions !== null && delegation.spent.actions + 1 > limits.max_actions) {
    return {
      decision: 'DENY',
      reason: '超出授权次数上限 ' + limits.max_actions,
      risk: classifyRisk({ action, amount }),
      requiresApproval: false
    };
  }
  const risk = classifyRisk({ action, amount });
  const policy = delegation.approval_policy;
  const needHuman =
    risk === 'CRITICAL' ||
    (Array.isArray(policy.require_human_actions) && policy.require_human_actions.includes(action)) ||
    (policy.require_human_over !== null && amount > policy.require_human_over);
  if (needHuman) {
    return { decision: 'REQUIRE_APPROVAL', reason: '命中人工审批策略', risk, requiresApproval: true };
  }
  if (
    policy.auto_approve_under !== null &&
    policy.auto_approve_under !== undefined &&
    amount > policy.auto_approve_under
  ) {
    return {
      decision: 'REQUIRE_APPROVAL',
      reason: '超出自动放行额度，需人工确认',
      risk,
      requiresApproval: true
    };
  }
  return { decision: 'ALLOW', reason: '在授权范围与额度内', risk, requiresApproval: false };
}

export function matchResource(pattern, resource) {
  if (!pattern || !resource) return false;
  if (pattern === '*') return true;
  if (pattern.endsWith('*')) return resource.startsWith(pattern.slice(0, -1));
  return pattern === resource;
}
