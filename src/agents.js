import crypto from 'node:crypto';
import { TrustError } from './errors.js';
import { newId, nowIso } from './util.js';

/**
 * Agent = 一个人的 AI 分身。
 * 每个 agent 持有自己的 Ed25519 密钥对，公开部分做成 Agent Card（对齐 A2A 的形状）。
 * 注意：最小实现把私钥放在内存里，生产环境必须换成 KMS / 硬件密钥，接口不变。
 */
export class AgentRegistry {
  constructor({ audit } = {}) {
    this.map = new Map();
    this.audit = audit;
  }

  create({ agentId, name, ownerPrincipalId, anchorId, capabilities = [], endpoint = null, description = '' }) {
    const id = agentId || newId('agt');
    if (this.map.has(id)) {
      throw new TrustError('E_AGENT_EXISTS', 'agent 已存在: ' + id);
    }
    if (!name || !ownerPrincipalId || !anchorId) {
      throw new TrustError('E_AGENT_INVALID', 'name、ownerPrincipalId、anchorId 必填');
    }
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const agent = {
      agent_id: id,
      name,
      description,
      owner_principal: ownerPrincipalId,
      anchor_id: anchorId,
      capabilities: [...capabilities],
      endpoint,
      public_key: publicKey.export({ format: 'jwk' }),
      created_at: nowIso(),
      _privateKey: privateKey
    };
    this.map.set(id, agent);
    this.audit?.append('AGENT_CREATED', {
      agent_id: id,
      owner_principal: ownerPrincipalId,
      anchor_id: anchorId,
      capabilities: agent.capabilities
    });
    return agent;
  }

  get(agentId) {
    return this.map.get(agentId) ?? null;
  }

  require(agentId) {
    const agent = this.get(agentId);
    if (!agent) {
      throw new TrustError('E_AGENT_NOT_FOUND', 'agent 不存在: ' + agentId);
    }
    return agent;
  }

  /**
   * 远端登记：把另一台终端上的 agent 以"存根"方式注册进本实例。
   * 只存对方 Agent Card 的公钥，绝不生成/持有对方私钥——
   * 私钥永远不离开对方终端（端云混合架构的硬约束）。
   * 本地闸门因此能看到对手方是谁；给对方签名必须由对方终端完成。
   */
  registerRemote({ card }) {
    const id = card?.agent_id;
    if (!id || !card.public_key) {
      throw new TrustError('E_AGENT_INVALID', '远端登记需要 card.agent_id 与 card.public_key');
    }
    const existing = this.map.get(id);
    if (existing) {
      if (JSON.stringify(existing.public_key) !== JSON.stringify(card.public_key)) {
        throw new TrustError('E_AGENT_KEY_CONFLICT', '同一 agent_id 的公钥与已登记不一致');
      }
      return existing;
    }
    const agent = {
      agent_id: id,
      name: card.name ?? id,
      description: card.description ?? '',
      owner_principal: card.owner_principal ?? null,
      anchor_id: card.anchor_id ?? null,
      capabilities: [...(card.capabilities ?? [])],
      endpoint: card.endpoint ?? null,
      public_key: card.public_key,
      created_at: nowIso(),
      remote: true,
      _privateKey: null
    };
    this.map.set(id, agent);
    this.audit?.append('AGENT_REGISTERED_REMOTE', {
      agent_id: id,
      owner_principal: agent.owner_principal
    });
    return agent;
  }

  card(agentId) {
    const agent = this.require(agentId);
    return {
      card_version: '1.0',
      agent_id: agent.agent_id,
      name: agent.name,
      description: agent.description,
      capabilities: agent.capabilities,
      endpoint: agent.endpoint,
      owner_principal: agent.owner_principal,
      anchor_id: agent.anchor_id,
      public_key: agent.public_key,
      created_at: agent.created_at
    };
  }

  sign(agentId, data) {
    const agent = this.require(agentId);
    if (!agent._privateKey) {
      throw new TrustError('E_AGENT_REMOTE_NO_KEY', '远端存根不持有私钥，签名必须由对方终端完成');
    }
    return crypto.sign(null, Buffer.from(data, 'utf8'), agent._privateKey);
  }

  verifyWith(agentId, data, signature) {
    const agent = this.require(agentId);
    const key = crypto.createPublicKey({ key: agent.public_key, format: 'jwk' });
    return crypto.verify(null, Buffer.from(data, 'utf8'), key, signature);
  }

  // ── 落盘（公证处那套的沿用：档案进 state.json，私钥进 key.json） ──
  //
  // 私钥不出终端的约束不破坏：这里导出的私钥只写回本终端自己的落盘目录，
  // 让重启后的同一台终端还能以同一身份签名（凭证双签验得过）。生产环境换 KMS，接口不变。

  /** 公开档案（不含私钥）：写进 state.json。 */
  snapshot() {
    return [...this.map.values()].map((a) => {
      const { _privateKey, ...record } = a;
      return record;
    });
  }

  /** 私钥（JWK）：写进 key.json（0600）。远端存根没有私钥，不导出。 */
  exportKeys() {
    const keys = {};
    for (const a of this.map.values()) {
      if (a._privateKey) {
        keys[a.agent_id] = a._privateKey.export({ format: 'jwk' });
      }
    }
    return keys;
  }

  /** 恢复：档案 + 私钥。不写审计（历史事件已在恢复的链里）。 */
  restore(records = [], keys = {}) {
    for (const record of records) {
      if (!record?.agent_id) {
        throw new TrustError('E_AGENT_INVALID', '恢复的 agent 档案缺少 agent_id');
      }
      const privateKeyJwk = keys[record.agent_id] ?? null;
      this.map.set(record.agent_id, {
        ...record,
        capabilities: [...(record.capabilities ?? [])],
        _privateKey: privateKeyJwk ? crypto.createPrivateKey({ key: privateKeyJwk, format: 'jwk' }) : null
      });
    }
    return this;
  }
}
