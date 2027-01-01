import http from 'node:http';
import crypto from 'node:crypto';
import { TrustError } from './errors.js';
import { nowIso } from './util.js';

/**
 * A2A Protocol v1.0 适配层（中见 ZhongJian · 互联层）。
 *
 * 定位（docs/中和架构总设计.md §3 底层互联层 + §6 第③步）：
 *  - 协议不自造：Agent Card / SendMessage / Task 全部对齐 A2A v1.0 规范形状；
 *  - 信任信封作为协议扩展挂在 Message.metadata（A2A 允许自定义键值），
 *    扩展 URI：zhongjian:trust-envelope:1.0，在 Agent Card capabilities.extensions 声明为 required；
 *  - 适配器只做胶水：把 A2A 消息翻成 TerminalAgent 的信封协议，再翻回来。
 *
 * 对照的 A2A v1.0 规范要点（2026-12 核验）：
 *  - Agent Card 挂 /.well-known/agent-card.json，必填 name/description/version/
 *    supportedInterfaces/capabilities/defaultInputModes/defaultOutputModes/skills；
 *  - JSONRPC 绑定：单端点 POST，{"jsonrpc":"2.0","id","method":"SendMessage","params"}；
 *  - Message：role(ROLE_USER|ROLE_AGENT)/messageId/parts/metadata；
 *  - Task：id/contextId/status.state(TASK_STATE_*)/artifacts/metadata；
 *  - 版本协商：请求头 A2A-Version: 1.0；
 *  - 错误：google.rpc.ErrorInfo（reason + domain）放在 error.data 数组。
 */

export const A2A_VERSION = '1.0';
export const EXT_TRUST_ENVELOPE = 'zhongjian:trust-envelope:1.0';

const JSONRPC = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  APP_ERROR: -32000
};

// ────────────────────────── Agent Card ──────────────────────────

/** 把终端内部卡片转成 A2A v1.0 AgentCard。url 是本终端对外可达的 JSONRPC 端点。 */
export function toAgentCard(terminal, { url, description, version = '0.1.0' } = {}) {
  const card = terminal.trust.agents.card(terminal.agentId);
  const caps = Array.isArray(card.capabilities) ? card.capabilities : [];
  const skills = (caps.length ? caps : ['general-assistance']).map((c) => ({
    id: String(c).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'skill',
    name: String(c),
    description: '能力：' + c,
    tags: [String(c)]
  }));
  return {
    name: card.name ?? card.agent_id,
    description: description || card.description || '中见 ZhongJian 终端分身',
    version,
    supportedInterfaces: [
      { url, protocolBinding: 'JSONRPC', protocolVersion: A2A_VERSION }
    ],
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extensions: [
        {
          uri: EXT_TRUST_ENVELOPE,
          description: 'Message.metadata 携带中见信任信封：发起方签名，执行方五关验签（登记/公钥/签名/摘要/规则天花板+披露）',
          required: true
        }
      ]
    },
    defaultInputModes: ['application/json'],
    defaultOutputModes: ['application/json'],
    skills,
    // 中见扩展字段：给发现方提供信任层用的公钥与主体锚点（信封内也会带卡，二者必须一致）。
    zhongjian: {
      agent_id: card.agent_id,
      owner_principal: card.owner_principal,
      anchor_id: card.anchor_id,
      public_key: card.public_key
    }
  };
}

/** 从 A2A 卡提取信任层形状的对手方卡片（可直接用于 registerRemote / verifyAndCountersign）。 */
export function trustCardFromA2a(a2aCard) {
  const z = a2aCard?.zhongjian;
  if (!z?.agent_id || !z?.public_key) {
    throw new TrustError('E_A2A_CARD_INVALID', 'A2A 卡缺少中见扩展字段 zhongjian');
  }
  return {
    agent_id: z.agent_id,
    name: a2aCard.name,
    description: a2aCard.description,
    capabilities: (a2aCard.skills ?? []).map((s) => s.name),
    owner_principal: z.owner_principal,
    anchor_id: z.anchor_id,
    public_key: z.public_key
  };
}

/** 校验 A2A v1.0 必填字段，返回可用的 JSONRPC 端点 URL。 */
export function selectInterface(a2aCard) {
  const required = ['name', 'description', 'version', 'supportedInterfaces', 'capabilities', 'defaultInputModes', 'defaultOutputModes', 'skills'];
  const missing = required.filter((k) => a2aCard?.[k] == null);
  if (missing.length) {
    throw new TrustError('E_A2A_CARD_INVALID', 'A2A 卡缺少必填字段: ' + missing.join(', '));
  }
  const iface = a2aCard.supportedInterfaces.find(
    (i) => i.protocolBinding === 'JSONRPC' && i.protocolVersion === A2A_VERSION
  );
  if (!iface?.url) {
    throw new TrustError('E_A2A_CARD_INVALID', '卡上没有可用的 JSONRPC ' + A2A_VERSION + ' 接口');
  }
  return iface.url;
}

// ────────────────────────── 执行方服务 ──────────────────────────

function rpcError(id, code, message, reason) {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message,
      ...(reason
        ? {
            data: [
              {
                '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                reason,
                domain: 'zhongjian.trust'
              }
            ]
          }
        : {})
    }
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

/**
 * 执行方侧 A2A 服务：把 SendMessage 翻成 信封验签 → 执行 → 收据。
 * notary 可以是 TrustNotary（进程内）或 NotaryClient（HTTP）——
 * 后者会先 pullAgent / pullRule 预热本地缓存，再走同步验签。
 */
export class A2aAgentServer {
  /**
   * @param handler async (payload) => output  收到已验签载荷后的业务执行体
   */
  constructor({ terminal, notary, url, description, handler }) {
    this.terminal = terminal;
    this.notary = notary;
    this.handler = handler ?? (async (payload) => ({ executed: true, params: payload.params ?? null }));
    this.card = toAgentCard(terminal, { url, description });
    this.httpServer = http.createServer((req, res) => {
      this._handle(req, res).catch((err) => {
        this._json(res, 500, rpcError(null, JSONRPC.INTERNAL, String(err?.message ?? err)));
      });
    });
  }

  _json(res, status, payload) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
  }

  async _preheat(agentId) {
    if (typeof this.notary.pullAgent === 'function') {
      await this.notary.pullAgent(agentId);
    }
    if (typeof this.notary.pullRule === 'function') {
      await this.notary.pullRule(agentId);
    }
  }

  async _handle(req, res) {
    const path = new URL(req.url, 'http://localhost').pathname;

    if (req.method === 'GET' && path === '/.well-known/agent-card.json') {
      return this._json(res, 200, this.card);
    }

    if (req.method !== 'POST') {
      return this._json(res, 405, rpcError(null, JSONRPC.INVALID_REQUEST, '仅支持 POST（JSONRPC 绑定）与 GET（Agent Card）'));
    }

    const version = req.headers['a2a-version'];
    if (version !== A2A_VERSION) {
      return this._json(res, 200, rpcError(null, JSONRPC.APP_ERROR, 'A2A-Version 必须为 ' + A2A_VERSION, 'A2A_VERSION_NOT_SUPPORTED'));
    }

    let body;
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch {
      return this._json(res, 200, rpcError(null, JSONRPC.PARSE_ERROR, '请求体不是合法 JSON'));
    }
    const { id, method, params } = body;
    if (method === undefined) {
      return this._json(res, 200, rpcError(id ?? null, JSONRPC.INVALID_REQUEST, '缺少 method'));
    }

    if (method !== 'SendMessage') {
      return this._json(res, 200, rpcError(id ?? null, JSONRPC.METHOD_NOT_FOUND, '未实现的方法: ' + method, 'METHOD_NOT_SUPPORTED'));
    }

    const message = params?.message;
    if (!message?.messageId || !Array.isArray(message.parts) || !message.role) {
      return this._json(res, 200, rpcError(id ?? null, JSONRPC.INVALID_PARAMS, 'message 需要 role/messageId/parts'));
    }
    const envelope = message.metadata?.[EXT_TRUST_ENVELOPE] ?? message.metadata?.zhongjian_envelope;
    if (!envelope) {
      return this._json(res, 200, rpcError(id ?? null, JSONRPC.INVALID_PARAMS, '缺少信任信封（metadata.' + EXT_TRUST_ENVELOPE + '）', 'E_ENVELOPE_MISSING'));
    }

    try {
      await this._preheat(envelope.card?.agent_id);
      const { payload } = this.terminal.verifyEnvelope(envelope);
      const { receipt, receiptHash } = await this.terminal.executeFor(envelope, this.handler);
      const result = {
        task: {
          id: payload.request_id,
          status: { state: 'TASK_STATE_COMPLETED', timestamp: nowIso() },
          artifacts: [
            {
              artifactId: 'receipt-' + payload.request_id,
              name: 'trust-receipt',
              parts: [{ data: receipt }]
            }
          ],
          metadata: {
            receipt_hash: receiptHash,
            executed_by: this.terminal.agentId,
            zhongjian_request_id: payload.request_id
          }
        }
      };
      return this._json(res, 200, { jsonrpc: '2.0', id: id ?? null, result });
    } catch (err) {
      if (err instanceof TrustError) {
        return this._json(res, 200, rpcError(id ?? null, JSONRPC.APP_ERROR, err.code + ': ' + err.message, err.code));
      }
      return this._json(res, 200, rpcError(id ?? null, JSONRPC.INTERNAL, String(err?.message ?? err)));
    }
  }

  listen(port = 0, host = '127.0.0.1') {
    return new Promise((resolve) => {
      this.httpServer.listen(port, host, () => {
        const { port: realPort } = this.httpServer.address();
        const base = 'http://' + host + ':' + realPort;
        // 卡里的自述端点以真实监听地址为准（测试都绑临时端口）。
        this.card.supportedInterfaces[0].url = base + new URL(this.card.supportedInterfaces[0].url).pathname;
        resolve(base);
      });
    });
  }

  async close() {
    await new Promise((resolve) => this.httpServer.close(resolve));
  }
}

// ────────────────────────── 发起方客户端 ──────────────────────────

/**
 * 发起方侧 A2A 客户端：发现卡片 → 发信封 → 验收回签。
 * executeRemote 是"跨终端办一件事"的一体化入口：
 * 本地闸门 + 公证规则天花板 → （真人审批）→ 签名信封过网络 → 对方五关验签执行 →
 * 收据回签进公证处。
 */
export class A2aClient {
  constructor({ terminal, notary }) {
    if (!terminal || !notary) {
      throw new TrustError('E_A2A_INVALID', 'terminal、notary 必填');
    }
    this.terminal = terminal;
    this.notary = notary;
  }

  /** 发现：取 A2A 卡（规范位置 /.well-known/agent-card.json），校验并抽出信任卡与端点。 */
  async fetchCard(baseUrl) {
    const root = String(baseUrl ?? '').replace(/\/+$/, '');
    let card;
    try {
      const res = await fetch(root + '/.well-known/agent-card.json', {
        headers: { 'A2A-Version': A2A_VERSION }
      });
      card = await res.json();
    } catch (err) {
      throw new TrustError('E_A2A_UNREACHABLE', '对手方不可达: ' + root + ' — ' + err.message);
    }
    const endpoint = selectInterface(card);
    const trustCard = trustCardFromA2a(card);
    return { a2aCard: card, endpoint, trustCard };
  }

  /** 发送已构建的信封（低层入口，executeRemote 内部也用它）。 */
  async sendEnvelope({ endpoint, envelope, text }) {
    const body = {
      jsonrpc: '2.0',
      id: 'req-' + crypto.randomUUID(),
      method: 'SendMessage',
      params: {
        message: {
          role: 'ROLE_USER',
          messageId: 'msg-' + crypto.randomUUID(),
          parts: [{ text: text ?? '' }],
          metadata: { [EXT_TRUST_ENVELOPE]: envelope }
        }
      }
    };
    let payload;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'A2A-Version': A2A_VERSION },
        body: JSON.stringify(body)
      });
      payload = await res.json();
    } catch (err) {
      throw new TrustError('E_A2A_UNREACHABLE', '对手方不可达: ' + endpoint + ' — ' + err.message);
    }
    if (payload.error) {
      const reason = payload.error.data?.[0]?.reason ?? 'E_A2A_REMOTE_ERROR';
      throw new TrustError(reason, payload.error.message);
    }
    const task = payload.result?.task;
    if (!task?.id || task.status?.state !== 'TASK_STATE_COMPLETED') {
      throw new TrustError('E_A2A_BAD_RESULT', '对手方未返回完成的任务');
    }
    const receipt = task.artifacts?.[0]?.parts?.[0]?.data;
    const receiptHash = task.metadata?.receipt_hash;
    if (!receipt || !receiptHash) {
      throw new TrustError('E_A2A_BAD_RESULT', '任务结果缺少信任收据');
    }
    return { task, receipt, receiptHash };
  }

  /**
   * 一体化入口：跨终端办一件事。
   * @param opts.autoApprove 需真人审批时是否当场由本终端主人审批（默认 true；
   *        false 时抛 E_APPROVAL_REQUIRED，由上层把审批交给真人在环 UI）
   */
  async executeRemote({
    endpoint,
    executorCard,
    action,
    resource,
    amount = 0,
    params = {},
    delegationId,
    credentialCompact = null,
    autoApprove = true,
    text
  }) {
    const { request, ruleOverride } = this.terminal.initiate({
      executorCard,
      action,
      resource,
      amount,
      params,
      delegationId,
      credentialCompact
    });
    if (ruleOverride) {
      throw new TrustError('E_RULE_CEILING', ruleOverride + '（公证规则硬拒绝，请求未发出）');
    }
    if (request.status === 'DENIED') {
      throw new TrustError('E_REQUEST_DENIED', '本地闸门拒绝该请求: ' + (request.decision?.reason ?? ''));
    }
    if (request.status === 'PENDING_APPROVAL') {
      if (!autoApprove) {
        throw new TrustError('E_APPROVAL_REQUIRED', '该请求需要真人审批: ' + request.request_id);
      }
      this.terminal.approve(request.request_id, { note: 'A2A executeRemote 审批' });
    }
    const envelope = this.terminal.buildEnvelope(request);
    const { task, receipt, receiptHash } = await this.sendEnvelope({ endpoint, envelope, text });

    // 发起方侧收据验签需要公证处存证 → 先预热缓存（HTTP 公证处时），再回签。
    if (typeof this.notary.pullReceipt === 'function') {
      await this.notary.pullReceipt(request.request_id);
    }
    const countersig = await this.terminal.verifyAndCountersign({ receipt, receiptHash, executorCard });
    return { request, task, receipt, receiptHash, countersig };
  }
}
