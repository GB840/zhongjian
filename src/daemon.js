import { TrustError } from './errors.js';
import { MAIL_KINDS, DEFAULT_PRESENCE_TTL_MS } from './mailbox.js';

/** 内部标记：可重试的失败（业务执行错、公证处没连上），邮件留在信箱下一次再取。 */
class DeferredError extends Error {}

/**
 * TerminalDaemon —— 用户终端侧常驻服务（"分身一直在线"）。
 *
 * 解决的问题（docs/中和架构总设计.md §5.6 / §6 产品缺口）：
 *  - 分身的终端会关机：发起方把信封投进对手方在公证处的信箱（存转发），
 *    对方开机后 daemon 补收 → 验签 → 执行 → 回执投回发起方信箱 → 发起方开机回签。
 *    整条"办事"链路两端都可以离线，不要求同时在线。
 *  - 在线状态：心跳登记到公证处（presence），过期自动 OFFLINE。
 *
 * 投递语义：信封送达按"至少一次"处理（执行成功但回执未投出时会被重发）——
 * 业务 handler 应当幂等。毒邮件（验签失败等 TrustError）当场拒收并留审计证据，不重试。
 *
 * 私钥始终在终端：daemon 只调用本终端 TerminalAgent，公证处只看到已签信封。
 */
export class TerminalDaemon {
  /**
   * @param opts.terminal        本终端 TerminalAgent
   * @param opts.notary          TrustNotary（进程内）或 NotaryClient（HTTP）
   * @param opts.handler         async (payload) => output  收到已验签载荷后执行业务
   * @param opts.pollIntervalMs  轮询间隔（默认 300ms）
   * @param opts.presenceTtlMs   心跳有效期（默认 30s）
   */
  constructor({ terminal, notary, handler, pollIntervalMs = 300, presenceTtlMs = DEFAULT_PRESENCE_TTL_MS } = {}) {
    if (!terminal || !notary) {
      throw new TrustError('E_DAEMON_INVALID', 'terminal、notary 必填');
    }
    this.terminal = terminal;
    this.notary = notary;
    this.handler = handler ?? (async (payload) => ({ executed: true, params: payload.params ?? null }));
    this.pollIntervalMs = pollIntervalMs;
    this.presenceTtlMs = presenceTtlMs;
    this.counters = { processed: 0, rejected: 0, deferred: 0, countersigned: 0 };
    this._timer = null;
    this._busy = false;
    this._running = false;
  }

  get running() {
    return this._running;
  }

  /** 上线：心跳 + 立刻补收一次，之后按间隔轮询。 */
  async start() {
    if (this._running) return this;
    this._running = true;
    await this.tick();
    this._timer = setInterval(() => {
      this.tick().catch(() => {});
    }, this.pollIntervalMs);
    this._timer.unref?.();
    return this;
  }

  /** 下线（终端关机）。presence 到期后公证处自动显示 OFFLINE。 */
  async stop() {
    this._running = false;
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    return this;
  }

  /** 发起方：把已签名信封投进对手方信箱——对方离线也能送达。 */
  async deposit({ to, envelope, text = null, ttlMs = undefined }) {
    return this.notary.enqueueMail({
      to,
      from: this.terminal.agentId,
      kind: MAIL_KINDS.ENVELOPE,
      body: { envelope, text },
      ttlMs
    });
  }

  /** 一个完整周期：心跳 → 取信 → 逐封处理（ack 的才销件）。 */
  async tick() {
    if (this._busy) return { skipped: true };
    this._busy = true;
    try {
      await this._safeHeartbeat();
      let messages;
      try {
        messages = await this.notary.listMail(this.terminal.agentId);
      } catch {
        return { processed: 0, offline: true };
      }
      let processed = 0;
      for (const mail of messages) {
        const outcome = await this._process(mail);
        if (outcome === 'acked') {
          try {
            await this.notary.ackMail(this.terminal.agentId, mail.message_id);
          } catch {
            // ack 失败：邮件下次还会回来，按至少一次语义重试
          }
          processed += 1;
        }
      }
      return { processed };
    } finally {
      this._busy = false;
    }
  }

  async _process(mail) {
    try {
      if (mail.kind === MAIL_KINDS.ENVELOPE) {
        return await this._handleEnvelope(mail);
      }
      if (mail.kind === MAIL_KINDS.RECEIPT) {
        return await this._handleReceipt(mail);
      }
      this._reject(mail, 'E_MAIL_INVALID', '未知邮件类型: ' + mail.kind);
      return 'acked';
    } catch (err) {
      if (err instanceof DeferredError) {
        this.counters.deferred += 1;
        this._audit('MAIL_DEFERRED', { message_id: mail.message_id, reason: err.message });
        return 'deferred';
      }
      if (err instanceof TrustError && err.code !== 'E_NOTARY_UNREACHABLE') {
        this._reject(mail, err.code, err.message);
        return 'acked';
      }
      // 公证处没连上等临时故障：留在信箱下次重试
      this.counters.deferred += 1;
      this._audit('MAIL_DEFERRED', { message_id: mail.message_id, reason: String(err?.message ?? err) });
      return 'deferred';
    }
  }

  /** 收到办事请求信：验签（五关）→ 执行业务 → 签收据 → 回执投回发起方信箱。 */
  async _handleEnvelope(mail) {
    const envelope = mail.body?.envelope;
    if (!envelope) throw new TrustError('E_MAIL_INVALID', '信封邮件缺少 envelope');
    const senderId = envelope.card?.agent_id;
    await this._preheat(senderId);
    const { payload } = this.terminal.verifyEnvelope(envelope);

    let result;
    try {
      result = await this.terminal.executeFor(envelope, this.handler);
    } catch (err) {
      if (err instanceof TrustError && /^E_(ENVELOPE|DISCLOSURE)_/.test(err.code)) throw err;
      throw new DeferredError('执行失败: ' + (err?.message ?? err));
    }

    await this.notary.enqueueMail({
      to: senderId,
      from: this.terminal.agentId,
      kind: MAIL_KINDS.RECEIPT,
      body: {
        request_id: payload.request_id,
        receipt: result.receipt,
        receipt_hash: result.receiptHash,
        executed_by: this.terminal.agentId,
        card: this.terminal.trust.agents.card(this.terminal.agentId)
      }
    });
    this.counters.processed += 1;
    this._audit('MAIL_PROCESSED', {
      message_id: mail.message_id,
      request_id: payload.request_id,
      receipt_hash: result.receiptHash
    });
    return 'acked';
  }

  /** 收到回执信：核对执行方卡片公钥（对登记簿）→ 验签收据 → 回签。 */
  async _handleReceipt(mail) {
    const b = mail.body ?? {};
    const card = b.card;
    if (!b.request_id || !b.receipt || !b.receipt_hash || !card?.agent_id || !card?.public_key) {
      throw new TrustError('E_MAIL_INVALID', '回执邮件字段不全');
    }
    await this._preheat(card.agent_id);
    const registered = this.notary.agentRegistry?.get?.(card.agent_id);
    if (!registered) {
      throw new TrustError('E_MAIL_CARD_UNKNOWN', '回执执行方未登记: ' + card.agent_id);
    }
    if (JSON.stringify(registered.public_key) !== JSON.stringify(card.public_key)) {
      throw new TrustError('E_MAIL_CARD_MISMATCH', '回执卡片公钥与登记簿不符（冒名回执）');
    }
    if (typeof this.notary.pullReceipt === 'function') {
      await this.notary.pullReceipt(b.request_id);
    }
    await this.terminal.verifyAndCountersign({
      receipt: b.receipt,
      receiptHash: b.receipt_hash,
      executorCard: card
    });
    this.counters.countersigned += 1;
    this._audit('MAIL_RECEIPT_COUNTERSIGNED', {
      message_id: mail.message_id,
      request_id: b.request_id
    });
    return 'acked';
  }

  async _preheat(agentId) {
    if (!agentId) return;
    if (typeof this.notary.pullAgent === 'function') await this.notary.pullAgent(agentId);
    if (typeof this.notary.pullRule === 'function') await this.notary.pullRule(agentId);
  }

  async _safeHeartbeat() {
    try {
      await this.notary.heartbeat(this.terminal.agentId, { ttlMs: this.presenceTtlMs });
    } catch {
      // 心跳失败不阻断收信
    }
  }

  _reject(mail, code, reason) {
    this.counters.rejected += 1;
    this._audit('MAIL_REJECTED', { message_id: mail.message_id, code, reason });
  }

  _audit(type, payload) {
    try {
      this.terminal.trust.audit.append(type, payload);
    } catch {
      // 审计链异常不阻断主流程
    }
  }
}
