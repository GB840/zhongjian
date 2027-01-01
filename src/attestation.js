import { TrustError } from './errors.js';
import { b64u, canonicalJson, unb64u, nowIso, newId, sha256 } from './util.js';

/**
 * AttestationRegistry —— 可验证存证凭证（"验收/结算结论做成可带走的签名凭证"）。
 *
 * 定位（docs/中和架构总设计.md §5.7 / 竞品调研后定的 P16 主攻方向）：
 *  - SoK (arXiv 2610.01756) 指出全行业 P9a 收据健全性 / P9b 完整性 / P16 证据可验证性
 *    "完全支持" = 0：recorded approval ≠ third-party verifiable。
 *  - 本模块把 escrow 终态（RELEASED/REFUNDED）+ 交付物哈希 + 验收规则摘要 + 仲裁记录
 *    打包成一份**可带走、离线可验、双签背书**的凭证：
 *    换平台、换中继、甚至没有平台在线时，任何第三方拿公钥就能验。
 *  - 合规对应（国内）：对齐《智能体支付应用自律公约》第十八条
 *    "关键交易节点的可信存证机制——可验证、可追溯、不可篡改的证据链"。
 *
 * 防篡改模型（与 credentials.js 的单签 VC 不同）：
 *  - 完整性**不靠平台外层签名**，靠 core（核心载荷）哈希 + 交易双方各自私钥签名：
 *    篡改 core 任何字段 → core_hash 对不上 → 拒；
 *    篡改 core_hash → 双签对不上 → 拒；缺任一签 → 拒。
 *  - 私钥不出终端：每侧在各自终端对 coreHash 签名后回传，签名方就是证据方。
 *  - 交付物绑定：凭证带 deliverable.artifact_hash（SoK Gap 2 的 content addressing）；
 *    verify 时可传入 artifact 重算哈希比对——"验收结论与交付物不可分离"。
 */
export const ATTESTABLE_OUTCOMES = Object.freeze(['RELEASED', 'REFUNDED']);

export class AttestationRegistry {
  constructor({ escrow, agents, audit } = {}) {
    if (!escrow || !agents || !audit) {
      throw new TrustError('E_ATTEST_INVALID', 'escrow、agents、audit 必填（复用信任层原语，不自造）');
    }
    this.escrow = escrow;
    this.agents = agents;
    this.audit = audit;
    /** task_id -> { compact, payload, header } 已签发凭证（不可变：重复签发由服务层拒绝） */
    this.issued = new Map();
  }

  // ── 三步签发：coreOf → signCore（双侧）→ assemble ──

  /** 第一步：从终态任务生成核心载荷（双方各自可重算的规范对象）。 */
  coreOf(taskId) {
    const task = this.escrow.require(taskId);
    if (!ATTESTABLE_OUTCOMES.includes(task.status)) {
      throw new TrustError(
        'E_ATTEST_STATE',
        '只有终态任务（RELEASED/REFUNDED）可签发存证凭证，当前: ' + task.status
      );
    }
    const core = {
      type: 'EscrowAttestation',
      vc: '1.0',
      task: {
        task_id: task.task_id,
        title: task.title,
        client_agent: task.client_agent,
        provider_agent: task.provider_agent,
        client_principal: task.client_principal,
        provider_principal: task.provider_principal,
        amount: task.amount,
        currency: task.currency
      },
      outcome: task.status,
      settlement: {
        amount: task.settlement.amount,
        payee: task.settlement.payee,
        method: task.settlement.method,
        receipt_ref: task.settlement.receipt_ref,
        settled_at: task.settlement.settled_at
      },
      deliverable: task.delivery
        ? { artifact_hash: task.delivery.artifact_hash, delivered_at: task.delivery.delivered_at, note: task.delivery.note }
        : null,
      // 验收规则摘要（declared predicate 语义）：契约在单成立时冻结，凭证只带 digest
      acceptance_digest: task.acceptance ? sha256(canonicalJson(task.acceptance)) : null,
      arbitration: task.arbitration
        ? { decision: task.arbitration.decision, arbiter_id: task.arbitration.arbiter_id, rationale: task.arbitration.rationale, amount: task.arbitration.amount }
        : null,
      issued_at: nowIso()
    };
    return { core, coreHash: sha256(canonicalJson(core)) };
  }

  /** 第二步：一侧终端用自己的私钥对 coreHash 签名（私钥不出终端）。 */
  signCore(coreHash, agentId) {
    this.agents.require(agentId);
    const signature = Buffer.from(this.agents.sign(agentId, coreHash)).toString('base64');
    return { by: agentId, signature };
  }

  /** 第三步：收齐双方签名，组装成可带走的凭证文档。 */
  assemble(core, signatures) {
    // 一单一份凭证：同单重复签发等于制造第二份「真相」，在留痕之前就拒绝
    if (this.issued.has(core.task.task_id)) {
      throw new TrustError('E_ATTEST_DUPLICATE', '该交易已签发过凭证: ' + this.issued.get(core.task.task_id).payload.id);
    }
    const coreHash = sha256(canonicalJson(core));
    if (!Array.isArray(signatures) || signatures.length !== 2) {
      throw new TrustError('E_ATTEST_SIGNATURE', '存证凭证必须恰好两份签名（客户侧 + 承接侧）');
    }
    const parties = [core.task.client_agent, core.task.provider_agent];
    for (const party of parties) {
      const sig = signatures.find((s) => s?.by === party);
      if (!sig) {
        throw new TrustError('E_ATTEST_SIGNATURE', '缺少交易方签名: ' + party);
      }
      const ok = this.agents.verifyWith(party, coreHash, Buffer.from(sig.signature, 'base64'));
      if (!ok) {
        throw new TrustError('E_ATTEST_SIGNATURE', party + ' 的签名无效');
      }
    }
    if (new Set(signatures.map((s) => s.by)).size !== 2) {
      throw new TrustError('E_ATTEST_SIGNATURE', '签名方重复');
    }
    const header = { alg: 'Ed25519', typ: 'ATTESTATION', vc: '1.0', sigs: 2 };
    const payload = {
      '@context': 'https://mcode.local/trust/v1',
      id: 'urn:att:' + newId('att'),
      issuanceDate: nowIso(),
      core,
      core_hash: coreHash,
      signatures
    };
    const compact = b64u(canonicalJson(header)) + '.' + b64u(canonicalJson(payload));
    // 先登记、后留痕：审计钩子在 append 时同步落盘，登记必须发生在那之前，
    // 否则落盘的永远是「凭证签发前」的空登记簿。
    const result = { compact, payload, header };
    this.issued.set(core.task.task_id, result);
    this.audit.append('ATTESTATION_ISSUED', {
      attestation_id: payload.id,
      task_id: core.task.task_id,
      outcome: core.outcome,
      core_hash: coreHash,
      signers: parties
    });
    return result;
  }

  /** 一步签发（双方私钥都在本实例时可用；跨终端请走三步）。 */
  issue(taskId) {
    const { core } = this.coreOf(taskId);
    const signatures = [
      this.signCore(sha256(canonicalJson(core)), core.task.client_agent),
      this.signCore(sha256(canonicalJson(core)), core.task.provider_agent)
    ];
    return this.assemble(core, signatures);
  }

  // ── 落盘 ──

  snapshot() {
    return [...this.issued.values()];
  }

  /** 恢复：不写审计（历史事件已在恢复的链里）。恢复后由调用方整批验签自校验。 */
  restore(items = []) {
    if (!Array.isArray(items)) {
      throw new TrustError('E_ATTEST_INVALID', '恢复的凭证快照必须是数组');
    }
    for (const att of items) {
      const taskId = att?.payload?.core?.task?.task_id;
      if (!taskId || !att.compact) {
        throw new TrustError('E_ATTEST_INVALID', '恢复的凭证缺 task_id 或 compact');
      }
      this.issued.set(taskId, att);
    }
    return this;
  }

  // ── 离线验证（任何第三方，零平台依赖） ──

  /**
   * 验证一份存证凭证。
   * @param {string} compact  凭证（header.payload 两段）
   * @param {object} opts
   *   - agentRegistry: 验签公钥来源（与签发方同库或从公证处/登记簿拉取）
   *   - artifact: 可选，传入交付物原文以重算哈希比对（content addressing 复验）
   */
  verify(compact, { agentRegistry = this.agents, artifact = undefined } = {}) {
    if (typeof compact !== 'string') {
      return { ok: false, reason: '凭证格式错误' };
    }
    const parts = compact.split('.');
    if (parts.length !== 2) {
      return { ok: false, reason: '凭证格式错误（应为 header.payload 两段）' };
    }
    let payload;
    try {
      payload = JSON.parse(unb64u(parts[1]).toString('utf8'));
    } catch {
      return { ok: false, reason: '凭证载荷无法解析' };
    }
    const { core, core_hash: coreHash, signatures } = payload ?? {};
    if (!core || !coreHash || !Array.isArray(signatures)) {
      return { ok: false, reason: '凭证缺少核心载荷/哈希/签名' };
    }
    // 1) core 完整性：重算哈希比对
    const recomputed = sha256(canonicalJson(core));
    if (recomputed !== coreHash) {
      return { ok: false, reason: '核心载荷被篡改（core_hash 不匹配）' };
    }
    // 2) 双签：恰好两份、身份对应交易双方、各自验签
    if (signatures.length !== 2) {
      return { ok: false, reason: '签名数量不是两份' };
    }
    const parties = [core.task.client_agent, core.task.provider_agent];
    for (const party of parties) {
      const sig = signatures.find((s) => s?.by === party);
      if (!sig) {
        return { ok: false, reason: '缺少交易方签名: ' + party };
      }
      let ok = false;
      try {
        ok = agentRegistry.verifyWith(party, coreHash, Buffer.from(sig.signature, 'base64'));
      } catch {
        ok = false;
      }
      if (!ok) {
        return { ok: false, reason: party + ' 的签名无效' };
      }
    }
    // 3) 结论合法性
    if (!ATTESTABLE_OUTCOMES.includes(core.outcome)) {
      return { ok: false, reason: '非法结论: ' + core.outcome };
    }
    if (!core.settlement || !Number.isFinite(core.settlement.amount) || core.settlement.amount <= 0) {
      return { ok: false, reason: '结算信息缺失或非法' };
    }
    // 4) 交付物复验（content addressing）：传入 artifact 原文则重算哈希比对
    if (artifact !== undefined) {
      if (!core.deliverable?.artifact_hash) {
        return { ok: false, reason: '凭证未绑定交付物，无法复验' };
      }
      const artifactHash = sha256(canonicalJson(artifact));
      if (artifactHash !== core.deliverable.artifact_hash) {
        return { ok: false, reason: '交付物复验失败（artifact_hash 不匹配）', artifact_hash: artifactHash };
      }
    }
    return { ok: true, payload };
  }
}
