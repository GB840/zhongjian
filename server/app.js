import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { ESCROW_TRANSITIONS } from '../src/index.js';
import { TravelScenario, CABIN_LABEL, NOTARY_RULE_LIMITS } from '../src/scenarios/travel.js';
import { nowIso, sha256, canonicalJson } from '../src/util.js';
import { createDataLayer } from './data-layer.js';

const PORT = Number(process.env.PORT || 8787);
const DATA_DIR = process.env.APP_DATA_DIR || fileURLToPath(new URL('../data/app', import.meta.url));
// 数据层：escrow / 市场 / 存证凭证 / 分身密钥全部落盘（公证处那套：原子快照 + 整链自校验 + 篡改拒启）
const dataLayer = createDataLayer({ dir: DATA_DIR });
const { trust, notary, escrow, market, attestations } = dataLayer;
const restored = dataLayer.restored;
const scenario = new TravelScenario({ trust, notary });
const sessions = new Map();

// ── 场景二：任务市场 · 担保交易（真实可操作：访客切换身份发需求/报价/成单，交易走真实状态机） ──
// 演示种子只在全新启动时播；恢复启动沿用落盘里的真实数据（重启不丢）。
if (!restored) {
  const mAnchorBuyer = trust.anchors.register({ anchorId: 'anc_m_buyer', type: 'enterprise_credit', subjectRef: 'P_采购部', provider: 'demo-kyc', verified: true });
  const mAnchorStudio = trust.anchors.register({ anchorId: 'anc_m_studio', type: 'enterprise_credit', subjectRef: 'P_设计工作室', provider: 'demo-kyc', verified: true });
  const mAnchorSolo = trust.anchors.register({ anchorId: 'anc_m_solo', type: 'mobile_realname', subjectRef: 'P_自由设计师', provider: 'demo-kyc', verified: true });
  trust.agents.create({ agentId: 'agt_m_buyer', name: '采购部分身', ownerPrincipalId: 'P_采购部', anchorId: mAnchorBuyer.anchor_id, capabilities: ['post_job', 'review_delivery'] });
  trust.agents.create({ agentId: 'agt_m_studio', name: '设计工作室分身', ownerPrincipalId: 'P_设计工作室', anchorId: mAnchorStudio.anchor_id, capabilities: ['design', 'deliver'] });
  trust.agents.create({ agentId: 'agt_m_solo', name: '自由设计师分身', ownerPrincipalId: 'P_自由设计师', anchorId: mAnchorSolo.anchor_id, capabilities: ['design', 'deliver'] });
  market.publishListing({ agentId: 'agt_m_studio', skill: 'brand_design', title: '品牌视觉全套（logo + VI 手册）', description: '两轮修改，交付源文件', priceMin: 8000, priceMax: 12000, tags: ['设计', '品牌'] });
  market.publishListing({ agentId: 'agt_m_solo', skill: 'brand_design', title: '轻量 logo 设计', description: '单价低，适合预算紧张的需求', priceMin: 3000, priceMax: 4500, tags: ['设计', 'logo'] });
}

const ARBITER = 'zhongjian-arbiter'; // 争议仲裁人 = 中见（不碰钱，只裁决放款/退款/分账）
/** task_id -> 已签发的存证凭证 { compact, payload }（现在由 AttestationRegistry 收编登记，随落盘恢复） */
const issuedAttestations = attestations.issued;

const CSS = `
*{box-sizing:border-box}
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;background:#f6f6f4;color:#1c1c1a;line-height:1.6}
.wrap{max-width:860px;margin:0 auto;padding:24px 16px 64px}
h1{font-size:20px;margin:0 0 4px}
h2{font-size:15px;margin:28px 0 10px}
.sub{color:#6b6b66;font-size:13px;margin:0 0 20px}
.card{background:#fff;border:1px solid #e4e3df;border-radius:12px;padding:16px;margin-bottom:12px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px}
.row{display:flex;justify-content:space-between;gap:12px;padding:6px 0;border-bottom:1px dashed #eceae5;font-size:14px}
.row:last-child{border-bottom:none}
.k{color:#6b6b66}
.v{text-align:right;font-variant-numeric:tabular-nums}
button{font:inherit;padding:9px 16px;border-radius:8px;border:1px solid #d3d2cd;background:#fff;cursor:pointer}
button:hover{background:#f2f1ed}
.primary{background:#1c1c1a;color:#fff;border-color:#1c1c1a}
.primary:hover{background:#333}
.danger{color:#a3312a;border-color:#e3b8b4}
a{color:#1c1c1a}
.tag{display:inline-block;font-size:12px;padding:2px 8px;border-radius:999px;background:#f0efeb;color:#55544f;margin:2px 4px 2px 0}
.tag.ok{background:#e7f0e6;color:#2c5c33}
.tag.warn{background:#fbf0dc;color:#7a5a17}
.tag.bad{background:#f8e7e5;color:#8c2f28}
.notice{border-left:3px solid #d3d2cd;padding:10px 14px;border-radius:0 8px 8px 0;margin:10px 0;font-size:14px}
.notice.ok{border-color:#3d7a45;background:#f2f7f2}
.notice.warn{border-color:#c8912a;background:#fdf7ec}
.notice.bad{border-color:#b0403a;background:#fdf2f1}
.notice.info{border-color:#7a8794;background:#f4f6f8}
.nav{display:flex;gap:14px;font-size:13px;margin-bottom:18px;flex-wrap:wrap}
.nav a{color:#6b6b66;text-decoration:none}
.nav a:hover{color:#1c1c1a}
form{margin:0}
input,select{font:inherit;padding:8px 10px;border:1px solid #d3d2cd;border-radius:8px;background:#fff;width:100%}
label{display:block;font-size:13px;color:#6b6b66;margin:10px 0 4px}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{text-align:left;padding:7px 8px;border-bottom:1px solid #eceae5;vertical-align:top}
th{color:#6b6b66;font-weight:500}
code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12px;background:#f2f1ed;padding:1px 5px;border-radius:4px}
.people{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:6px}
.people button{padding:7px 13px}
.people button[aria-current="true"]{background:#1c1c1a;color:#fff;border-color:#1c1c1a}
.actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:14px}
.muted{color:#6b6b66;font-size:13px}
ol{margin:8px 0;padding-left:20px}
li{margin-bottom:6px}
`;

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function layout(title, body, traveler) {
  const nav = `<div class="nav"><a href="/">场景门厅</a><a href="/travel">①差旅改期</a><a href="/market">②任务市场·担保交易</a><a href="/attest">③存证凭证</a><a href="/audit">审计链</a><a href="/notary">公证处</a>${traveler ? `<span style="margin-left:auto">当前身份：${esc(traveler.name)}</span>` : ''}</div>`;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${CSS}</style></head><body><div class="wrap">${nav}${body}</div></body></html>`;
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => resolve(new URLSearchParams(raw)));
  });
}

function clockAt(traveler, mode) {
  const depart = new Date(traveler.booking.depart_at).getTime();
  const offsets = { FREE: 72, FEE: 20, CUTOFF: 1.5 };
  const hours = offsets[mode] ?? 72;
  return new Date(depart - hours * 3600000).toISOString();
}

function sessionOf(req) {
  const sid = parseCookies(req).sid;
  return sid ? sessions.get(sid) : null;
}

function pendingOf(traveler) {
  return Array.from(trust.requests.map.values()).filter(
    (r) => r.principal_id === traveler.principal && r.status === 'PENDING_APPROVAL'
  );
}

function portalPage() {
  return `
<h1>中见 ZhongJian · 场景门厅</h1>
<p class="sub">我们打造的是一层通用能力——智能体身份、授权、存证层。下面每个场景都在调用同一套原语，只是换了皮。</p>
<div class="card">
  <div class="row"><span class="k">这一层做什么</span><span class="v">身份登记 → 授权与规则天花板 → 动作前判定（Gate 六关）→ 事后可带走的双签存证</span></div>
  <div class="row"><span class="k">不做什么</span><span class="v">不碰内容、不碰资金清结算、不替代任何 agent 本体</span></div>
  <div class="row"><span class="k">三个场景共用</span><span class="v">同一本审计哈希链 · 同一个公证处 · 同一条状态机纪律</span></div>
</div>
<div class="grid">
  <div class="card">
    <h2 style="margin-top:0">① 差旅改期</h2>
    <p class="muted">一个人授权自己的分身去办一件事：授权额度、规则天花板、人工审批、Gate 六关、出票收据。</p>
    <div class="row"><span class="k">看点</span><span class="v">授权不够 vs 天花板硬拒 vs 要你点头，三种拒绝分得清清楚楚</span></div>
    <div class="actions"><a href="/travel"><button class="primary">进入场景</button></a></div>
  </div>
  <div class="card">
    <h2 style="margin-top:0">② 任务市场 · 担保交易</h2>
    <p class="muted">两边分身互相不认识：挂牌、报价、成单进托管、交付哈希、验收放款、评分进信誉。</p>
    <div class="row"><span class="k">看点</span><span class="v">市场不管钱——钱走 escrow 状态机；信誉从台账推导，不是自报的</span></div>
    <div class="actions"><a href="/market"><button class="primary">进入场景</button></a></div>
  </div>
  <div class="card">
    <h2 style="margin-top:0">③ 存证凭证</h2>
    <p class="muted">交易做完，把结论做成双方签名的凭证：换平台、离线、没有平台在线，第三方拿公钥就能验。</p>
    <div class="row"><span class="k">看点</span><span class="v">篡改一个字段当场验给你看——失败</span></div>
    <div class="actions"><a href="/attest"><button class="primary">进入场景</button></a></div>
  </div>
</div>
<div class="card">
  <h2 style="margin-top:0">基础设施</h2>
  <div class="row"><span class="k"><a href="/notary">公证处</a></span><span class="v">登记簿 / 规则签名下发 / 收据见证 / 哈希锚定</span></div>
  <div class="row"><span class="k"><a href="/audit">审计链</a></span><span class="v">追加式哈希链，改一条立刻暴露</span></div>
  <div class="row"><span class="k">机器可读状态</span><span class="v"><a href="/api/state"><code>/api/state</code></a></span></div>
</div>
`;
}

function homePage(traveler, mode, flash) {
  const d = traveler.delegation;
  const flights = traveler.flights
    .map((f) => `<option value="${esc(f.flight_id)}">${esc(f.depart_at.slice(0, 16).replace('T', ' '))} · ${esc(f.flight_no)}</option>`)
    .join('');
  const cabinOptions = ['Y', 'F', 'J']
    .map((c) => `<option value="${c}">${esc(CABIN_LABEL[c] ?? c)}</option>`)
    .join('');

  const rule = traveler.terminal?.signedRule;
  const ruleCard = rule
    ? `
  <div class="row"><span class="k">公证规则天花板</span><span class="v">单笔 ≤ ¥${rule.limits.max_amount_per_action} · 累计 ≤ ¥${rule.limits.max_total_amount}</span></div>
  <div class="row"><span class="k">规则编号</span><span class="v"><code>${esc(rule.rule_id)}</code>（公证处签名下发，本地改不了，超了直接拒绝、审批也没用）</span></div>`
    : '';
  const authorizationCard = d
    ? `
  <h2 style="margin-top:0">3 · 分身与授权</h2>
  <div class="row"><span class="k">分身</span><span class="v">${esc(traveler.agent.name)}</span></div>
  <div class="row"><span class="k">身份锚点</span><span class="v">${esc(traveler.agent.anchor_id)}（已核验）</span></div>
  <div class="row"><span class="k">授权状态</span><span class="v"><span class="tag ok">${esc(d.status)}</span></span></div>
  <div class="row"><span class="k">可做</span><span class="v">读航班 / 询价 / 出票</span></div>
  <div class="row"><span class="k">授权额度</span><span class="v">单笔上限 ¥${d.limits.max_amount_per_action} · 累计上限 ¥${d.limits.max_total_amount} · 最多 ${d.limits.max_actions} 次</span></div>
  <div class="row"><span class="k">已用</span><span class="v">¥${d.spent.total_amount} / ${d.spent.actions} 次</span></div>
  <div class="row"><span class="k">自动放行 / 必人工</span><span class="v">&lt; ¥${d.approval_policy.auto_approve_under} / &gt; ¥${d.approval_policy.require_human_over}</span></div>
  <div class="row"><span class="k">可信对手方</span><span class="v">仅 航司代理分身</span></div>
  ${ruleCard}
  <div class="actions"><a href="/authorize"><button>调整授权额度</button></a></div>
`
    : `
  <h2 style="margin-top:0">3 · 先看看它要什么权限</h2>
  <p class="muted">分身还没有任何授权。在你授权之前，它读不到你的行程，也改不了任何东西。</p>
  <div class="actions"><a href="/authorize"><button class="primary">看它要什么，再决定</button></a></div>
`;

  const actionCard = d
    ? `
  <form method="post" action="/clock">
    <label>模拟当前时间（影响航司规则：起飞前 48 小时内要收改签费，2 小时内不可改）</label>
    <select name="clock">
      <option value="FREE" ${mode === 'FREE' ? 'selected' : ''}>起飞前 72 小时（免费改期窗口）</option>
      <option value="FEE" ${mode === 'FEE' ? 'selected' : ''}>起飞前 20 小时（收改签费）</option>
      <option value="CUTOFF" ${mode === 'CUTOFF' ? 'selected' : ''}>起飞前 1.5 小时（不可改）</option>
    </select>
    <div class="actions"><button type="submit">切换时间</button></div>
  </form>
  <form method="post" action="/reschedule">
    <label>改到哪一班</label>
    <select name="flight_id">${flights}</select>
    <label>舱位</label>
    <select name="cabin">${cabinOptions}</select>
    <div class="actions"><button class="primary" type="submit">让分身去改</button></div>
  </form>
`
    : `
  <p class="muted">还没有授权，改期入口暂不可用。</p>
`;

  return `
<h1>差旅改期 · 分身演练</h1>
<p class="sub">每一次改期都走同一条信任链：身份 → 授权 → 额度 → 人工闸门 → 出票 → 结算 → 审计</p>
${flash || ''}

<div class="card">
  <h2 style="margin-top:0">1 · 选一个身份</h2>
  <div class="people">${Array.from(scenario.travelers.values()).map((t) => `<button data-traveler="${esc(t.id)}" onclick="location.href='/switch?t=' + encodeURIComponent(this.dataset.traveler)" aria-current="${t.id === traveler.id ? 'true' : 'false'}">${esc(t.name)}</button>`).join('')}</div>
  <p class="muted">切换身份 = 切换到另一个人的行程与授权，用于多人同时演练。</p>
</div>

<div class="card">
  <h2 style="margin-top:0">2 · 当前行程</h2>
  <div class="row"><span class="k">乘机人</span><span class="v">${esc(traveler.booking.passenger)}</span></div>
  <div class="row"><span class="k">航线 / 航班</span><span class="v">${esc(traveler.booking.route)} · ${esc(traveler.booking.flight_no)}</span></div>
  <div class="row"><span class="k">起飞</span><span class="v">${esc(traveler.booking.depart_at.slice(0, 16).replace('T', ' '))}</span></div>
  <div class="row"><span class="k">票面 / 舱位</span><span class="v">¥${traveler.booking.fare} · ${esc(CABIN_LABEL[traveler.booking.cabin] ?? traveler.booking.cabin)}</span></div>
  <div class="row"><span class="k">票号</span><span class="v"><code>${esc(traveler.booking.ticket_no)}</code></span></div>
  <div class="row"><span class="k">行程状态</span><span class="v">${esc(traveler.booking.status)}</span></div>
</div>

<div class="card">
${authorizationCard}
</div>

<div class="card">
  <h2 style="margin-top:0">4 · 让分身改期</h2>
${actionCard}
</div>
`;
}

function authorizePage(traveler) {
  const d = traveler.delegation ?? {
    limits: { max_amount_per_action: 800, max_total_amount: 1600, max_actions: 6 },
    approval_policy: { auto_approve_under: 200, require_human_over: 300 }
  };
  return `
<h1>授权：把哪些事交给分身</h1>
<p class="sub">授权不是「全部交给你」，是划一条你事后能解释清楚的线。</p>
<div class="notice info">
  <strong>${esc(traveler.agent.name)}</strong> 想拿这些权限。身份锚点 <code>${esc(traveler.agent.anchor_id)}</code> 已核验通过，分身凭证有效。<br>
  改签是航司规则里 <strong>起飞前 2 小时内不可改</strong> 的，规则不随授权改变。
</div>
<div class="card">
  <h2 style="margin-top:0">它会做什么</h2>
  <div class="row"><span class="k">读航班信息</span><span class="v">读</span></div>
  <div class="row"><span class="k">询问改签报价</span><span class="v">读</span></div>
  <div class="row"><span class="k">出票并结算</span><span class="v">写 · 会花钱</span></div>
</div>
<div class="card">
  <h2 style="margin-top:0">你划的线</h2>
  <form method="post" action="/authorize">
    <label>单笔上限（元）</label>
    <input type="number" name="max_amount_per_action" value="${d.limits.max_amount_per_action}" min="0" step="50">
    <label>累计上限（元）</label>
    <input type="number" name="max_total_amount" value="${d.limits.max_total_amount}" min="0" step="100">
    <label>最多几次</label>
    <input type="number" name="max_actions" value="${d.limits.max_actions}" min="1" step="1">
    <label>自动放行上限（元，小于等于自动出票）</label>
    <input type="number" name="auto_approve_under" value="${d.approval_policy.auto_approve_under}" min="0" step="50">
    <label>超过多少必须找你（元）</label>
    <input type="number" name="require_human_over" value="${d.approval_policy.require_human_over}" min="0" step="50">
    <div class="actions">
      <button class="primary" type="submit">就这样授权</button>
      <a href="/"><button type="button">先不授权</button></a>
    </div>
    <p class="muted">重新授权会立即作废旧授权。</p>
  </form>
</div>
<div class="card">
  <h2 style="margin-top:0">不可协商的部分</h2>
  <ul class="muted">
    <li>公证处签发的规则天花板（单笔 ≤ ¥${NOTARY_RULE_LIMITS.max_amount_per_action} · 累计 ≤ ¥${NOTARY_RULE_LIMITS.max_total_amount}）比这里的任何数字都硬——你把授权调到再高，超过天花板的请求也会被直接拒绝，不会变成等你确认的请求。</li>
    <li>分身永远不能以「我是本人」的身份对外说话，出站内容必须带 AI 标识。</li>
    <li>超出额度一律直接拒绝，不会变成一个等你点确认的请求。</li>
    <li>子授权只能比你给的更小，不能更大。</li>
    <li>每一步都会写进不可篡改的审计链。</li>
  </ul>
</div>
`;
}

function approvalsPage(traveler, flash) {
  const pending = pendingOf(traveler);
  const cards = pending.length === 0
    ? '<p class="muted">没有待审批的请求。</p>'
    : pending.map((r) => {
        const q = r.params;
        return `
<div class="card">
  <div class="row"><span class="k">请求</span><span class="v"><code>${esc(r.request_id)}</code></span></div>
  <div class="row"><span class="k">动作</span><span class="v">出票改签</span></div>
  <div class="row"><span class="k">改签费</span><span class="v">¥${q.change_fee}</span></div>
  <div class="row"><span class="k">舱位差价</span><span class="v">¥${q.fare_diff}</span></div>
  <div class="row"><span class="k"><strong>合计</strong></span><span class="v"><strong>¥${r.amount}</strong></span></div>
  <div class="row"><span class="k">为什么需要你</span><span class="v">${esc(r.decision_reason)}</span></div>
  <div class="row"><span class="k">风险等级</span><span class="v">${esc(r.risk ?? '-')}</span></div>
  <div class="row"><span class="k">对手方</span><span class="v">航司代理分身（已核验）</span></div>
  <form method="post" action="/approvals/${esc(r.request_id)}">
    <label>给个理由（会写进审计链）</label>
    <input type="text" name="note" placeholder="例如：确认为本人差旅订单">
    <div class="actions">
      <button class="primary" name="decision" value="APPROVED" type="submit">同意</button>
      <button class="danger" name="decision" value="REJECTED" type="submit">拒绝</button>
      <a href="/requests/${esc(r.request_id)}"><button type="button">看详情</button></a>
    </div>
  </form>
</div>`;
      }).join('');
  return `<h1>审批中心</h1><p class="sub">需要你点头的事都在这里。</p>${flash || ''}${cards}`;
}

function requestPage(request) {
  const rows = request.timeline
    .map((t) => `<tr><td>${esc(t.at.slice(11, 19))}</td><td>${esc(t.event)}</td><td><code>${esc(JSON.stringify(t.detail).slice(0, 120))}</code></td></tr>`)
    .join('');

  // 新栈证据：Gate 六关判定 + 信封收据双签 + 审计链锚定
  const decision = scenario.gateDecisions.get(request.request_id);
  const proof = scenario.chainProofs.get(request.request_id);
  const gateTag = { ALLOW: 'ok', REQUIRE_APPROVAL: 'warn', DENY: 'bad' };
  const gateCard = decision
    ? `
<div class="card">
  <h2 style="margin-top:0">统一判定点（六关）</h2>
  <div class="row"><span class="k">结论</span><span class="v"><span class="tag ${gateTag[decision.decision] ?? ''}">${esc(decision.decision)}</span> · ${esc(decision.reason)}</span></div>
  <div class="row"><span class="k">判定签名</span><span class="v"><code>${esc(decision.signature.slice(0, 24))}…</code>（分身私钥签署，事后不可改判）</span></div>
  <table><thead><tr><th>关卡</th><th>结果</th><th>证据</th></tr></thead><tbody>
    ${decision.checks.map((c) => `<tr><td>${esc(c.check)}</td><td>${c.ok ? '<span class="tag ok">过</span>' : '<span class="tag bad">拒</span>'}</td><td>${esc(c.detail)}</td></tr>`).join('')}
  </tbody></table>
</div>`
    : '';
  const proofCard = proof
    ? `
<div class="card">
  <h2 style="margin-top:0">可验证证据（公证处存证）</h2>
  <div class="row"><span class="k">收据哈希</span><span class="v"><code>${esc(proof.receipt_hash.slice(0, 32))}…</code></span></div>
  <div class="row"><span class="k">双签</span><span class="v">${proof.signatures.map((s) => `<code>${esc(s.by)}</code>`).join(' + ')}（执行方签 + 发起方回签）</span></div>
  ${proof.anchors.length ? `<div class="row"><span class="k">审计链锚定</span><span class="v">seq ${proof.anchors[0].seq} · <code>${esc(String(proof.anchors[0].head_hash).slice(0, 24))}…</code></span></div>` : ''}
</div>`
    : '';

  return `
<h1>请求详情</h1>
<p class="sub"><code>${esc(request.request_id)}</code></p>
<div class="card">
  <div class="row"><span class="k">状态</span><span class="v">${esc(request.status)}</span></div>
  <div class="row"><span class="k">判定</span><span class="v">${esc(request.decision)} · ${esc(request.decision_reason)}</span></div>
  <div class="row"><span class="k">金额</span><span class="v">¥${request.amount}</span></div>
  <div class="row"><span class="k">授权</span><span class="v"><code>${esc(request.delegation_id)}</code></span></div>
  ${request.approvals.length ? `<div class="row"><span class="k">审批人</span><span class="v">${esc(request.approvals.map((a) => a.approver_id + ' · ' + a.decision).join(' / '))}</span></div>` : ''}
  ${request.result ? `<div class="row"><span class="k">出票结果</span><span class="v"><code>${esc(JSON.stringify(request.result.output))}</code></span></div>` : ''}
  ${request.settlement ? `<div class="row"><span class="k">结算</span><span class="v">¥${request.settlement.amount} · ${esc(request.settlement.receipt_ref ?? '')}</span></div>` : ''}
</div>
${gateCard}
${proofCard}
<div class="card">
  <h2 style="margin-top:0">时间线</h2>
  <table><thead><tr><th>时间</th><th>事件</th><th>详情</th></tr></thead><tbody>${rows}</tbody></table>
</div>
<p><a href="/travel">回到行程</a></p>
`;
}

function notaryPage() {
  const agents = Array.from(notary.agentRegistry.values());
  const rules = Array.from(notary.signedRules.values());
  const receipts = Array.from(notary.receipts.values());
  const anchors = Array.from(notary.anchorHeads.entries());
  const keyFp = Buffer.from(JSON.stringify(notary.publicJwk)).toString('base64').slice(0, 20);
  const ruleRows = rules
    .map((s) => `<tr><td><code>${esc(s.rule.agent_id)}</code></td><td><code>${esc(s.rule.rule_id)}</code></td><td>单笔 ≤ ¥${s.rule.limits?.max_amount_per_action ?? '∞'} · 累计 ≤ ¥${s.rule.limits?.max_total_amount ?? '∞'}</td></tr>`)
    .join('');
  const anchorRows = anchors
    .map(([agentId, list]) => `<tr><td><code>${esc(agentId)}</code></td><td>${list.length} 个锚点 · 最新 seq ${list[list.length - 1]?.seq ?? '-'}</td></tr>`)
    .join('');
  const receiptRows = receipts
    .map((r) => `<tr><td><code>${esc(r.request_id)}</code></td><td><code>${esc(r.receipt_hash.slice(0, 24))}…</code></td><td>${r.signatures.size} 个签名${r.signatures.size === 2 ? ' <span class="tag ok">双签完整</span>' : ''}</td></tr>`)
    .join('');
  return `
<h1>公证处</h1>
<p class="sub">只做四件事：登记簿 / 规则签名下发 / 收据见证 / 哈希锚定 —— 不碰内容、不碰动作、不持用户私钥。</p>
<div class="card">
  <div class="row"><span class="k">公钥指纹</span><span class="v"><code>${esc(keyFp)}…</code>（验规则与存证签名都用它）</span></div>
  <div class="row"><span class="k">已登记分身</span><span class="v">${agents.length}</span></div>
  <div class="row"><span class="k">已签发规则</span><span class="v">${rules.length}</span></div>
  <div class="row"><span class="k">收据存证</span><span class="v">${receipts.length}</span></div>
  <div class="row"><span class="k">锚定链头</span><span class="v">${anchors.length} 个分身</span></div>
</div>
<div class="card">
  <h2 style="margin-top:0">规则天花板（签名下发，本地不可改）</h2>
  ${ruleRows ? `<table><thead><tr><th>分身</th><th>规则编号</th><th>上限</th></tr></thead><tbody>${ruleRows}</tbody></table>` : '<p class="muted">还没有签发规则。</p>'}
</div>
<div class="card">
  <h2 style="margin-top:0">收据存证</h2>
  ${receiptRows ? `<table><thead><tr><th>请求</th><th>收据哈希</th><th>签名</th></tr></thead><tbody>${receiptRows}</tbody></table>` : '<p class="muted">还没有收据。</p>'}
</div>
<div class="card">
  <h2 style="margin-top:0">锚定记录</h2>
  ${anchorRows ? `<table><thead><tr><th>分身</th><th>锚点</th></tr></thead><tbody>${anchorRows}</tbody></table>` : '<p class="muted">还没有锚定。</p>'}
</div>
<p><a href="/travel">回到行程</a></p>
`;
}

function auditPage() {
  const entries = trust.audit.entries.slice(-120).reverse();
  const check = trust.verifyAudit();
  const rows = entries
    .map((e) => `<tr><td>${esc(e.seq)}</td><td>${esc(e.at.slice(11, 19))}</td><td>${esc(e.type)}</td><td><code>${esc(JSON.stringify(e.payload).slice(0, 90))}</code></td></tr>`)
    .join('');
  return `
<h1>审计链</h1>
<p class="sub">追加式哈希链，任何一条被改动都会立刻暴露。</p>
<div class="notice ${check.ok ? 'ok' : 'bad'}">完整性校验：${check.ok ? '通过' : '失败 · ' + esc(check.reason)} · 共 ${check.count} 条记录</div>
<div class="card">
  <table><thead><tr><th>#</th><th>时间</th><th>事件</th><th>内容</th></tr></thead><tbody>${rows}</tbody></table>
</div>
<p><a href="/travel">回到行程</a></p>
`;
}

function repTag(agentId) {
  const r = market.reputation(agentId);
  if (r.score == null) return '<span class="tag">信誉：无记录</span>';
  return `<span class="tag ${r.score >= 70 ? 'ok' : r.score >= 40 ? 'warn' : 'bad'}">信誉 ${r.score}（完成 ${r.completed} · 退款 ${r.refunded}）</span>`;
}

function agentName(agentId) {
  const a = trust.agents.get(agentId);
  return a ? a.name : agentId;
}

const MARKET_AGENTS = [
  { id: 'agt_m_buyer', label: '采购部分身（买家）' },
  { id: 'agt_m_studio', label: '设计工作室分身（卖家）' },
  { id: 'agt_m_solo', label: '自由设计师分身（卖家）' }
];

function marketPage(sess) {
  const me = sess.marketIdentity;
  const meName = agentName(me);
  const isBuyer = me === 'agt_m_buyer';

  // ── 身份切换 ──
  const identityBar = `
<div class="card">
  <h2 style="margin-top:0">你现在以谁的身份操作</h2>
  <div class="people">${MARKET_AGENTS.map((a) => `<button aria-current="${a.id === me ? 'true' : 'false'}" onclick="location.href='/market/identity?t=' + encodeURIComponent('${a.id}')">${esc(a.label)}</button>`).join('')}</div>
  <p class="muted">市场是双边的：买家发需求、卖家报价；操作权限跟着身份走——用错身份会被状态机当场拒绝（这就是演示的一部分）。</p>
</div>`;

  // ── 卖方目录 + 发挂牌 ──
  const listings = market.searchListings().map((l) =>
    `<tr><td>${esc(l.title)}</td><td>${esc(agentName(l.agent_id))} ${repTag(l.agent_id)}</td><td>¥${l.price_min} – ¥${l.price_max}</td></tr>`
  ).join('');
  const listingForm = isBuyer
    ? ''
    : `
  <form method="post" action="/market/listing">
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      <input name="title" placeholder="服务名称，如：名片设计" style="flex:2;min-width:200px" required>
      <input name="price_min" type="number" placeholder="最低价" min="0" step="100" style="flex:1;min-width:90px" required>
      <input name="price_max" type="number" placeholder="最高价" min="0" step="100" style="flex:1;min-width:90px" required>
    </div>
    <div class="actions"><button type="submit">以 ${esc(meName)} 挂牌上架</button></div>
  </form>`;

  // ── 需求板 ──
  const jobs = [...market.jobs.values()].reverse().map((job) => {
    const offers = market.offersOf(job.job_id);
    const offerRows = offers.map((o) => `
      <tr>
        <td>${esc(agentName(o.worker_agent))} ${repTag(o.worker_agent)}</td>
        <td>¥${o.price}</td><td>${esc(o.message || '-')}</td>
        <td><span class="tag ${o.status === 'ACCEPTED' ? 'ok' : o.status === 'PENDING' ? 'warn' : ''}">${esc(o.status)}</span></td>
        <td>${isBuyer && job.status === 'OPEN' && o.status === 'PENDING' ? `<form method="post" action="/market/accept" style="display:inline"><input type="hidden" name="offer_id" value="${esc(o.offer_id)}"><button class="primary" type="submit">接受</button></form>` : ''}</td>
      </tr>`).join('');
    const offerForm = !isBuyer && job.status === 'OPEN'
      ? `<form method="post" action="/market/offer"><input type="hidden" name="job_id" value="${esc(job.job_id)}">
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <input name="price" type="number" placeholder="报价（≤ 预算 ¥${job.budget}）" min="1" step="100" style="flex:1;min-width:140px" required>
            <input name="message" placeholder="给客户一句话" style="flex:2;min-width:200px">
          </div>
          <div class="actions"><button type="submit">以 ${esc(meName)} 报价</button></div>
        </form>`
      : '';
    return `
<div class="card">
  <h2 style="margin-top:0">${esc(job.title)} <span class="tag ${job.status === 'OPEN' ? 'warn' : 'ok'}">${esc(job.status)}</span> <span class="tag">预算 ¥${job.budget}</span></h2>
  <p class="muted">发单：${esc(agentName(job.client_agent))} · 验收要求（成单即冻结）：<code>${esc(job.requirement || '（未填，按交付物完整性验收）')}</code></p>
  ${offerRows ? `<table><thead><tr><th>报价方</th><th>报价</th><th>说明</th><th>状态</th><th></th></tr></thead><tbody>${offerRows}</tbody></table>` : '<p class="muted">还没有报价。</p>'}
  ${offerForm}
  ${job.assigned_task_id ? `<div class="actions"><a href="/market#deal-${esc(job.assigned_task_id)}"><button type="button">看这笔交易 →</button></a></div>` : ''}
</div>`;
  }).join('');

  const jobForm = isBuyer
    ? `
  <form method="post" action="/market/job">
    <label>需求标题</label><input name="title" placeholder="如：为新品设计 logo 与基础 VI" required>
    <label>验收要求（成单时冻结，之后存证凭证只认这个）</label><input name="requirement" placeholder="如：交付源文件 + 色卡；两轮修改">
    <label>预算（元，报价不许超过它）</label><input name="budget" type="number" min="100" step="100" value="6000" required>
    <div class="actions"><button class="primary" type="submit">以 ${esc(meName)} 发需求</button></div>
  </form>`
    : '<p class="muted">只有买家能发需求。切换到采购部分身试试。</p>';

  // ── 交易列表（真实状态机，按身份渲染可执行操作） ──
  const deals = [...escrow.map.values()].reverse().map((t) => {
    const isClient = me === t.client_agent;
    const isProvider = me === t.provider_agent;
    let actions = '';
    const btn = (step, label, primary = false) =>
      `<form method="post" action="/market/act" style="display:inline"><input type="hidden" name="task_id" value="${esc(t.task_id)}"><input type="hidden" name="step" value="${step}"><button ${primary ? 'class="primary" ' : ''}type="submit">${esc(label)}</button></form>`;
    if (isClient) {
      if (t.status === 'ACCEPTED') actions = btn('fund', '付款进托管', true) + '<p class="muted">钱不直接给对方，先进托管账本；对方看到托管了才开工。</p>';
      else if (t.status === 'DELIVERED') actions = btn('accept_delivery', '验收通过', true) + btn('dispute', '有争议，发起争议') + '<p class="muted">「做对了」由你判定——这是放款的前提闸门。不满意可发起争议，进仲裁。</p>';
      else if (t.status === 'ACCEPTED_DELIVERY') actions = btn('release', '放款', true) + `<p class="muted">托管资金释放给${esc(agentName(t.provider_agent))}，全链可审计。</p>`;
      else if (t.status === 'RELEASED') {
        const rated = (market.ratings.get(t.task_id) ?? []).some((r) => r.rater === me);
        actions = rated
          ? '<p class="muted">已评分。</p>'
          : `<form method="post" action="/market/act" style="display:inline"><input type="hidden" name="task_id" value="${esc(t.task_id)}"><input type="hidden" name="step" value="rate"><select name="rating" style="width:auto"><option value="5">5 星</option><option value="4">4 星</option><option value="3">3 星</option><option value="2">2 星</option><option value="1">1 星</option></select><button type="submit">评分（进对方信誉）</button></form>`;
        actions += ` <a href="/attest"><button type="button">签发存证凭证 →</button></a>`;
      }
    }
    if (isProvider) {
      if (t.status === 'FUNDED') actions = `
        <form method="post" action="/market/act"><input type="hidden" name="task_id" value="${esc(t.task_id)}"><input type="hidden" name="step" value="deliver">
          <label>交付内容（存文本，提交即算哈希——之后验收/争议/存证全以这个哈希为准）</label>
          <textarea name="artifact" rows="3" style="width:100%" placeholder="如：logo_primary.svg + colors.json，已两轮修改" required></textarea>
          <div class="actions"><button class="primary" type="submit">以 ${esc(meName)} 交付</button></div>
        </form>`;
      else if (t.status === 'DELIVERED') actions = '<p class="muted">等客户验收。你可以在争议发起后申请仲裁。</p>';
    }
    if ((isClient || isProvider) && ['FUNDED', 'DELIVERED'].includes(t.status) && !isClient) {
      actions += btn('dispute', '发起争议');
    }
    if ((isClient || isProvider) && ['FUNDED', 'DELIVERED', 'ACCEPTED_DELIVERY', 'RELEASED'].includes(t.status) && t.status !== 'RELEASED') {
      // 双方都能在托管期内发起争议（RELEASED 后的争议留给仲裁引擎，这里不开放）
    }
    if (t.status === 'DISPUTED') {
      actions = `
      <form method="post" action="/market/act"><input type="hidden" name="task_id" value="${esc(t.task_id)}"><input type="hidden" name="step" value="arbitrate">
        <label>中见裁决（${esc(ARBITER)}：不碰钱，只裁决路由）</label>
        <select name="decision" style="width:auto">
          <option value="EXECUTOR_FAVORED">裁承接方胜 → 放款</option>
          <option value="INITIATOR_FAVORED">裁客户胜 → 退款</option>
          <option value="SPLIT">各打五十大板 → 部分放款</option>
        </select>
        <input name="amount" type="number" placeholder="SPLIT 时填放款金额" min="1" style="width:180px">
        <div class="actions"><button class="primary" type="submit">出裁决</button></div>
      </form>`;
    }
    if (['RELEASED', 'REFUNDED'].includes(t.status)) {
      const att = issuedAttestations.get(t.task_id);
      actions += att ? ` <span class="tag ok">已有存证凭证</span>` : '';
    }

    const timeline = `<details><summary class="muted">时间线与托管台账（写进审计哈希链）</summary>
      <table><thead><tr><th>时间</th><th>事件</th><th>详情</th></tr></thead><tbody>${t.timeline.map((e) => `<tr><td>${esc(e.at.slice(11, 19))}</td><td>${esc(e.event)}</td><td><code>${esc(JSON.stringify(e.detail).slice(0, 100))}</code></td></tr>`).join('')}</tbody></table>
      ${escrow.ledgerOf(t.task_id).length ? `<table><thead><tr><th>台账</th><th>金额</th><th>托管余额</th></tr></thead><tbody>${escrow.ledgerOf(t.task_id).map((l) => `<tr><td>${esc(l.event)}</td><td>¥${l.amount}</td><td>¥${l.held}</td></tr>`).join('')}</tbody></table>` : ''}
    </details>`;
    const statusTag = { RELEASED: 'ok', REFUNDED: 'ok', DISPUTED: 'bad', CANCELLED: '', EXPIRED: '' }[t.status] ?? 'warn';
    return `
<div class="card" id="deal-${esc(t.task_id)}">
  <h2 style="margin-top:0">${esc(t.title)} <span class="tag ${statusTag}">${esc(t.status)}</span></h2>
  <div class="row"><span class="k">客户 → 承接方</span><span class="v">${esc(agentName(t.client_agent))} → ${esc(agentName(t.provider_agent))}</span></div>
  <div class="row"><span class="k">金额</span><span class="v">¥${t.amount}</span></div>
  ${t.delivery ? `<div class="row"><span class="k">交付物哈希</span><span class="v"><code>${esc(t.delivery.artifact_hash.slice(0, 32))}…</code></span></div>` : ''}
  ${t.settlement ? `<div class="row"><span class="k">结算</span><span class="v">${esc(t.settlement.outcome)} · ¥${t.settlement.amount} → ${esc(agentName(t.settlement.payee) ?? t.settlement.payee)}</span></div>` : ''}
  ${t.dispute ? `<div class="row"><span class="k">争议</span><span class="v">${esc(t.dispute.reason)}（${esc(agentName(t.dispute.opened_by))}）</span></div>` : ''}
  ${t.arbitration ? `<div class="row"><span class="k">裁决</span><span class="v">${esc(t.arbitration.decision)} ${t.arbitration.amount ? '· ¥' + t.arbitration.amount : ''}</span></div>` : ''}
  <div class="actions">${actions || `<p class="muted">当前状态 ${esc(t.status)} 可走：${(ESCROW_TRANSITIONS[t.status] ?? []).map((x) => esc(x)).join(' / ') || '终态'}。${!isClient && !isProvider ? '你不是这单的任何一方，只能旁观——权限纪律如此。' : ''}</p>`}</div>
  ${timeline}
</div>`;
  }).join('');

  const summary = escrow.summary();
  return `
<h1>任务市场 · 担保交易</h1>
<p class="sub">真市场，不是剧本：发需求、报价、成单、托管、交付、验收、争议、仲裁——权限跟着身份走，账全进审计链。市场不管钱，钱走托管。</p>
${sess.marketFlash || ''}
${identityBar}
<div class="card">
  <h2 style="margin-top:0">卖方目录（按信誉排序）</h2>
  <table><thead><tr><th>服务</th><th>承接方</th><th>价格区间</th></tr></thead><tbody>${listings}</tbody></table>
  ${listingForm}
</div>
<div class="card">
  <h2 style="margin-top:0">发需求（买家）</h2>
  ${jobForm}
</div>
<h2>需求板</h2>
${jobs || '<p class="muted">还没有需求。切到买家发第一个。</p>'}
<h2>交易（担保状态机）</h2>
<p class="muted">累计 ${summary.tasks} 笔 · 托管中 ¥${summary.escrow_held} · 已放款 ¥${summary.released} · 已退款 ¥${summary.refunded}</p>
${deals || '<p class="muted">还没有交易。买家接受一份报价后，这里会出现担保交易。</p>'}
`;
}

function attestPage(sess) {
  const finalized = [...escrow.map.values()].filter((t) => ['RELEASED', 'REFUNDED'].includes(t.status)).reverse();
  const list = finalized.map((t) => {
    const att = issuedAttestations.get(t.task_id);
    return `
<div class="card">
  <h2 style="margin-top:0">${esc(t.title)} <span class="tag ${t.status === 'RELEASED' ? 'ok' : 'warn'}">${esc(t.status)}</span> · ¥${t.amount}</h2>
  <div class="row"><span class="k">双方</span><span class="v">${esc(agentName(t.client_agent))} × ${esc(agentName(t.provider_agent))}</span></div>
  ${att ? `
  <div class="row"><span class="k">凭证</span><span class="v"><code>${esc(att.payload.id)}</code></span></div>
  <div class="row"><span class="k">核心载荷哈希</span><span class="v"><code>${esc(att.payload.core_hash.slice(0, 32))}…</code></span></div>
  <div class="row"><span class="k">双签</span><span class="v">${att.payload.signatures.map((s) => `<code>${esc(agentName(s.by) ?? s.by)}</code>`).join(' + ')}</span></div>
  <details><summary class="muted">凭证全文（可复制带走——离线后任何第三方都能验）</summary><textarea readonly rows="5" style="width:100%;font-family:ui-monospace,Consolas,monospace;font-size:12px">${esc(att.compact)}</textarea></details>` : `
  <form method="post" action="/attest/issue"><input type="hidden" name="task_id" value="${esc(t.task_id)}"><div class="actions"><button class="primary" type="submit">双方签发存证凭证</button></div>
  <p class="muted">把「结论 + 交付物哈希 + 验收规则摘要」打包成核心载荷，交易双方各自用终端私钥签名——私钥不出终端。</p></form>`}
</div>`;
  }).join('');

  const latest = issuedAttestations.size ? [...issuedAttestations.values()].at(-1) : null;
  const verifyCard = latest
    ? `
<div class="card">
  <h2 style="margin-top:0">验证（最近一份：${esc(latest.payload.id)}）</h2>
  <div class="actions">
    <form method="post" action="/attest/verify" style="display:inline"><button type="submit">第三方完整验证</button></form>
    <form method="post" action="/attest/tamper" style="display:inline"><button class="danger" type="submit">篡改金额再验（应失败）</button></form>
    <form method="post" action="/attest/drop-signature" style="display:inline"><button class="danger" type="submit">抽掉一份签名再验（应失败）</button></form>
  </div>
</div>`
    : '';

  return `
<h1>可验证存证凭证</h1>
<p class="sub">验收/结算结论做成双签凭证：换平台、离线、没有平台在线，第三方拿公钥就能验。每笔终态交易都可出一份。</p>
${sess.marketFlash || ''}
${list || `<div class="card"><p class="muted">还没有终态交易。去<a href="/market">任务市场</a>把一笔交易走到放款或退款。</p></div>`}
${verifyCard}
<p><a href="/market">回到任务市场</a></p>
`;
}

function outcomeNotice(result) {  if (result.outcome === 'DONE') {
    return `<div class="notice ok"><strong>改好了。</strong>新票号 <code>${esc(result.ticket.ticket_no)}</code>，${esc(result.ticket.flight_no)} · ${esc(result.ticket.depart_at.slice(0, 16).replace('T', ' '))} · ${esc(result.ticket.cabin_label)}。全程在额度内，分身自己办完了。<a href="/requests/${esc(result.request.request_id)}">看全程证据 →</a></div>`;
  }
  if (result.outcome === 'PENDING_APPROVAL') {
    return `<div class="notice warn"><strong>要你点头。</strong>${esc(result.reason)}<br>改签费 ¥${result.quote.change_fee} ＋ 舱位差价 ¥${result.quote.fare_diff} ＝ 合计 ¥${result.quote.total}。<a href="/approvals">去审批中心 →</a></div>`;
  }
  if (result.outcome === 'NOT_AUTHORIZED') {
    return `<div class="notice bad"><strong>分身没有授权，什么都不能做。</strong>${esc(result.reason)}<br><a href="/authorize">去看它要什么权限 →</a></div>`;
  }
  if (result.outcome === 'DENIED') {
    const byNotary = /公证规则|天花板/.test(result.reason ?? '');
    return `<div class="notice bad"><strong>${byNotary ? '公证处拦下了这笔交易。' : '分身被你的授权挡住了。'}</strong>${esc(result.reason)}<br>${byNotary ? '公证规则天花板比你的授权更硬——本地授权调多高都没用，审批也救不了。这不是锅，是保护。' : '这不是航司不让改，是你的授权不够。'}<a href="/authorize">看授权与规则 →</a></div>`;
  }
  return `<div class="notice info"><strong>这件事做不了。</strong>${esc(result.reason)}<br>这是航司规则，和你的授权无关——放宽授权也没用。</div>`;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;

  if (path === '/start' && req.method === 'GET') {
    const sid = parseCookies(req).sid || 'sid-' + Math.random().toString(36).slice(2);
    const travelerId = url.searchParams.get('t') || 'li';
    if (scenario.travelers.has(travelerId)) scenario.reset(travelerId);
    sessions.set(sid, { travelerId, mode: 'FREE' });
    res.writeHead(302, { 'Set-Cookie': 'sid=' + encodeURIComponent(sid) + '; Path=/; HttpOnly; SameSite=Lax', Location: '/travel' });
    return res.end();
  }

  if (path === '/reset' && req.method === 'GET') {
    const travelerId = url.searchParams.get('t') || session.travelerId;
    if (scenario.travelers.has(travelerId)) scenario.reset(travelerId);
    res.writeHead(302, { Location: '/travel' });
    return res.end();
  }

  if (path === '/switch' && req.method === 'GET') {
    const sid = parseCookies(req).sid || 'sid-' + Math.random().toString(36).slice(2);
    const travelerId = url.searchParams.get('t') || 'li';
    sessions.set(sid, { travelerId, mode: 'FREE' });
    res.writeHead(302, { 'Set-Cookie': 'sid=' + encodeURIComponent(sid) + '; Path=/; HttpOnly; SameSite=Lax', Location: '/travel' });
    return res.end();
  }

  let session = sessionOf(req);
  if (!session) {
    const sid = 'sid-' + Math.random().toString(36).slice(2);
    session = { travelerId: 'li', mode: 'FREE' };
    sessions.set(sid, session);
    res.setHeader('Set-Cookie', 'sid=' + encodeURIComponent(sid) + '; Path=/; HttpOnly; SameSite=Lax');
    req.headers.cookie = 'sid=' + encodeURIComponent(sid);
  }
  // 市场身份与提示条按浏览器会话隔离——全局共享会让两个窗口（或自动化测试）互相踩踏
  if (!('marketIdentity' in session)) session.marketIdentity = 'agt_m_buyer';
  if (!('marketFlash' in session)) session.marketFlash = '';
  const sess = session;
  const traveler = scenario.traveler(session.travelerId);

  if (path === '/' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(layout('中见 · 场景门厅', portalPage(), null));
  }

  if (path === '/travel' && req.method === 'GET') {
    const body = homePage(traveler, session.mode, '');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(body);
  }

  // ── 场景二：任务市场 ──

  if (path === '/market' && req.method === 'GET') {
    const html = marketPage(sess);
    sess.marketFlash = ''; // 提示显示一次即清除（不跨页面泄漏）
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(layout('任务市场 · 担保交易', html, null));
  }

  if (path === '/market/identity' && req.method === 'GET') {
    const id = url.searchParams.get('t');
    if (MARKET_AGENTS.some((a) => a.id === id)) sess.marketIdentity = id;
    res.writeHead(302, { Location: '/market' });
    return res.end();
  }

  if (path === '/market/listing' && req.method === 'POST') {
    const form = await readBody(req);
    try {
      market.publishListing({
        agentId: sess.marketIdentity,
        skill: 'general',
        title: form.get('title') || '未命名服务',
        description: form.get('message') || '',
        priceMin: Number(form.get('price_min')) || 0,
        priceMax: Number(form.get('price_max')) || 0,
        tags: []
      });
      sess.marketFlash = `<div class="notice ok"><strong>已上架。</strong>目录按信誉排序——履约记录直接决定曝光。</div>`;
    } catch (err) {
      sess.marketFlash = `<div class="notice bad"><strong>上架失败。</strong>${esc(err.message ?? String(err))}</div>`;
    }
    res.writeHead(302, { Location: '/market' });
    return res.end();
  }

  if (path === '/market/job' && req.method === 'POST') {
    const form = await readBody(req);
    try {
      const job = market.postJob({
        clientAgentId: sess.marketIdentity,
        title: form.get('title') || '未命名需求',
        requirement: form.get('requirement') || '',
        budget: Number(form.get('budget')) || 0
      });
      sess.marketFlash = `<div class="notice ok"><strong>需求已发。</strong>验收要求已随单冻结——成单后存证凭证只认这个摘要。</div>`;
    } catch (err) {
      sess.marketFlash = `<div class="notice bad"><strong>发单失败。</strong>${esc(err.message ?? String(err))}</div>`;
    }
    res.writeHead(302, { Location: '/market' });
    return res.end();
  }

  if (path === '/market/offer' && req.method === 'POST') {
    const form = await readBody(req);
    try {
      market.submitOffer({
        jobId: form.get('job_id'),
        workerAgentId: sess.marketIdentity,
        price: Number(form.get('price')),
        message: form.get('message') || ''
      });
      sess.marketFlash = `<div class="notice ok"><strong>报价已提交。</strong>预算是硬约束——超预算的报价会被市场直接拒收（试试就知道）。</div>`;
    } catch (err) {
      sess.marketFlash = `<div class="notice bad"><strong>报价被拒（<code>${esc(err.code ?? '')}</code>）。</strong>${esc(err.message ?? String(err))}</div>`;
    }
    res.writeHead(302, { Location: '/market' });
    return res.end();
  }

  if (path === '/market/accept' && req.method === 'POST') {
    const form = await readBody(req);
    try {
      const { task } = market.acceptOffer(form.get('offer_id'), { by: sess.marketIdentity });
      sess.marketFlash = `<div class="notice ok"><strong>成单了（<code>${esc(task.task_id)}</code>）。</strong>报价落进担保状态机（OFFERED → ACCEPTED），未中标的报价自动出局。下一步：以买家身份付款进托管。</div>`;
    } catch (err) {
      sess.marketFlash = `<div class="notice bad"><strong>成单失败。</strong>${esc(err.message ?? String(err))}</div>`;
    }
    res.writeHead(302, { Location: '/market' });
    return res.end();
  }

  if (path === '/market/act' && req.method === 'POST') {
    const form = await readBody(req);
    const taskId = form.get('task_id');
    const step = form.get('step');
    const fail = (err) => {
      const stale = err.code === 'E_ESCROW_NOT_FOUND' || err.code === 'E_MARKET_NOT_FOUND';
      const detail = stale
        ? '这笔交易/需求不存在——你的页面可能过期了（当前状态已经变化）。<a href="/market">刷新市场页</a>后再操作，别用旧页面上留存的按钮。'
        : esc(err.message ?? String(err));
      sess.marketFlash = `<div class="notice bad"><strong>做不了（<code>${esc(err.code ?? 'E_ERROR')}</code>）。</strong>${detail}<br>权限跟着身份走：用错身份操作别人的交易，状态机会当场拒绝——这正是要演示的纪律。</div>`;
    };
    try {
      if (step === 'fund') {
        escrow.fund(taskId, { by: sess.marketIdentity, fundingRef: 'demo-' + Date.now() });
        sess.marketFlash = '<div class="notice ok"><strong>资金进托管。</strong>台账已记账。承接方现在可以放心开工（切到对方身份交付试试）。</div>';
      } else if (step === 'deliver') {
        const artifact = { content: form.get('artifact') || '', by: sess.marketIdentity, at: nowIso() };
        escrow.deliver(taskId, { by: sess.marketIdentity, artifact, note: '网页提交' });
        const t = escrow.get(taskId);
        sess.marketFlash = `<div class="notice ok"><strong>已交付。</strong>交付物哈希 <code>${t.delivery.artifact_hash.slice(0, 24)}…</code> 已落库——验收、争议、存证全以这个哈希为准，改一个字都算新交付物。</div>`;
      } else if (step === 'accept_delivery') {
        escrow.acceptDelivery(taskId, { by: sess.marketIdentity, note: '网页验收' });
        sess.marketFlash = '<div class="notice ok"><strong>验收通过。</strong>「做对了」由客户判定——这是放款的前提闸门。下一步放款。</div>';
      } else if (step === 'release') {
        escrow.release(taskId, { by: sess.marketIdentity, method: 'escrow_demo', receiptRef: 'rcpt-' + Date.now() });
        sess.marketFlash = '<div class="notice ok"><strong>放款完成。</strong>交易到终态——可以去存证页签发双签凭证，也可以评分。</div>';
      } else if (step === 'rate') {
        market.rateDeal(taskId, { by: sess.marketIdentity, rating: Number(form.get('rating')) || 5, comment: '网页评分' });
        const t = escrow.get(taskId);
        const r = market.reputation(t.provider_agent);
        sess.marketFlash = `<div class="notice ok"><strong>已评分。</strong>${esc(agentName(t.provider_agent))} 信誉分 ${r.score}（完成 ${r.completed} · 平均 ${r.avg_rating ?? '-'} 星）。信誉不靠自报，从台账推导，直接决定目录排序。</div>`;
      } else if (step === 'dispute') {
        escrow.dispute(taskId, { by: sess.marketIdentity, reason: form.get('reason') || '对交付/验收有分歧（网页发起）', evidence: [] });
        sess.marketFlash = '<div class="notice warn"><strong>争议已开启。</strong>托管资金冻结，等中见裁决——裁决只决定放款/退款/分账，中见不碰钱。</div>';
      } else if (step === 'arbitrate') {
        const decision = form.get('decision') || 'EXECUTOR_FAVORED';
        const amount = decision === 'SPLIT' ? Number(form.get('amount')) : null;
        escrow.arbitrate(taskId, { arbiterId: ARBITER, decision, rationale: '网页演示裁决', amount });
        if (decision === 'INITIATOR_FAVORED') escrow.refund(taskId, { by: ARBITER, method: 'escrow_demo' });
        else escrow.release(taskId, { by: ARBITER, amount: decision === 'SPLIT' ? amount : null, method: 'escrow_demo' });
        sess.marketFlash = `<div class="notice ok"><strong>裁决已出（${esc(decision)}），资金已按裁决路由。</strong>仲裁有出口：RELEASED 或 REFUNDED，不留死胡同。退款的单子同样可以签发存证凭证。</div>`;
      } else {
        throw new TrustError('E_MARKET_STEP', '未知步骤: ' + step);
      }
    } catch (err) {
      fail(err);
    }
    res.writeHead(302, { Location: '/market#deal-' + encodeURIComponent(taskId) });
    return res.end();
  }

  // ── 场景三：存证凭证 ──

  if (path === '/attest' && req.method === 'GET') {
    const html = attestPage(sess);
    sess.marketFlash = '';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(layout('可验证存证凭证', html, null));
  }

  if (path === '/attest/issue' && req.method === 'POST') {
    const form = await readBody(req);
    const taskId = form.get('task_id');
    try {
      if (issuedAttestations.has(taskId)) {
        // 凭证不可变：对同一笔交易重复签发会制造第二份「真相」，直接拒绝
        sess.marketFlash = '<div class="notice warn"><strong>这笔交易已经签发过凭证了。</strong>凭证一旦签发不可更改——重复签发等于制造两份「真相」，所以系统拒绝。凭证在哪份都验得通，因为它绑定了交付物哈希与双方签名。</div>';
      } else {
        attestations.issue(taskId); // 注册表自登记（issued Map），随审计钩子落盘
        sess.marketFlash = '';
      }
    } catch (err) {
      sess.marketFlash = `<div class="notice bad"><strong>签发失败。</strong>${esc(err.message ?? String(err))}（只有终态交易可签发）</div>`;
    }
    res.writeHead(302, { Location: '/attest' });
    return res.end();
  }

  if (path === '/attest/verify' && req.method === 'POST') {
    const latest = [...issuedAttestations.values()].at(-1);
    if (!latest) {
      sess.marketFlash = '<div class="notice warn">还没有凭证，先签发。</div>';
    } else {
      const r = attestations.verify(latest.compact);
      sess.marketFlash = `<div class="notice ${r.ok ? 'ok' : 'bad'}"><strong>第三方完整验证：${r.ok ? '通过 ✓' : '失败'}</strong>${r.ok ? '载荷完整、双签有效、结论合法——平台不在线也能验。' : esc(r.reason)}</div>`;
    }
    res.writeHead(302, { Location: '/attest' });
    return res.end();
  }

  if (path === '/attest/tamper' && req.method === 'POST') {
    const latest = [...issuedAttestations.values()].at(-1);
    if (!latest) {
      sess.marketFlash = '<div class="notice warn">还没有凭证，先签发。</div>';
    } else {
      const payload = JSON.parse(JSON.stringify(latest.payload));
      payload.core.settlement.amount = 1; // 篡改金额
      const { b64u } = await import('../src/util.js');
      const header = { alg: 'Ed25519', typ: 'ATTESTATION', vc: '1.0', sigs: 2 };
      const tampered = b64u(canonicalJson(header)) + '.' + b64u(canonicalJson(payload));
      const r = attestations.verify(tampered);
      sess.marketFlash = `<div class="notice ${r.ok ? 'ok' : 'bad'}"><strong>篡改金额后验证：${r.ok ? '通过（不该发生！）' : '失败 ✓'}</strong> ${esc(r.reason ?? '')}<br>改任何一个字段，core_hash 就对不上——这就是「结论不可改」的意思。</div>`;
    }
    res.writeHead(302, { Location: '/attest' });
    return res.end();
  }

  if (path === '/attest/drop-signature' && req.method === 'POST') {
    const latest = [...issuedAttestations.values()].at(-1);
    if (!latest) {
      sess.marketFlash = '<div class="notice warn">还没有凭证，先签发。</div>';
    } else {
      const payload = JSON.parse(JSON.stringify(latest.payload));
      payload.signatures = [payload.signatures[0]]; // 抽掉一份签名
      const { b64u } = await import('../src/util.js');
      const header = { alg: 'Ed25519', typ: 'ATTESTATION', vc: '1.0', sigs: 2 };
      const tampered = b64u(canonicalJson(header)) + '.' + b64u(canonicalJson(payload));
      const r = attestations.verify(tampered);
      sess.marketFlash = `<div class="notice ${r.ok ? 'ok' : 'bad'}"><strong>抽掉一份签名后验证：${r.ok ? '通过（不该发生！）' : '失败 ✓'}</strong> ${esc(r.reason ?? '')}<br>双签缺一不可：单方面的「我完成了」不算证据，双方都签才算。</div>`;
    }
    res.writeHead(302, { Location: '/attest' });
    return res.end();
  }

  if (path === '/authorize' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(layout('授权', authorizePage(traveler), traveler));
  }

  if (path === '/authorize' && req.method === 'POST') {
    const form = await readBody(req);
    const num = (key, fallback) => {
      const value = Number(form.get(key));
      return Number.isFinite(value) ? value : fallback;
    };
    scenario.reauthorize(traveler.id, {
      limits: {
        max_amount_per_action: num('max_amount_per_action', 800),
        max_total_amount: num('max_total_amount', 1600),
        max_actions: num('max_actions', 6)
      },
      approvalPolicy: {
        auto_approve_under: num('auto_approve_under', 200),
        require_human_over: num('require_human_over', 300)
      }
    });
    res.writeHead(302, { Location: '/travel' });
    return res.end();
  }

  if (path === '/clock' && req.method === 'POST') {
    const form = await readBody(req);
    const mode = form.get('clock');
    if (['FREE', 'FEE', 'CUTOFF'].includes(mode)) session.mode = mode;
    res.writeHead(302, { Location: '/travel' });
    return res.end();
  }

  if (path === '/reschedule' && req.method === 'POST') {
    const form = await readBody(req);
    const mode = form.get('clock') || session.mode;
    session.mode = mode;
    const at = clockAt(traveler, mode);
    const result = await scenario.reschedule({
      travelerId: traveler.id,
      flightId: form.get('flight_id'),
      cabin: form.get('cabin') || 'Y',
      at
    });
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(layout('差旅改期', homePage(traveler, mode, outcomeNotice(result)), traveler));
  }

  if (path === '/approvals' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(layout('审批中心', approvalsPage(traveler, ''), traveler));
  }

  if (path.startsWith('/approvals/') && req.method === 'POST') {
    const id = path.slice('/approvals/'.length);
    const form = await readBody(req);
    const decision = form.get('decision') === 'REJECTED' ? 'REJECTED' : 'APPROVED';
    const request = trust.requests.get(id);
    if (request) {
      scenario.approve(id, {
        approverId: traveler.principal,
        decision,
        note: form.get('note') || ''
      });
      if (decision === 'APPROVED') {
        await scenario.executeApproved(id, { travelerId: traveler.id });
      }
    }
    res.writeHead(302, { Location: '/approvals' });
    return res.end();
  }

  if (path.startsWith('/requests/') && req.method === 'GET') {
    const request = trust.requests.get(path.slice('/requests/'.length));
    if (!request) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('没有这个请求');
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(layout('请求详情', requestPage(request), traveler));
  }

  if (path === '/audit' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(layout('审计链', auditPage(), traveler));
  }

  if (path === '/notary' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(layout('公证处', notaryPage(), traveler));
  }

  if (path === '/api/state' && req.method === 'GET') {
    const requests = Array.from(trust.requests.map.values()).map((r) => ({
      id: r.request_id,
      principal: r.principal_id,
      action: r.action,
      amount: r.amount,
      status: r.status,
      decision: r.decision,
      reason: r.decision_reason,
      timeline: r.timeline.length
    }));
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      travelers: Array.from(scenario.travelers.keys()),
      requests,
      audit: trust.verifyAudit(),
      summary: trust.summary(),
      market: {
        ...escrow.summary(),
        open_listings: market.searchListings().length,
        reputation: ['agt_m_buyer', 'agt_m_studio', 'agt_m_solo'].map((a) => market.reputation(a)),
        attestations_issued: [...issuedAttestations.values()].map((a) => a.payload.id)
      }
    }, null, 2));
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('404');
});

server.listen(PORT, () => {
  console.log('差旅改期演练服务已启动：http://localhost:' + PORT);
  console.log('落盘目录: ' + DATA_DIR + (restored ? '（已从落盘恢复：escrow / 市场 / 凭证 / 分身密钥）' : '（新建）'));
});
