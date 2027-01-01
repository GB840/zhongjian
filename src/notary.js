import crypto from 'node:crypto';
import { TrustError } from './errors.js';
import { canonicalJson, nowIso, newId } from './util.js';
import { AuditChain } from './audit.js';
import { MailboxStore } from './mailbox.js';

const HASH_RE = /^[0-9a-f]{64}$/;

/**
 * TrustNotary —— 平台侧轻服务（trust-notary）的内核。
 *
 * 定位（见 docs/中和架构总设计.md §5.6）：
 *  - 平台只做四件事：登记簿 / 规则签名下发 / 哈希锚定 / 收据见证；
 *  - 不碰内容（终端间消息端到端自持）、不碰动作执行、不持有任何用户私钥；
 *  - 这里的"云端"在最小实现里是进程内对象，生产化时换成 HTTP 包装（server/notary-app.js），
 *    接口形状不变。
 *
 * 防篡改语义：
 *  - 授权规则由公证处签名下发，终端只能用不能改（本地授权可以篡改，规则天花板不行）；
 *  - 终端审计链头哈希锚定到公证处，同一 seq 出现不同哈希 = 本地链被重写，当场检出；
 *  - 同一 request_id 出现两份不同收据 = 执行方或发起方作恶，当场检出。
 *  防不住作恶的第一秒，但保证作恶必留痕、必被检出。
 */
export class TrustNotary {
  constructor({ now, store = null } = {}) {
    this.audit = new AuditChain();
    /** agent_id -> { agent_id, owner_principal, public_key(jwk), status, registered_at } */
    this.agentRegistry = new Map();
    /** agent_id -> { rule, signature }（仅保留最新一份，签发即替换） */
    this.signedRules = new Map();
    /** agent_id -> [{ seq, head_hash, at }]，按 seq 严格递增 */
    this.anchorHeads = new Map();
    /** request_id -> { request_id, receipt_hash, signatures: Map(by->sig), at } */
    this.receipts = new Map();
    /** 邮局：离线信箱 + 在线心跳（收转发队列，不碰私钥、不改信封内容） */
    this.mailbox = new MailboxStore({
      audit: this.audit,
      requireAgent: (id) => this.requireAgent(id),
      now
    });
    /** 落盘（可选）：FileNotaryStore。没有 store 时纯内存（测试/演示）。 */
    this.store = store ?? null;
    this.restored = false;

    const loaded = this.store ? this.store.load() : null;
    if (loaded) {
      this._applyKey(loaded.key);
      this._restoreState(loaded.state);
      this.restored = true;
    } else {
      const key = this._generateKey();
      this._applyKey(key);
      if (this.store) this.store.saveKey(key);
      this._persist();
    }

    // 任何进审计链的事件（登记/规则/锚定/收据/邮件/过期…）都同步落盘——
    // 包括「先记审计、再抛错拒绝」的冲突路径：留痕必须比拒绝先活下来。
    const baseAppend = this.audit.append.bind(this.audit);
    this.audit.append = (type, payload, meta) => {
      const entry = baseAppend(type, payload, meta);
      this._persist();
      return entry;
    };
  }

  _generateKey() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    return {
      public_jwk: publicKey.export({ format: 'jwk' }),
      private_jwk: privateKey.export({ format: 'jwk' })
    };
  }

  _applyKey(key) {
    if (!key?.public_jwk?.x || !key?.private_jwk?.d) {
      throw new TrustError('E_NOTARY_STORE_CORRUPT', 'key.json 缺少 Ed25519 密钥字段');
    }
    this.publicJwk = key.public_jwk;
    this._privateKey = crypto.createPrivateKey({ key: key.private_jwk, format: 'jwk' });
  }

  _restoreState(state) {
    if (!state || state.version !== 1) {
      throw new TrustError('E_NOTARY_STORE_CORRUPT', 'state.json 版本不认识: ' + state?.version);
    }
    this.audit.restore(state.audit?.entries ?? []);
    const check = this.audit.verify();
    if (!check.ok) {
      throw new TrustError(
        'E_NOTARY_STORE_TAMPERED',
        '落盘审计链被改过，拒绝启动: ' + check.reason + (check.seq != null ? ' @seq ' + check.seq : '')
      );
    }
    this.agentRegistry = new Map((state.agents ?? []).map((r) => [r.agent_id, r]));
    this.signedRules = new Map(state.rules ?? []);
    this.anchorHeads = new Map(state.anchors ?? []);
    this.receipts = new Map(
      (state.receipts ?? []).map(([rid, r]) => [
        rid,
        {
          request_id: r.request_id,
          receipt_hash: r.receipt_hash,
          signatures: new Map(r.signatures ?? []),
          at: r.at
        }
      ])
    );
    this.mailbox.restore(state.mailbox);
  }

  _serialize() {
    return {
      version: 1,
      saved_at: nowIso(),
      audit: { entries: this.audit.entries },
      agents: Array.from(this.agentRegistry.values()),
      rules: Array.from(this.signedRules.entries()),
      anchors: Array.from(this.anchorHeads.entries()),
      receipts: Array.from(this.receipts.entries()).map(([rid, r]) => [
        rid,
        {
          request_id: r.request_id,
          receipt_hash: r.receipt_hash,
          signatures: Array.from(r.signatures.entries()),
          at: r.at
        }
      ]),
      mailbox: this.mailbox.snapshot()
    };
  }

  _persist() {
    if (!this.store) return;
    this.store.saveState(this._serialize());
  }

  // ── 邮局接口（与 HTTP 客户端 NotaryClient 同形状） ──

  enqueueMail({ to, from = null, kind = 'envelope', body, ttlMs = undefined }) {
    return this.mailbox.enqueue({ to, from, kind, body, ttlMs: ttlMs ?? undefined });
  }

  listMail(agentId) {
    return this.mailbox.list(agentId);
  }

  ackMail(agentId, messageId) {
    return this.mailbox.ack(agentId, messageId);
  }

  heartbeat(agentId, { status = 'ONLINE', ttlMs = undefined } = {}) {
    const rec = this.mailbox.heartbeat(agentId, { status, ttlMs: ttlMs ?? undefined });
    this._persist(); // 心跳不进审计链，但状态要落盘
    return rec;
  }

  presenceOf(agentId) {
    return this.mailbox.presence(agentId);
  }

  sign(data) {
    return crypto.sign(null, Buffer.from(data, 'utf8'), this._privateKey).toString('base64');
  }

  verifyOwnSignature(data, sigB64) {
    const key = crypto.createPublicKey({ key: this.publicJwk, format: 'jwk' });
    return crypto.verify(null, Buffer.from(data, 'utf8'), key, Buffer.from(sigB64, 'base64'));
  }

  /** 终端用 Agent Card（含公钥）登记。同钥重复登记幂等，异钥冲突拒绝。 */
  registerAgent({ agentId, ownerPrincipal = null, publicKey }) {
    if (!agentId || !publicKey) {
      throw new TrustError('E_NOTARY_INVALID', 'agentId 与 publicKey 必填');
    }
    const existing = this.agentRegistry.get(agentId);
    if (existing) {
      if (JSON.stringify(existing.public_key) !== JSON.stringify(publicKey)) {
        this.audit.append('NOTARY_KEY_CONFLICT', { agent_id: agentId });
        throw new TrustError('E_NOTARY_KEY_CONFLICT', '同一 agent_id 登记了不同公钥');
      }
      return { ...existing, duplicate: true };
    }
    const rec = {
      agent_id: agentId,
      owner_principal: ownerPrincipal,
      public_key: publicKey,
      status: 'ACTIVE',
      registered_at: nowIso()
    };
    this.agentRegistry.set(agentId, rec);
    this.audit.append('NOTARY_AGENT_REGISTERED', { agent_id: agentId });
    return { ...rec };
  }

  requireAgent(agentId) {
    const rec = this.agentRegistry.get(agentId);
    if (!rec) {
      throw new TrustError('E_NOTARY_AGENT_UNKNOWN', 'agent 未在公证处登记: ' + agentId);
    }
    return rec;
  }

  /**
   * 签发授权规则（规则天花板）。规则内容对终端是"只能接受，不能修改"的：
   * 终端拿到的是签名件，任何改动都会导致 verifyRule 失败。
   */
  issueRule(rule) {
    if (!rule || !rule.agent_id) {
      throw new TrustError('E_NOTARY_INVALID', '规则必须指定 agent_id');
    }
    this.requireAgent(rule.agent_id);
    const body = { ...rule, rule_id: newId('rule'), issued_at: nowIso(), issuer: 'trust-notary' };
    const signed = { rule: body, signature: this.sign(canonicalJson(body)) };
    this.signedRules.set(body.agent_id, signed);
    this.audit.append('NOTARY_RULE_ISSUED', {
      agent_id: body.agent_id,
      rule_id: body.rule_id,
      limits: body.limits ?? null
    });
    return signed;
  }

  verifyRule(signed) {
    if (!signed || !signed.rule || !signed.signature) {
      return { ok: false, reason: '缺少规则或签名' };
    }
    const ok = this.verifyOwnSignature(canonicalJson(signed.rule), signed.signature);
    return ok ? { ok: true, rule: signed.rule } : { ok: false, reason: '规则签名无效' };
  }

  ruleOf(agentId) {
    return this.signedRules.get(agentId) ?? null;
  }

  /**
   * 锚定终端审计链头。追加式：
   *  - 同 seq 同哈希 → 幂等通过；
   *  - 同 seq 异哈希 → E_ANCHOR_CONFLICT（本地链被重写，篡改检出）；
   *  - seq 回退 → E_ANCHOR_REWIND。
   */
  anchor(agentId, { seq, head_hash }) {
    this.requireAgent(agentId);
    if (!Number.isInteger(seq) || seq < 0 || !HASH_RE.test(head_hash ?? '')) {
      throw new TrustError('E_NOTARY_INVALID', 'anchor 需要 seq（整数）与 64 位 head_hash');
    }
    const list = this.anchorHeads.get(agentId) ?? [];
    const atSeq = list.find((a) => a.seq === seq);
    if (atSeq) {
      if (atSeq.head_hash === head_hash) {
        return { ok: true, duplicate: true };
      }
      this.audit.append('NOTARY_ANCHOR_CONFLICT', { agent_id: agentId, seq });
      throw new TrustError(
        'E_ANCHOR_CONFLICT',
        '本地链篡改被检出：seq ' + seq + ' 已锚定为其他哈希'
      );
    }
    const last = list[list.length - 1];
    if (last && seq <= last.seq) {
      this.audit.append('NOTARY_ANCHOR_REWIND', { agent_id: agentId, seq, last_seq: last.seq });
      throw new TrustError('E_ANCHOR_REWIND', '锚点回退被拒绝：当前头 ' + last.seq);
    }
    list.push({ seq, head_hash, at: nowIso() });
    this.anchorHeads.set(agentId, list);
    this.audit.append('NOTARY_ANCHORED', { agent_id: agentId, seq });
    return { ok: true };
  }

  /**
   * 收据见证。同一 request_id 只允许存在一份收据哈希；
   * 双方签名逐步合并（执行方先签，发起方回签）。
   */
  recordReceipt({ requestId, receiptHash, signatures = [] }) {
    if (!requestId || !HASH_RE.test(receiptHash ?? '')) {
      throw new TrustError('E_NOTARY_INVALID', 'recordReceipt 需要 requestId 与 64 位 receiptHash');
    }
    const existing = this.receipts.get(requestId);
    if (existing) {
      if (existing.receipt_hash !== receiptHash) {
        this.audit.append('NOTARY_RECEIPT_CONFLICT', { request_id: requestId });
        throw new TrustError('E_RECEIPT_CONFLICT', '同一请求出现两份不同收据，作恶被检出');
      }
      for (const s of signatures) {
        if (s?.by && s.signature) existing.signatures.set(s.by, s.signature);
      }
      this.audit.append('NOTARY_RECEIPT_MERGED', { request_id: requestId });
      return { ok: true, merged: true };
    }
    const rec = {
      request_id: requestId,
      receipt_hash: receiptHash,
      signatures: new Map(signatures.filter((s) => s?.by && s.signature).map((s) => [s.by, s.signature])),
      at: nowIso()
    };
    this.receipts.set(requestId, rec);
    this.audit.append('NOTARY_RECEIPT_RECORDED', { request_id: requestId });
    return { ok: true };
  }

  receiptOf(requestId) {
    const rec = this.receipts.get(requestId);
    if (!rec) return null;
    return {
      request_id: rec.request_id,
      receipt_hash: rec.receipt_hash,
      signatures: Array.from(rec.signatures.entries()).map(([by, signature]) => ({ by, signature })),
      at: rec.at
    };
  }

  inspect(agentId) {
    return {
      agent: this.agentRegistry.get(agentId) ?? null,
      rule: this.signedRules.get(agentId)?.rule ?? null,
      anchors: (this.anchorHeads.get(agentId) ?? []).slice(),
      receipts: Array.from(this.receipts.values())
        .filter((r) => r.signatures.has(agentId))
        .map((r) => ({ request_id: r.request_id, receipt_hash: r.receipt_hash }))
    };
  }
}
