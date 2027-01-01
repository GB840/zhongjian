import { TrustError } from './errors.js';
import { b64u, canonicalJson, unb64u, nowIso, addDays, newId } from './util.js';

/**
 * VC-lite：可验证凭证的最小实现。
 * 形状对齐 W3C VC 的核心字段（issuer/subject/issuanceDate/expirationDate/claims），
 * 证明形式用 JWS 风格的 Ed25519 签名，字段与 A2A 的 Agent Card 可互转。
 *
 * 最小实现的取舍：凭证由 agent 自签，但绑定到已核验的身份锚点；
 * 生产环境应改为"由锚点核验方/机构持私钥签发"，验证逻辑不变。
 */
export function issueCredential(agentRegistry, agentId, { anchor, expiresInDays = 365, claims = {} } = {}) {
  const agent = agentRegistry.require(agentId);
  if (!anchor || !anchor.verified) {
    throw new TrustError('E_ANCHOR_UNVERIFIED', '签发凭证前身份锚点必须已核验');
  }
  if (anchor.anchor_id !== agent.anchor_id) {
    throw new TrustError('E_ANCHOR_MISMATCH', '凭证锚点与 agent 绑定的锚点不一致');
  }
  const header = { alg: 'Ed25519', typ: 'JWT', vc: '1.0' };
  const payload = {
    '@context': 'https://mcode.local/trust/v1',
    type: 'AgentCredential',
    id: 'urn:cred:' + newId('c'),
    issuer: 'anchor:' + anchor.anchor_id,
    issuanceDate: nowIso(),
    expirationDate: addDays(nowIso(), expiresInDays),
    subject: {
      id: 'agent:' + agent.agent_id,
      agent_id: agent.agent_id,
      owner_principal: agent.owner_principal
    },
    anchor: {
      type: anchor.type,
      ref: anchor.anchor_id,
      verified_at: anchor.verified_at,
      provider: anchor.provider
    },
    claims: {
      no_impersonation: true,
      disclosure_required: true,
      ...claims
    }
  };
  const signingInput = b64u(canonicalJson(header)) + '.' + b64u(canonicalJson(payload));
  const signature = agentRegistry.sign(agent.agent_id, signingInput);
  return { compact: signingInput + '.' + b64u(signature), payload, header };
}

export function verifyCredential(compact, { agentRegistry, anchorRegistry }) {
  if (typeof compact !== 'string') {
    return { ok: false, reason: '凭证格式错误' };
  }
  const parts = compact.split('.');
  if (parts.length !== 3) {
    return { ok: false, reason: '凭证格式错误' };
  }
  const [headerPart, payloadPart, signaturePart] = parts;
  let payload;
  try {
    payload = JSON.parse(unb64u(payloadPart).toString('utf8'));
  } catch {
    return { ok: false, reason: '凭证载荷无法解析' };
  }
  const agentId = payload?.subject?.agent_id;
  const agent = agentRegistry.get(agentId);
  if (!agent) {
    return { ok: false, reason: '凭证对应的 agent 不存在' };
  }
  let signatureOk = false;
  try {
    signatureOk = agentRegistry.verifyWith(agentId, headerPart + '.' + payloadPart, unb64u(signaturePart));
  } catch {
    signatureOk = false;
  }
  if (!signatureOk) {
    return { ok: false, reason: '签名校验失败' };
  }
  if (!payload.expirationDate || new Date(payload.expirationDate).getTime() < Date.now()) {
    return { ok: false, reason: '凭证已过期' };
  }
  const anchor = anchorRegistry.get(payload?.anchor?.ref);
  if (!anchor) {
    return { ok: false, reason: '身份锚点不存在' };
  }
  if (!anchor.verified) {
    return { ok: false, reason: '身份锚点未通过核验' };
  }
  if (anchor.anchor_id !== agent.anchor_id) {
    return { ok: false, reason: '身份锚点与 agent 不匹配' };
  }
  if (payload.claims?.no_impersonation !== true) {
    return { ok: false, reason: '凭证缺少禁止冒充声明' };
  }
  return { ok: true, payload, agent, anchor };
}
