import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { TrustError } from '../src/errors.js';
import { assertToken, bearerOk } from './auth.js';

/**
 * Gate HTTP 服务（中见 ZhongJian · 统一判定点对外接线口）。
 *
 * 定位（docs/中和架构总设计.md §6 第④步）：
 *  - AOS 侧（Python brain.py）或其他执行体在执行任何动作前，POST /evaluate 问一次判定；
 *  - 判定语义全在 src/gate.js（TrustGate），本文件只做 HTTP 胶水；
 *  - 判定结论带签名（gate 判定的 agent 公钥可验），证据链 checks 全量返回。
 *
 * 端点：
 *  GET  /health    → 存活 + 判定身份（agent_id / owner_principal）
 *  POST /evaluate  → { action, resource, amount, params, delegation_id, credential_compact, counterparty_agent_id }
 *                 → 判定对象（decision / reason / code / approvable / checks / signature）
 */
function json(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new TrustError('E_GATE_INVALID', '请求体不是合法 JSON'));
      }
    });
    req.on('error', () => reject(new TrustError('E_GATE_INVALID', '读取请求体失败')));
  });
}

export function createGateServer({ gate, token }) {
  if (!gate || typeof gate.evaluate !== 'function') {
    throw new TrustError('E_GATE_INVALID', 'createGateServer 需要 TrustGate 实例');
  }
  assertToken(token, 'E_GATE_TOKEN_MISSING');
  return http.createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://localhost').pathname;

      // 除 GET /health 外全部要求 Bearer 令牌（判定接口不能裸奔，否则谁都能当判定预言机）
      const isHealth = path === '/health' && req.method === 'GET';
      if (!isHealth && !bearerOk(req.headers.authorization, token)) {
        return json(res, 401, {
          error: { code: 'E_AUTH_REQUIRED', message: '缺少或错误的 Bearer 令牌' }
        });
      }

      if (isHealth) {
        const agent = gate.agent;
        return json(res, 200, {
          ok: true,
          service: 'trust-gate',
          version: '1.0',
          agent_id: agent.agent_id,
          owner_principal: agent.owner_principal
        });
      }

      if (path === '/evaluate' && req.method === 'POST') {
        const b = await readJson(req);
        const decision = await gate.evaluate({
          action: b.action,
          resource: b.resource,
          amount: b.amount ?? 0,
          params: b.params ?? {},
          delegationId: b.delegation_id ?? null,
          credentialCompact: b.credential_compact ?? null,
          counterpartyAgentId: b.counterparty_agent_id ?? null
        });
        return json(res, 200, decision);
      }

      return json(res, 404, {
        error: { code: 'E_ROUTE_NOT_FOUND', message: 'no route: ' + req.method + ' ' + path }
      });
    } catch (err) {
      if (err instanceof TrustError) {
        return json(res, 400, { error: { code: err.code, message: err.message } });
      }
      return json(res, 500, { error: { code: 'E_INTERNAL', message: String(err?.message ?? err) } });
    }
  });
}

// 直接 `node server/gate-app.js` 启动时监听；被测试 import 时不自动监听。
// 独立启动 = 演示模式：自建一个带锚点与分身的最小终端（生产应嵌入真实终端），
// 环境变量 GATE_TOKEN 必填（至少 8 位），缺失拒绝启动。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const PORT = Number(process.env.PORT || 8789);
  const TOKEN = process.env.GATE_TOKEN;
  if (!TOKEN || TOKEN.length < 8) {
    console.error('拒绝启动：缺少环境变量 GATE_TOKEN（至少 8 位）。');
    console.error('示例：GATE_TOKEN=change-me-please node server/gate-app.js');
    process.exit(1);
  }
  const { TrustLayer, TrustGate } = await import('../src/index.js');
  const trust = new TrustLayer();
  trust.anchors.register({ anchorId: 'anc_standalone', type: 'mobile_realname', subjectRef: 'P_STANDALONE', verified: true });
  trust.agents.create({
    agentId: 'agt_standalone',
    name: '独立判定点',
    ownerPrincipalId: 'P_STANDALONE',
    anchorId: 'anc_standalone'
  });
  const gate = new TrustGate({ trust, agentId: 'agt_standalone' });
  createGateServer({ gate, token: TOKEN }).listen(PORT, () => {
    console.log('trust-gate 已启动: http://localhost:' + PORT + '（演示模式：agt_standalone，无委托时判定为 DENY；鉴权 Bearer 已启用）');
  });
}
