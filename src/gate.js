import crypto from 'node:crypto';
import { TrustError } from './errors.js';
import { classifyRisk, decide } from './policy.js';
import { FORBIDDEN_ACTIONS } from './delegations.js';
import { verifyCredential } from './credentials.js';
import { canonicalJson, nowIso } from './util.js';

/**
 * TrustGate —— 统一判定点（中见 ZhongJian · Gate）。
 *
 * 定位（docs/中和架构总设计.md §6 第④步，Chiplet 路线图 Day11-14）：
 *  - 把"动作放行前的判定"从 requests.create 的内嵌路径里抽出来，
 *    变成一个任何执行体（本终端分身、AOS workflow、外部系统）都必须先过的闸门；
 *  - 判定管线固定六关，每关留证据（checks 数组），结论不可绕过：
 *      1. 冒充检查   —— FORBIDDEN_ACTIONS 直接 DENY，不可审批；
 *      2. 凭证校验   —— 提供了就验（签名/过期/锚点绑定），验不过 DENY；
 *      3. 委托判定   —— policy.decide（状态/有效期/scope/白名单/额度/风险审批）；
 *      4. 公证天花板 —— 公证处签发的规则是硬上限，超了 DENY 且【不可审批】；
 *      5. 披露检查   —— 带了 disclosure 就必须合法（is_ai=true），试图隐瞒 AI 身份 DENY；
 *      6. 判定签名   —— 结论用本终端分身私钥签名（私钥不出终端），事后不可抵赖、不可改判。
 *  - 每次判定进本地审计哈希链（GATE_DECISION）。
 *
 * 与 requests.js 的关系：requests.create 内嵌同一套判定的"创建时"版本；
 * Gate 是独立可接线的版本——AOS 侧（Python）通过 server/gate-app.js 的 HTTP API
 * 在执行任何动作前调用本判定，语义一致、证据更显式。
 *
 * 三种结论（与 policy.js 一致）：
 *   ALLOW            = 可以直接做
 *   REQUIRE_APPROVAL = 有权限，但必须真人点头
 *   DENY             = 没权限/超额度/天花板，审批也救不了（approvable=false）
 */
export class TrustGate {
  constructor({ trust, agentId, notary = null }) {
    if (!trust || !agentId) {
      throw new TrustError('E_GATE_INVALID', 'trust、agentId 必填');
    }
    this.trust = trust;
    this.agentId = agentId;
    this.notary = notary; // 可选：给了才做第 4 关（公证天花板）
  }

  get agent() {
    return this.trust.agents.require(this.agentId);
  }

  /** 取本分身的公证规则（TrustNotary 同步 / NotaryClient 异步+本地验签）。 */
  async _signedRule() {
    if (!this.notary) return null;
    if (typeof this.notary.pullRule === 'function') {
      return this.notary.pullRule(this.agentId);
    }
    return this.notary.ruleOf(this.agentId);
  }

  /**
   * 统一判定。输入即"将要执行的动作"：
   * { action, resource, amount, params, delegationId, credentialCompact, counterpartyAgentId }
   * 返回带 checks 证据链与签名的判定对象。DENY 永远不含"可以审批放行"的出口。
   */
  async evaluate({
    action,
    resource,
    amount = 0,
    params = {},
    delegationId = null,
    credentialCompact = null,
    counterpartyAgentId = null,
    additionalApprovals = []
  } = {}) {
    if (!action) {
      throw new TrustError('E_GATE_INVALID', 'evaluate 需要 action');
    }
    const checks = [];
    const add = (check, ok, detail) => checks.push({ check, ok: ok === true, detail: detail ?? '' });
    let failed = null; // 第一个 DENY 证据
    let needsHuman = false;
    let humanReason = '';

    // ── 第 1 关：冒充检查 ──
    if (FORBIDDEN_ACTIONS.has(action)) {
      add('impersonation', false, '动作属于冒充真人类，永久禁止');
      failed = { decision: 'DENY', reason: '禁止冒充真人的动作: ' + action, code: 'E_NO_IMPERSONATION' };
    } else {
      add('impersonation', true, '非冒充类动作');
    }

    // ── 第 2 关：凭证校验（提供了就验） ──
    if (credentialCompact != null && !failed) {
      const cred = verifyCredential(credentialCompact, {
        agentRegistry: this.trust.agents,
        anchorRegistry: this.trust.anchors
      });
      if (cred.ok) {
        add('credential', true, '凭证有效（锚点 ' + cred.anchor.anchor_id + '，过期 ' + cred.payload.expirationDate + '）');
      } else {
        add('credential', false, cred.reason);
        failed = { decision: 'DENY', reason: '凭证校验失败: ' + cred.reason, code: 'E_CREDENTIAL_INVALID' };
      }
    } else {
      add('credential', true, '未提供凭证（跳过校验）');
    }

    // ── 第 3 关：委托判定 ──
    const delegation = delegationId ? this.trust.delegations.get(delegationId) : null;
    if (failed) {
      add('delegation', false, '前置关卡已拒绝，跳过');
    } else {
      const d = decide({
        delegation,
        action,
        resource,
        amount,
        counterpartyAgentId,
        at: nowIso()
      });
      add('delegation', d.decision !== 'DENY', d.reason + '（风险 ' + d.risk + '）');
      if (d.decision === 'DENY') {
        failed = { decision: 'DENY', reason: d.reason, code: 'E_DELEGATION_DENY' };
      } else if (d.decision === 'REQUIRE_APPROVAL') {
        needsHuman = true;
        humanReason = d.reason;
      }
      // 供应商/对手方的"必须本人确认"要求也是动作输入的一部分：
      // 即便额度内自动放行，只要对手方要求真人确认，结论就必须是 REQUIRE_APPROVAL，
      // 与 requests.create 的权威判定保持一致（否则 Gate 会放行一笔本来要等人的交易）。
      if (!failed && !needsHuman && Array.isArray(additionalApprovals) && additionalApprovals.length > 0) {
        needsHuman = true;
        humanReason = additionalApprovals[0];
        add('delegation', true, '对手方要求本人确认：' + additionalApprovals[0] + '（升级为需人工审批）');
      }
    }

    // ── 第 4 关：公证规则天花板（不可审批） ──
    if (failed) {
      add('notary_ceiling', false, '前置关卡已拒绝，跳过');
    } else {
      const signed = await this._signedRule();
      if (!signed) {
        add('notary_ceiling', true, '本分身无公证规则（未受限）');
      } else {
        const limits = signed.rule.limits ?? {};
        const spent = delegation?.spent?.total_amount ?? 0;
        if (limits.max_amount_per_action != null && amount > limits.max_amount_per_action) {
          add('notary_ceiling', false, '超公证规则单笔上限 ' + limits.max_amount_per_action);
          failed = {
            decision: 'DENY',
            reason: '超出公证规则单笔上限 ' + limits.max_amount_per_action + '（规则 ID ' + signed.rule.rule_id + '）',
            code: 'E_RULE_CEILING'
          };
        } else if (limits.max_total_amount != null && spent + amount > limits.max_total_amount) {
          add('notary_ceiling', false, '超公证规则累计上限 ' + limits.max_total_amount);
          failed = {
            decision: 'DENY',
            reason: '超出公证规则累计上限 ' + limits.max_total_amount,
            code: 'E_RULE_CEILING'
          };
        } else {
          add('notary_ceiling', true, '在公证规则内（上限 ' + (limits.max_amount_per_action ?? '∞') + '）');
        }
      }
    }

    // ── 第 5 关：披露检查 ──
    if (failed) {
      add('disclosure', false, '前置关卡已拒绝，跳过');
    } else {
      const disclosure = params?.disclosure;
      if (disclosure == null) {
        add('disclosure', true, '未携带披露（执行方信封验签时仍会强制）');
      } else if (disclosure.is_ai !== true) {
        add('disclosure', false, 'disclosure.is_ai 必须为 true——试图隐瞒 AI 身份');
        failed = { decision: 'DENY', reason: '披露不合法：is_ai 必须为 true', code: 'E_DISCLOSURE_INVALID' };
      } else {
        add('disclosure', true, 'AI 披露合法');
      }
    }

    // ── 结论 ──
    const risk = classifyRisk({ action, amount });
    const decision = failed
      ? { decision: 'DENY', reason: failed.reason, code: failed.code, approvable: false }
      : needsHuman
        ? { decision: 'REQUIRE_APPROVAL', reason: humanReason, code: 'E_APPROVAL_REQUIRED', approvable: true }
        : { decision: 'ALLOW', reason: '六关全过，放行', code: 'OK', approvable: false };

    const result = {
      gate_version: '1.0',
      agent_id: this.agentId,
      action,
      resource: resource ?? null,
      amount,
      counterparty_agent_id: counterpartyAgentId,
      risk,
      decision: decision.decision,
      reason: decision.reason,
      code: decision.code,
      approvable: decision.approvable,
      checks,
      evaluated_at: nowIso()
    };

    // ── 第 6 关：判定签名（私钥不出终端，结论不可抵赖、不可改判） ──
    result.signature = Buffer.from(this.trust.agents.sign(this.agentId, canonicalJson(result))).toString('base64');

    this.trust.audit.append('GATE_DECISION', {
      action,
      resource: resource ?? null,
      amount,
      decision: result.decision,
      code: result.code
    });

    return result;
  }

  /** 验证一份判定：结论未被改、签名确实出自判定里声称的那个分身。 */
  verifyDecision(decision) {
    if (!decision || !decision.signature) {
      return { ok: false, reason: '缺少判定或签名' };
    }
    const { signature, ...core } = decision;
    let agent;
    try {
      agent = this.trust.agents.require(decision.agent_id);
    } catch {
      return { ok: false, reason: '判定的 agent 不存在' };
    }
    const ok = crypto.verify(
      null,
      Buffer.from(canonicalJson(core), 'utf8'),
      crypto.createPublicKey({ key: agent.public_key, format: 'jwk' }),
      Buffer.from(signature, 'base64')
    );
    return ok ? { ok: true, decision } : { ok: false, reason: '判定签名无效（结论被改或非本人签署）' };
  }
}
