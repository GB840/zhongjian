import { AuditChain } from './audit.js';
import { AnchorRegistry } from './anchors.js';
import { AgentRegistry } from './agents.js';
import { DelegationRegistry } from './delegations.js';
import { RequestRegistry, buildDisclosure } from './requests.js';
import { issueCredential, verifyCredential } from './credentials.js';

/**
 * 信任层门面：把身份、凭证、授权、审批、结算、仲裁串成一条链。
 *
 * 设计边界（最小方案）：
 *  - 信任根是"身份锚点"，不是平台自己；平台只是验证与记账的一方；
 *  - 额度超限一律硬拒绝，审批不能绕过额度；
 *  - 冒充真人的动作无法被授权；
 *  - 所有关键动作写入不可篡改的审计链。
 */
export class TrustLayer {
  constructor() {
    this.audit = new AuditChain();
    this.anchors = new AnchorRegistry({ audit: this.audit });
    this.agents = new AgentRegistry({ audit: this.audit });
    this.delegations = new DelegationRegistry({ audit: this.audit });
    this.requests = new RequestRegistry({
      audit: this.audit,
      delegations: this.delegations,
      agents: this.agents,
      anchors: this.anchors
    });
    this.credentials = {
      issue: (agentId, options = {}) => {
        const agent = this.agents.require(agentId);
        const anchor = options.anchor ?? this.anchors.requireVerified(agent.anchor_id);
        return issueCredential(this.agents, agentId, { ...options, anchor });
      },
      verify: (compact) => verifyCredential(compact, {
        agentRegistry: this.agents,
        anchorRegistry: this.anchors
      })
    };
    this.disclosure = {
      build: (agentId) => buildDisclosure(this.agents.require(agentId))
    };
  }

  verifyAudit() {
    return this.audit.verify();
  }

  summary() {
    return {
      anchors: this.anchors.map.size,
      agents: this.agents.map.size,
      delegations: this.delegations.map.size,
      requests: this.requests.map.size,
      audit_entries: this.audit.entries.length,
      audit_ok: this.audit.verify().ok
    };
  }
}
