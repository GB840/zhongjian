import crypto from 'node:crypto';
import { TrustError } from './errors.js';
import { canonicalJson, sha256, deepFreeze, nowIso } from './util.js';

/**
 * TerminalAgent —— 用户终端侧 SDK（trust-agent）的门面。
 *
 * 定位（见 docs/中和架构总设计.md §5.6）：
 *  - 跑在用户自己的设备上：本地策略引擎 + 本地私钥 + 本地审计链；
 *  - 公证处（notary）签发的授权规则是本地闸门之上的硬天花板：
 *    本地授权可以被主人篡改，规则不能——改了验签就失败；
 *  - 跨终端动作必须走"信封"：发起方签名 → 执行方验签 → 执行 → 收据 → 发起方回签 → 双方锚定。
 *
 * 对手方远端登记：发起方把执行方的 Agent Card 以"远端存根"注册进本地 registry，
 * 只带公钥、不带私钥（执行方私钥永远不离开执行方终端）。
 */
export class TerminalAgent {
  constructor({ trust, agentId, notary }) {
    if (!trust || !agentId || !notary) {
      throw new TrustError('E_AGENTKIT_INVALID', 'trust、agentId、notary 必填');
    }
    this.trust = trust;
    this.agentId = agentId;
    this.notary = notary;
    this.signedRule = null;
  }

  get agent() {
    return this.trust.agents.require(this.agentId);
  }

  /** 把自己的 Agent Card（含公钥）登记到公证处。公证处可以是进程内对象或 NotaryClient（HTTP）。 */
  async registerWithNotary() {
    const card = this.trust.agents.card(this.agentId);
    return this.notary.registerAgent({
      agentId: card.agent_id,
      ownerPrincipal: card.owner_principal,
      publicKey: card.public_key
    });
  }

  /** 向公证处申请规则签名并接受。规则一经接受即冻结，本地不可修改。 */
  async notarizeRule(ruleDraft) {
    const signed = await this.notary.issueRule({ agent_id: this.agentId, ...ruleDraft });
    return this.acceptSignedRule(signed);
  }

  acceptSignedRule(signed) {
    const checked = this.notary.verifyRule(signed);
    if (!checked.ok) {
      throw new TrustError('E_RULE_SIGNATURE', '授权规则签名无效: ' + checked.reason);
    }
    this.signedRule = deepFreeze(checked.rule);
    return this.signedRule;
  }

  /**
   * 发起跨终端请求：走本地闸门，再套公证规则天花板。
   * 本地闸门可能放行，但超过规则天花板照样 DENY——这就是"本地可篡改、规则不可篡改"。
   */
  initiate({ executorCard, action, resource, amount = 0, params = {}, delegationId, credentialCompact = null }) {
    this.trust.agents.registerRemote({ card: executorCard });

    let ruleOverride = null;
    if (this.signedRule) {
      const limits = this.signedRule.limits ?? {};
      const delegation = this.trust.delegations.get(delegationId);
      const spent = delegation?.spent?.total_amount ?? 0;
      if (limits.max_amount_per_action != null && amount > limits.max_amount_per_action) {
        ruleOverride = '超出公证规则单笔上限 ' + limits.max_amount_per_action;
      } else if (limits.max_total_amount != null && spent + amount > limits.max_total_amount) {
        ruleOverride = '超出公证规则累计上限 ' + limits.max_total_amount;
      }
    }

    const request = this.trust.requests.create({
      initiatorAgentId: this.agentId,
      executorAgentId: executorCard.agent_id,
      principalId: this.agent.owner_principal,
      action,
      resource,
      amount,
      params,
      delegationId,
      credentialCompact,
      decisionOverride: ruleOverride ? ruleOverride + '（公证规则硬拒绝，不可审批）' : null
    });
    return { request, ruleOverride };
  }

  /** 真人审批（发生在用户终端上）。 */
  approve(requestId, { decision = 'APPROVED', note = '' } = {}) {
    return this.trust.requests.approve(requestId, {
      approverId: this.agent.owner_principal,
      decision,
      note
    });
  }

  /** 构建发往执行方的信封：卡片 + 载荷 + 发起方签名。 */
  buildEnvelope(request) {
    const card = this.trust.agents.card(this.agentId);
    const payload = {
      request_id: request.request_id,
      action: request.action,
      resource: request.resource,
      amount: request.amount,
      currency: request.currency,
      params: request.params,
      delegation_id: request.delegation_id,
      status: request.status
    };
    const digest = canonicalJson(payload);
    const signature = Buffer.from(this.trust.agents.sign(this.agentId, digest)).toString('base64');
    return { envelope_version: '1.0', card, payload, digest, signature };
  }

  /** 执行方侧：验发起方信封。五关全过才允许执行。 */
  verifyEnvelope(envelope) {
    if (!envelope || envelope.envelope_version !== '1.0') {
      throw new TrustError('E_ENVELOPE_INVALID', '信封版本无效');
    }
    const { card, payload, digest, signature } = envelope;

    const registered = this.notary.agentRegistry.get(card?.agent_id);
    if (!registered) {
      throw new TrustError('E_ENVELOPE_UNREGISTERED', '发起方未在公证处登记');
    }
    if (JSON.stringify(registered.public_key) !== JSON.stringify(card.public_key)) {
      throw new TrustError('E_ENVELOPE_KEY_MISMATCH', '发起方公钥与公证处登记不符');
    }

    const key = crypto.createPublicKey({ key: card.public_key, format: 'jwk' });
    const ok = crypto.verify(null, Buffer.from(digest, 'utf8'), key, Buffer.from(signature, 'base64'));
    if (!ok) {
      throw new TrustError('E_ENVELOPE_SIGNATURE', '信封签名无效');
    }
    if (canonicalJson(payload) !== digest) {
      throw new TrustError('E_ENVELOPE_TAMPERED', '载荷与签名摘要不一致（调包被检出）');
    }

    const signed = this.notary.ruleOf(card.agent_id);
    if (signed) {
      const limits = signed.rule.limits ?? {};
      if (limits.max_amount_per_action != null && payload.amount > limits.max_amount_per_action) {
        throw new TrustError(
          'E_ENVELOPE_OVER_RULE',
          '请求金额超过发起方公证规则上限 ' + limits.max_amount_per_action
        );
      }
    }

    const disclosure = payload.params?.disclosure;
    if (!disclosure || disclosure.is_ai !== true) {
      throw new TrustError('E_DISCLOSURE_REQUIRED', '跨终端动作必须携带 AI 披露');
    }
    if (disclosure.agent_id !== this.agentId) {
      throw new TrustError('E_DISCLOSURE_MISMATCH', '披露指名的执行方与实际执行方不一致');
    }
    return { ok: true, payload };
  }

  /** 执行方动作：验信封 → 执行 → 签收据 → 公证处见证。 */
  async executeFor(envelope, handler) {
    const { payload } = this.verifyEnvelope(envelope);
    const output = await handler(payload);
    const receipt = {
      request_id: payload.request_id,
      executed_by: this.agentId,
      output,
      at: nowIso()
    };
    const receiptHash = sha256(canonicalJson(receipt));
    const signature = Buffer.from(this.trust.agents.sign(this.agentId, receiptHash)).toString('base64');
    await this.notary.recordReceipt({
      requestId: payload.request_id,
      receiptHash,
      signatures: [{ by: this.agentId, signature }]
    });
    this.trust.audit.append('RECEIPT_ISSUED', {
      request_id: payload.request_id,
      receipt_hash: receiptHash
    });
    return { receipt, receiptHash };
  }

  /** 发起方动作：验收执行方收据（哈希 + 公证处存证签名），回签进公证处。 */
  async verifyAndCountersign({ receipt, receiptHash, executorCard }) {
    const recomputed = sha256(canonicalJson(receipt));
    if (recomputed !== receiptHash) {
      throw new TrustError('E_RECEIPT_HASH', '收据哈希不一致');
    }
    const stored = this.notary.receipts.get(receipt.request_id);
    const executorSig = stored?.signatures.get(receipt.executed_by);
    if (!executorSig) {
      throw new TrustError('E_RECEIPT_UNSIGNED', '公证处没有执行方收据签名');
    }
    const key = crypto.createPublicKey({ key: executorCard.public_key, format: 'jwk' });
    const ok = crypto.verify(null, Buffer.from(receiptHash, 'utf8'), key, Buffer.from(executorSig, 'base64'));
    if (!ok) {
      throw new TrustError('E_RECEIPT_SIGNATURE', '执行方收据签名无效');
    }
    const countersig = Buffer.from(this.trust.agents.sign(this.agentId, receiptHash)).toString('base64');
    await this.notary.recordReceipt({
      requestId: receipt.request_id,
      receiptHash,
      signatures: [{ by: this.agentId, signature: countersig }]
    });
    this.trust.audit.append('RECEIPT_COUNTERSIGNED', {
      request_id: receipt.request_id,
      receipt_hash: receiptHash
    });
    return countersig;
  }

  /** 把本地审计链头锚定到公证处。本地链必须先自检通过。 */
  async anchorToNotary() {
    const check = this.trust.verifyAudit();
    if (!check.ok) {
      throw new TrustError('E_LOCAL_CHAIN_BROKEN', '本地审计链自检失败: ' + check.reason);
    }
    return this.notary.anchor(this.agentId, { seq: check.count, head_hash: check.head });
  }
}
