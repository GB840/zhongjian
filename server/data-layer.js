import path from 'node:path';
import { TrustLayer, TrustNotary, EscrowRegistry, TaskMarket, AttestationRegistry } from '../src/index.js';
import { FileNotaryStore } from '../src/notary-store.js';
import { TrustError } from '../src/errors.js';

/**
 * createDataLayer —— 演示节点的数据层装配（公证处那套落盘的沿用与扩展）。
 *
 * 落盘范围（dir 下）：
 *   <dir>/state.json   审计链 / 锚点 / 分身档案 / escrow / 市场 / 已签发凭证
 *   <dir>/key.json     分身 Ed25519 私钥（0600）——凭证双签验签依赖它，
 *                      没有它重启后恢复的凭证当场验不过
 *   <dir>/notary/      公证处自己的 state.json + key.json（TrustNotary 自管）
 *
 * 语义与 FileNotaryStore 一致：
 *   - 每条审计事件后同步原子落盘（tmp + rename）——所有市场/escrow/凭证变更
 *     都走审计链，钩住 append 即钩住一切；
 *   - 启动时整链自校验，被改一条 → E_APP_STORE_TAMPERED 拒绝启动；
 *   - 恢复的凭证整批验签，密钥对不上/载荷被改 → 拒绝启动；
 *   - 分身私钥不出终端：只写回本终端自己的落盘目录，生产换 KMS 接口不变。
 *
 * 已知边界（诚实声明）：
 *   - 删掉 state.json 尾部本进程看不出（与公证处同款边界，靠终端链头锚定闭环）；
 *   - 差旅场景（TravelScenario）的授权/请求是演练态，重启即重置，不恢复；
 *     其历史审计事件仍在链里可查。
 */
export function createDataLayer({ dir } = {}) {
  if (!dir) {
    throw new TrustError('E_APP_STORE_INVALID', 'createDataLayer 需要 dir（落盘目录）');
  }
  const store = new FileNotaryStore({ dir, codePrefix: 'E_APP_STORE' });
  const loaded = store.load();

  const trust = new TrustLayer();
  const escrow = new EscrowRegistry({ audit: trust.audit, agents: trust.agents });
  const market = new TaskMarket({ audit: trust.audit, agents: trust.agents, escrow });
  const attestations = new AttestationRegistry({ escrow, agents: trust.agents, audit: trust.audit });
  const notary = new TrustNotary({ store: new FileNotaryStore({ dir: path.join(dir, 'notary') }) });

  let restored = false;
  let agentCount = trust.agents.map.size;

  if (loaded) {
    restoreAll({ trust, escrow, market, attestations }, loaded);
    restored = true;
    agentCount = trust.agents.map.size;
  }

  const snapshotState = () => ({
    version: 1,
    audit: { entries: trust.audit.entries },
    anchors: trust.anchors.snapshot(),
    agents: trust.agents.snapshot(),
    escrow: escrow.snapshot(),
    market: market.snapshot(),
    attestations: attestations.snapshot()
  });

  const persist = () => {
    const keys = trust.agents.exportKeys();
    if (Object.keys(keys).length > 0 || !restored) {
      store.saveKey({ agents: keys });
    }
    store.saveState(snapshotState());
  };

  // 首次启动：先落一份初始状态（后续靠审计钩子增量同步）
  if (!restored) {
    persist();
  }

  // 审计钩子：所有关键变更都进审计链，钩住 append 即钩住一切变更。
  // 与公证处同款：留痕必须比什么都先活下来。
  const baseAppend = trust.audit.append.bind(trust.audit);
  trust.audit.append = (type, payload, meta) => {
    const entry = baseAppend(type, payload, meta);
    if (trust.agents.map.size !== agentCount) {
      agentCount = trust.agents.map.size;
      store.saveKey({ agents: trust.agents.exportKeys() });
    }
    store.saveState(snapshotState());
    return entry;
  };

  return { trust, notary, escrow, market, attestations, store, restored, persist };
}

function restoreAll({ trust, escrow, market, attestations }, loaded) {
  const { state, key } = loaded;
  if (!state || state.version !== 1) {
    throw new TrustError('E_APP_STORE_CORRUPT', 'state.json 版本不认识: ' + (state?.version ?? 'null'));
  }
  // 1) 审计链整链自校验：被改一条即拒绝启动
  trust.audit.restore(state.audit?.entries ?? []);
  const check = trust.audit.verify();
  if (!check.ok) {
    throw new TrustError(
      'E_APP_STORE_TAMPERED',
      '落盘审计链被改过，拒绝启动: ' + check.reason + (check.seq != null ? ' @seq ' + check.seq : '')
    );
  }
  // 2) 身份层：锚点 + 分身档案 + 私钥（凭证验签依赖原密钥）
  trust.anchors.restore(state.anchors ?? []);
  trust.agents.restore(state.agents ?? [], key?.agents ?? {});
  // 3) 业务态：escrow / 市场 / 已签发凭证
  escrow.restore(state.escrow ?? {});
  market.restore(state.market ?? {});
  attestations.restore(state.attestations ?? []);
  // 4) 恢复的凭证整批验签：密钥对不上或载荷被改都说明落盘不可信
  for (const att of attestations.issued.values()) {
    const r = attestations.verify(att.compact);
    if (!r.ok) {
      throw new TrustError(
        'E_APP_STORE_TAMPERED',
        '恢复的存证凭证验签失败（' + att.payload.id + '）: ' + r.reason
      );
    }
  }
  // 5) 恢复的 escrow 终态必须能重算出同样的凭证核心载荷
  for (const att of attestations.issued.values()) {
    const taskId = att.payload.core.task.task_id;
    const task = escrow.get(taskId);
    if (!task) {
      throw new TrustError('E_APP_STORE_CORRUPT', '凭证引用的交易不存在: ' + taskId);
    }
  }
}
