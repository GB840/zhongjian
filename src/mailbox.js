import { TrustError } from './errors.js';
import { nowIso, newId, deepClone } from './util.js';

/**
 * MailboxStore —— 公证处的"邮局"角色（存转发队列 + 在线心跳）。
 *
 * 定位（docs/中和架构总设计.md §5.6 / §6）：
 *  - 终端会关机：发起方把已签名信封投进对方信箱，对方上线后补收（离线唤醒）；
 *  - 平台是邮局不是托管方：只暂存已签名的信封本体，不持私钥、不改内容——
 *    收件方取信后自己做完整验签（五关），假信过不了关；
 *  - 邮件有 TTL：过期即焚（记审计），不无限占用；
 *  - 心跳只记在线状态，不入审计链（高频事件不进哈希链，避免污染证据）。
 */

export const MAIL_KINDS = Object.freeze({
  ENVELOPE: 'envelope',
  RECEIPT: 'receipt'
});

export const DEFAULT_MAIL_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_PRESENCE_TTL_MS = 30 * 1000;

export class MailboxStore {
  /**
   * @param opts.audit        审计链（可空）
   * @param opts.requireAgent (agentId) => 登记记录或抛错（校验收发双方都已登记）
   * @param opts.now          时钟注入（测试用）
   */
  constructor({ audit = null, requireAgent = null, now = () => Date.now() } = {}) {
    this._audit = audit;
    this._requireAgent = requireAgent;
    this._now = now;
    /** agent_id -> Map(message_id -> message)，插入序即队列序 */
    this.queues = new Map();
    /** agent_id -> { agent_id, status, at, expires_at } */
    this.presences = new Map();
  }

  _require(id, field) {
    if (this._requireAgent) this._requireAgent(id);
    else if (!id) throw new TrustError('E_MAIL_INVALID', field + ' 必填');
  }

  /** 投递一封邮件（存转发，不投递内容给任何人——收件人上线自取）。 */
  enqueue({ to, from = null, kind = MAIL_KINDS.ENVELOPE, body, ttlMs = DEFAULT_MAIL_TTL_MS, now = this._now() }) {
    if (!to) throw new TrustError('E_MAIL_INVALID', '收件人 to 必填');
    if (!Object.values(MAIL_KINDS).includes(kind)) {
      throw new TrustError('E_MAIL_INVALID', '未知邮件类型: ' + kind);
    }
    if (!body || typeof body !== 'object') {
      throw new TrustError('E_MAIL_INVALID', '邮件 body 必须是对象');
    }
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new TrustError('E_MAIL_INVALID', 'ttlMs 必须为正数');
    }
    this._require(to, 'to');
    if (from) this._require(from, 'from');

    const msg = {
      message_id: newId('mail'),
      to,
      from,
      kind,
      body: deepClone(body),
      state: 'QUEUED',
      queued_at: new Date(now).toISOString(),
      expires_at: new Date(now + ttlMs).toISOString()
    };
    const q = this.queues.get(to) ?? new Map();
    q.set(msg.message_id, msg);
    this.queues.set(to, q);
    this._audit?.append('NOTARY_MAIL_QUEUED', {
      message_id: msg.message_id,
      to,
      from,
      kind
    });
    return deepClone(msg);
  }

  /** 收件箱：返回未过期的排队邮件；顺手清除过期件（记审计）。 */
  list(agentId, { now = this._now() } = {}) {
    const q = this.queues.get(agentId);
    if (!q || q.size === 0) return [];
    const out = [];
    for (const [id, msg] of q) {
      if (new Date(msg.expires_at).getTime() <= now) {
        q.delete(id);
        this._audit?.append('NOTARY_MAIL_EXPIRED', { message_id: id, to: agentId, from: msg.from });
        continue;
      }
      out.push(deepClone(msg));
    }
    if (q.size === 0) this.queues.delete(agentId);
    return out;
  }

  /** 收件人确认已处理（取走即销）。未知/已取走的 message_id → E_MAIL_NOT_FOUND。 */
  ack(agentId, messageId) {
    const q = this.queues.get(agentId);
    const msg = q?.get(messageId);
    if (!msg) {
      throw new TrustError('E_MAIL_NOT_FOUND', '邮件不存在或已被取走: ' + messageId);
    }
    q.delete(messageId);
    if (q.size === 0) this.queues.delete(agentId);
    this._audit?.append('NOTARY_MAIL_ACKED', { message_id: messageId, to: agentId });
    return { ok: true, message_id: messageId, to: agentId };
  }

  /** 终端心跳：登记在线状态，返回带过期时间的记录。 */
  heartbeat(agentId, { status = 'ONLINE', ttlMs = DEFAULT_PRESENCE_TTL_MS, now = this._now() } = {}) {
    if (!agentId) throw new TrustError('E_MAIL_INVALID', 'agentId 必填');
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new TrustError('E_MAIL_INVALID', 'ttlMs 必须为正数');
    }
    this._require(agentId, 'agentId');
    const rec = {
      agent_id: agentId,
      status,
      at: new Date(now).toISOString(),
      expires_at: new Date(now + ttlMs).toISOString()
    };
    this.presences.set(agentId, rec);
    return deepClone(rec);
  }

  /** 查询在线状态：过了过期时间自动视为 OFFLINE。 */
  presence(agentId, { now = this._now() } = {}) {
    const rec = this.presences.get(agentId);
    if (!rec) {
      return { agent_id: agentId, online: false, status: 'OFFLINE', last_seen: null, expires_at: null };
    }
    const online = new Date(rec.expires_at).getTime() > now && rec.status === 'ONLINE';
    return {
      agent_id: agentId,
      online,
      status: online ? 'ONLINE' : 'OFFLINE',
      last_seen: rec.at,
      expires_at: rec.expires_at
    };
  }

  /** 落盘用快照（Map → 数组对）。恢复后队列顺序保持插入序。 */
  snapshot() {
    return {
      queues: Array.from(this.queues.entries()).map(([agentId, q]) => [
        agentId,
        Array.from(q.values()).map((m) => deepClone(m))
      ]),
      presences: Array.from(this.presences.entries()).map(([id, rec]) => [id, deepClone(rec)])
    };
  }

  restore(snap) {
    this.queues = new Map(
      (snap?.queues ?? []).map(([agentId, msgs]) => [
        agentId,
        new Map((msgs ?? []).map((m) => [m.message_id, deepClone(m)]))
      ])
    );
    this.presences = new Map((snap?.presences ?? []).map(([id, rec]) => [id, deepClone(rec)]));
  }

  /** 队列概况（排障用）。 */
  stats(agentId) {
    const q = this.queues.get(agentId);
    return {
      agent_id: agentId,
      queued: q ? q.size : 0,
      presence: this.presence(agentId)
    };
  }
}
