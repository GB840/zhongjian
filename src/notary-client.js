import crypto from 'node:crypto';
import { TrustError } from './errors.js';
import { canonicalJson } from './util.js';

/**
 * NotaryClient —— TrustNotary 的 HTTP 客户端，与 TrustNotary 接口形状一致，
 * 可直接塞给 TerminalAgent（进程内对象 / 网络客户端可切换，见 docs/中和架构总设计.md §5.6、§6）。
 *
 * 设计约定：
 *  - 所有写操作（登记 / 签规则 / 锚定 / 收据）走 HTTP：公证处是唯一事实源，
 *    任何冲突（异钥登记 / 锚点冲突 / 收据冲突）由公证处当场返回错误码；
 *  - 读操作走本地缓存：TerminalAgent 的 verifyEnvelope / verifyAndCountersign 是同步代码，
 *    跨终端前先 pullAgent / pullReceipt 预热缓存，再同步读取；
 *  - 规则验签在终端本地完成（公钥来自 /health 下发），不信任服务器"对自己签名的自述"。
 */
export class NotaryClient {
  constructor({ baseUrl, token = null }) {
    this.baseUrl = String(baseUrl ?? '').replace(/\/+$/, '');
    if (!this.baseUrl) {
      throw new TrustError('E_NOTARY_INVALID', 'NotaryClient 需要 baseUrl');
    }
    /** 节点令牌（Bearer）。服务端启用鉴权后必填（取自 NOTARY_TOKEN）。 */
    this.token = token;
    this.publicJwk = null;
    /** agent_id -> 登记记录（本地缓存，registerAgent / pullAgent 时刷新） */
    this.agentRegistry = new Map();
    /** request_id -> { request_id, receipt_hash, signatures: Map, at }（本地缓存） */
    this.receipts = new Map();
    /** agent_id -> { rule, signature }（本地缓存） */
    this._rules = new Map();
  }

  /** 握手：拿公证处公钥。后续规则验签全在本地做。 */
  async init() {
    const body = await this._get('/health');
    if (!body?.ok || !body.public_jwk) {
      throw new TrustError('E_NOTARY_OFFLINE', '公证处健康检查失败: ' + this.baseUrl);
    }
    this.publicJwk = body.public_jwk;
    return body;
  }

  // ── 写操作：全部经 HTTP，公证处为唯一事实源 ──

  async registerAgent({ agentId, ownerPrincipal = null, publicKey }) {
    const rec = await this._post('/agents', {
      agent_id: agentId,
      owner_principal: ownerPrincipal,
      public_key: publicKey
    });
    this.agentRegistry.set(rec.agent_id, rec);
    return rec;
  }

  async issueRule(rule) {
    const signed = await this._post('/rules/issue', rule);
    this._rules.set(signed.rule.agent_id, signed);
    return signed;
  }

  async anchor(agentId, { seq, head_hash }) {
    return this._post('/anchors', { agent_id: agentId, seq, head_hash });
  }

  async recordReceipt({ requestId, receiptHash, signatures = [] }) {
    const result = await this._post('/receipts', {
      request_id: requestId,
      receipt_hash: receiptHash,
      signatures
    });
    if (result.record) this._cacheReceipt(result.record);
    return { ok: true, merged: result.merged === true };
  }

  // ── 读操作：预热缓存，供同步代码使用 ──

  /** 拉取对手方登记记录（未登记会抛 E_NOTARY_AGENT_UNKNOWN）。 */
  async pullAgent(agentId) {
    const rec = await this._get('/agents/' + encodeURIComponent(agentId));
    this.agentRegistry.set(rec.agent_id, rec);
    return rec;
  }

  /**
   * 拉取对手方公证规则（签名信封）。拉取后立即在本地验签——
   * 执行方不信任网络传输中未经核验的规则；验签失败视为公证处被冒充。
   * 无规则时返回 null 并清除本地缓存。
   */
  async pullRule(agentId) {
    const signed = await this._get('/rules/' + encodeURIComponent(agentId));
    if (signed?.rule) {
      const checked = this.verifyRule(signed);
      if (!checked.ok) {
        throw new TrustError('E_RULE_SIGNATURE', '公证规则验签失败: ' + checked.reason);
      }
      this._rules.set(signed.rule.agent_id, signed);
      return signed;
    }
    this._rules.delete(agentId);
    return null;
  }

  async pullReceipt(requestId) {
    const { record } = await this._get('/receipts/' + encodeURIComponent(requestId));
    if (record) this._cacheReceipt(record);
    return record ?? null;
  }

  async inspect(agentId) {
    return this._get('/inspect/' + encodeURIComponent(agentId));
  }

  // ── 邮局：离线信箱 + 在线心跳（HTTP 版，与 TrustNotary 同形状） ──

  async enqueueMail({ to, from = null, kind = 'envelope', body, ttlMs = undefined }) {
    return this._post('/mailbox/' + encodeURIComponent(to), {
      from,
      kind,
      body,
      ttl_ms: ttlMs
    });
  }

  async listMail(agentId) {
    const { messages } = await this._get('/mailbox/' + encodeURIComponent(agentId));
    return Array.isArray(messages) ? messages : [];
  }

  async ackMail(agentId, messageId) {
    return this._post('/mailbox/' + encodeURIComponent(agentId) + '/ack', {
      message_id: messageId
    });
  }

  async heartbeat(agentId, { status = 'ONLINE', ttlMs = undefined } = {}) {
    return this._post('/presence/' + encodeURIComponent(agentId), {
      status,
      ttl_ms: ttlMs
    });
  }

  async presenceOf(agentId) {
    return this._get('/presence/' + encodeURIComponent(agentId));
  }

  // ── 与 TrustNotary 同形状的同步读（走缓存） ──

  ruleOf(agentId) {
    return this._rules.get(agentId) ?? null;
  }

  /** 规则验签在本地做：不信服务器对自己签名的自述。 */
  verifyRule(signed) {
    if (!this.publicJwk) {
      throw new TrustError('E_NOTARY_OFFLINE', '先调用 init() 获取公证处公钥');
    }
    if (!signed || !signed.rule || !signed.signature) {
      return { ok: false, reason: '缺少规则或签名' };
    }
    const key = crypto.createPublicKey({ key: this.publicJwk, format: 'jwk' });
    const ok = crypto.verify(
      null,
      Buffer.from(canonicalJson(signed.rule), 'utf8'),
      key,
      Buffer.from(signed.signature, 'base64')
    );
    return ok ? { ok: true, rule: signed.rule } : { ok: false, reason: '规则签名无效' };
  }

  _cacheReceipt(rec) {
    this.receipts.set(rec.request_id, {
      request_id: rec.request_id,
      receipt_hash: rec.receipt_hash,
      signatures: new Map((rec.signatures ?? []).map((s) => [s.by, s.signature])),
      at: rec.at
    });
  }

  async _get(path) {
    return this._request('GET', path);
  }

  async _post(path, body) {
    return this._request('POST', path, body);
  }

  async _request(method, path, body) {
    let res;
    const headers = {};
    if (body) headers['Content-Type'] = 'application/json';
    if (this.token) headers.Authorization = 'Bearer ' + this.token;
    try {
      res = await fetch(this.baseUrl + path, {
        method,
        headers: Object.keys(headers).length ? headers : undefined,
        body: body ? JSON.stringify(body) : undefined
      });
    } catch (err) {
      throw new TrustError(
        'E_NOTARY_UNREACHABLE',
        '公证处不可达: ' + this.baseUrl + path + ' — ' + err.message
      );
    }
    const payload = await res.json().catch(() => null);
    if (!res.ok) {
      const e = payload?.error ?? {};
      throw new TrustError(e.code ?? 'E_NOTARY_HTTP_' + res.status, e.message ?? 'HTTP ' + res.status);
    }
    return payload;
  }
}
