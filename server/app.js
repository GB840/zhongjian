import http from 'node:http';
import { TrustLayer, TrustNotary } from '../src/index.js';
import { EscrowRegistry, TaskMarket, AttestationRegistry, ESCROW_TRANSITIONS } from '../src/index.js';
import { TravelScenario, CABIN_LABEL, NOTARY_RULE_LIMITS } from '../src/scenarios/travel.js';
import { nowIso, sha256, canonicalJson } from '../src/util.js';

const PORT = Number(process.env.PORT || 8787);
const trust = new TrustLayer();
const notary = new TrustNotary();
const scenario = new TravelScenario({ trust, notary });
const sessions = new Map();

// ── 场景二：任务市场 · 担保交易 · 存证凭证（三方：采购分身 / 设计工作室分身 / 独立设计师分身） ──
const mAnchorBuyer = trust.anchors.register({ anchorId: 'anc_m_buyer', type: 'enterprise_credit', subjectRef: 'P_采购部', provider: 'demo-kyc', verified: true });
const mAnchorStudio = trust.anchors.register({ anchorId: 'anc_m_studio', type: 'enterprise_credit', subjectRef: 'P_设计工作室', provider: 'demo-kyc', verified: true });
const mAnchorSolo = trust.anchors.register({ anchorId: 'anc_m_solo', type: 'mobile_realname', subjectRef: 'P_自由设计师', provider: 'demo-kyc', verified: true });
const buyerAgent = trust.agents.create({ agentId: 'agt_m_buyer', name: '采购部分身', ownerPrincipalId: 'P_采购部', anchorId: mAnchorBuyer.anchor_id, capabilities: ['post_job', 'review_delivery'] });
const studioAgent = trust.agents.create({ agentId: 'agt_m_studio', name: '设计工作室分身', ownerPrincipalId: 'P_设计工作室', anchorId: mAnchorStudio.anchor_id, capabilities: ['design', 'deliver'] });
const soloAgent = trust.agents.create({ agentId: 'agt_m_solo', name: '自由设计师分身', ownerPrincipalId: 'P_自由设计师', anchorId: mAnchorSolo.anchor_id, capabilities: ['design', 'deliver'] });
const escrow = new EscrowRegistry({ audit: trust.audit, agents: trust.agents });
const market = new TaskMarket({ audit: trust.audit, agents: trust.agents, escrow });
const attestations = new AttestationRegistry({ escrow, agents: trust.agents, audit: trust.audit });
market.publishListing({ agentId: 'agt_m_studio', skill: 'brand_design', title: '品牌视觉全套（logo + VI 手册）', description: '两轮修改，交付源文件', priceMin: 8000, priceMax: 12000, tags: ['设计', '品牌'] });
market.publishListing({ agentId: 'agt_m_solo', skill: 'brand_design', title: '轻量 logo 设计', description: '单价低，适合预算紧张的需求', priceMin: 3000, priceMax: 4500, tags: ['设计', 'logo'] });
const seedJob = market.postJob({ clientAgentId: 'agt_m_buyer', title: '为新品设计 logo 与基础 VI', requirement: '交付：logo 源文件 + 标准色卡 + 字体规范；两轮修改', budget: 9000, tags: ['设计'] });
market.submitOffer({ jobId: seedJob.job_id, workerAgentId: 'agt_m_studio', price: 8800, message: '全套 VI 经验，10 天交付', etaDays: 10 });
market.submitOffer({ jobId: seedJob.job_id, workerAgentId: 'agt_m_solo', price: 4200, message: '轻量方案，5 天交付', etaDays: 5 });
let marketDealId = null;
let marketFlash = '';
let lastAttestation = null;
const MARKET_DELIVERABLE = {
  files: ['logo_primary.svg', 'logo_mono.svg', 'colors.json', 'typography.md'],
  rounds_used: 2,
  note: '含两轮修改记录'
};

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

function marketPage() {
  const listings = market.searchListings().map((l) =>
    `<tr><td>${esc(l.title)}</td><td>${esc(l.agent_id)} ${repTag(l.agent_id)}</td><td>¥${l.price_min} – ¥${l.price_max}</td></tr>`
  ).join('');
  const job = market.jobs.get(seedJob.job_id);
  const offers = market.offersOf(seedJob.job_id).map((o) =>
    `<tr><td>${esc(o.worker_agent)} ${repTag(o.worker_agent)}</td><td>¥${o.price}</td><td>${esc(o.message)}</td><td><span class="tag ${o.status === 'ACCEPTED' ? 'ok' : o.status === 'PENDING' ? 'warn' : ''}">${esc(o.status)}</span></td></tr>`
  ).join('');
  const deal = marketDealId ? escrow.get(marketDealId) : null;

  const stateActions = (() => {
    if (!deal) {
      return `<form method="post" action="/market/action"><input type="hidden" name="step" value="accept"><div class="actions"><button class="primary" type="submit">采购部分身：接受报价（成单 → 进担保交易）</button></div><p class="muted">接受的那一刻，报价落进 Escrow 状态机，另一家未中标的报价自动出局——全部写进审计链。</p></form>`;
    }
    const flow = {
      ACCEPTED: { step: 'fund', label: '采购部分身：付款进托管', hint: '钱不直接给对方，进 Escrow 托管账本；承接方看到托管了才开工。' },
      FUNDED: { step: 'deliver', label: '工作室分身：交付成果', hint: '交付物立即算哈希入库——之后验收、争议、存证全部以这个哈希为准。' },
      DELIVERED: { step: 'accept_delivery', label: '采购部分身：验收通过', hint: '「做对了」由客户判定，这是放款的前提闸门。' },
      ACCEPTED_DELIVERY: { step: 'release', label: '采购部分身：放款', hint: '托管资金释放给承接方，台账记账，全链可审计。' }
    };
    const act = flow[deal.status];
    let html = act
      ? `<form method="post" action="/market/action"><input type="hidden" name="step" value="${act.step}"><div class="actions"><button class="primary" type="submit">${act.label}</button></div><p class="muted">${act.hint}</p></form>`
      : '';
    if (deal.status === 'RELEASED') {
      const rated = (market.ratings.get(deal.task_id) ?? []).some((r) => r.rater === 'agt_m_buyer');
      html += `<form method="post" action="/market/action"><input type="hidden" name="step" value="rate"><div class="actions"><button type="submit" ${rated ? 'disabled' : ''}>采购部分身：给这次合作评分（进信誉）</button></div></form>
      <div class="actions"><a href="/attest"><button class="primary">把这笔交易做成可带走的存证凭证 →</button></a></div>`;
    }
    return html;
  })();

  const transitions = deal ? (ESCROW_TRANSITIONS[deal.status] ?? []) : [];
  const timelineRows = deal ? deal.timeline.map((t) =>
    `<tr><td>${esc(t.at.slice(11, 19))}</td><td>${esc(t.event)}</td><td><code>${esc(JSON.stringify(t.detail).slice(0, 110))}</code></td></tr>`
  ).join('') : '';
  const ledgerRows = deal ? escrow.ledgerOf(deal.task_id).map((l) =>
    `<tr><td>${esc(l.at.slice(11, 19))}</td><td>${esc(l.event)}</td><td>¥${l.amount}</td><td>托管中 ¥${l.held}</td></tr>`
  ).join('') : '';

  const dealCard = deal
    ? `
<div class="card">
  <h2 style="margin-top:0">当前交易 · ${esc(deal.title)}</h2>
  <div class="row"><span class="k">状态</span><span class="v"><span class="tag ok">${esc(deal.status)}</span> 可走下一步：${transitions.map((t) => `<span class="tag">${esc(t)}</span>`).join(' ') || '终态'}</span></div>
  <div class="row"><span class="k">客户 → 承接方</span><span class="v">${esc(deal.client_agent)} → ${esc(deal.provider_agent)}</span></div>
  <div class="row"><span class="k">金额</span><span class="v">¥${deal.amount}（验收规则已随单冻结：<code>${esc(JSON.stringify(deal.acceptance).slice(0, 60))}…</code>）</span></div>
  ${deal.delivery ? `<div class="row"><span class="k">交付物哈希</span><span class="v"><code>${esc(deal.delivery.artifact_hash.slice(0, 32))}…</code></span></div>` : ''}
  ${deal.settlement ? `<div class="row"><span class="k">结算</span><span class="v">${esc(deal.settlement.outcome)} · ¥${deal.settlement.amount} → ${esc(deal.settlement.payee)}</span></div>` : ''}
  <div class="row"><span class="k">接单方信誉（实时推导）</span><span class="v">${repTag(deal.provider_agent)}</span></div>
</div>
<div class="card">${stateActions}</div>
${timelineRows ? `<div class="card"><h2 style="margin-top:0">交易时间线（写进审计哈希链）</h2><table><thead><tr><th>时间</th><th>事件</th><th>详情</th></tr></thead><tbody>${timelineRows}</tbody></table></div>` : ''}
${ledgerRows ? `<div class="card"><h2 style="margin-top:0">托管台账</h2><table><thead><tr><th>时间</th><th>事件</th><th>金额</th><th>托管余额</th></tr></thead><tbody>${ledgerRows}</tbody></table></div>` : ''}
`
    : '';

  return `
<h1>任务市场 · 担保交易</h1>
<p class="sub">两边分身互相不认识：市场只做「发现与撮合」，钱走托管，信誉从台账推导。</p>
${marketFlash || ''}
<div class="card">
  <h2 style="margin-top:0">卖方目录（按信誉排序）</h2>
  <table><thead><tr><th>服务</th><th>承接方</th><th>价格区间</th></tr></thead><tbody>${listings}</tbody></table>
</div>
<div class="card">
  <h2 style="margin-top:0">需求板 · ${esc(job.title)}（预算 ¥${job.budget}）</h2>
  <p class="muted">验收要求（成单时冻结）：<code>${esc(job.requirement)}</code></p>
  <table><thead><tr><th>报价方</th><th>报价</th><th>说明</th><th>状态</th></tr></thead><tbody>${offers}</tbody></table>
</div>
${dealCard}
<div class="card">
  <form method="post" action="/market/action"><input type="hidden" name="step" value="reset"><div class="actions"><button type="submit">重置本场景</button></div></form>
</div>
`;
}

function attestPage() {
  const deal = marketDealId ? escrow.get(marketDealId) : null;
  const attestable = deal && ['RELEASED', 'REFUNDED'].includes(deal.status);
  const compact = lastAttestation?.compact ?? '';
  const form = attestable
    ? `<div class="card">
        <h2 style="margin-top:0">第一步：签发</h2>
        <p class="muted">交易已到终态 <span class="tag ok">${esc(deal.status)}</span>。签发会把「结论 + 交付物哈希 + 验收规则摘要」打包成核心载荷，由交易双方各自的私钥对载荷哈希签名——私钥不出终端。</p>
        <form method="post" action="/attest/issue"><div class="actions"><button class="primary" type="submit">双方签发存证凭证</button></div></form>
      </div>`
    : `<div class="card"><h2 style="margin-top:0">第一步：签发</h2><p class="muted">还没有可签发的终态交易。先去 <a href="/market">任务市场</a> 把一笔交易走到放款（RELEASED）或退款（REFUNDED）。</p></div>`;

  const payloadCard = lastAttestation
    ? `
<div class="card">
  <h2 style="margin-top:0">第二步：看看凭证里有什么</h2>
  <div class="row"><span class="k">凭证 ID</span><span class="v"><code>${esc(lastAttestation.payload.id)}</code></span></div>
  <div class="row"><span class="k">结论</span><span class="v">${esc(lastAttestation.payload.core.outcome)} · ¥${lastAttestation.payload.core.settlement.amount}</span></div>
  <div class="row"><span class="k">核心载荷哈希</span><span class="v"><code>${esc(lastAttestation.payload.core_hash.slice(0, 32))}…</code></span></div>
  <div class="row"><span class="k">双签</span><span class="v">${lastAttestation.payload.signatures.map((s) => `<code>${esc(s.by)}</code>`).join(' + ')}</span></div>
  <div class="row"><span class="k">交付物绑定</span><span class="v"><code>${esc((lastAttestation.payload.core.deliverable?.artifact_hash ?? '').slice(0, 32))}…</code>（验收结论与交付物不可分离）</span></div>
  <label>凭证全文（可复制带走——离线后任何第三方都能验）</label>
  <textarea readonly rows="5" style="width:100%;font-family:ui-monospace,Consolas,monospace;font-size:12px">${esc(compact)}</textarea>
</div>
<div class="card">
  <h2 style="margin-top:0">第三步：验证</h2>
  <div class="actions">
    <form method="post" action="/attest/verify" style="display:inline"><button type="submit">第三方完整验证</button></form>
    <form method="post" action="/attest/tamper" style="display:inline"><button class="danger" type="submit">篡改金额再验（应失败）</button></form>
    <form method="post" action="/attest/drop-signature" style="display:inline"><button class="danger" type="submit">抽掉一份签名再验（应失败）</button></form>
  </div>
</div>`
    : '';

  return `
<h1>可验证存证凭证</h1>
<p class="sub">验收/结算结论做成双签凭证：换平台、离线、没有平台在线，第三方拿公钥就能验。</p>
${marketFlash || ''}
${form}
${payloadCard}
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
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(layout('任务市场 · 担保交易', marketPage(), null));
  }

  if (path === '/market/action' && req.method === 'POST') {
    const form = await readBody(req);
    const step = form.get('step');
    marketFlash = '';
    const fail = (err) => {
      marketFlash = `<div class="notice bad"><strong>做不了。</strong>${esc(err.message ?? String(err))}</div>`;
    };
    try {
      if (step === 'reset') {
        marketDealId = null;
        lastAttestation = null;
        marketFlash = '<div class="notice info">本场景已重置（审计链记录保留——链只追加，这本身就是演示的一部分）。</div>';
      } else if (step === 'accept') {
        const pending = market.offersOf(seedJob.job_id).find((o) => o.worker_agent === 'agt_m_studio' && o.status === 'PENDING');
        if (!pending) throw new Error('工作室的报价不在待定状态（可能已成单）。重置场景可重新演练。');
        const { task } = market.acceptOffer(pending.offer_id, { by: 'agt_m_buyer' });
        marketDealId = task.task_id;
        marketFlash = `<div class="notice ok"><strong>成单了。</strong>报价落进 Escrow 状态机（OFFERED → ACCEPTED），另一家的报价自动出局。市场不碰钱——接下来资金进托管。</div>`;
      } else if (step === 'fund') {
        escrow.fund(marketDealId, { by: 'agt_m_buyer', fundingRef: 'demo-fund-001' });
        marketFlash = '<div class="notice ok"><strong>资金进托管。</strong>台账已记账：ESCROW_FUNDED。承接方现在可以放心开工。</div>';
      } else if (step === 'deliver') {
        escrow.deliver(marketDealId, { by: 'agt_m_studio', artifact: MARKET_DELIVERABLE, note: '交付源文件与 VI 规范' });
        const task = escrow.get(marketDealId);
        marketFlash = `<div class="notice ok"><strong>已交付。</strong>交付物哈希 <code>${task.delivery.artifact_hash.slice(0, 24)}…</code> 已落库——之后验收、争议、存证全部以这个哈希为准。</div>`;
      } else if (step === 'accept_delivery') {
        escrow.acceptDelivery(marketDealId, { by: 'agt_m_buyer', note: '源文件齐全，两轮修改完成' });
        marketFlash = '<div class="notice ok"><strong>验收通过。</strong>这是放款的前提闸门——「做对了」由客户判定。</div>';
      } else if (step === 'release') {
        escrow.release(marketDealId, { by: 'agt_m_buyer', method: 'escrow_demo', receiptRef: 'rcpt-demo-001' });
        marketFlash = '<div class="notice ok"><strong>放款完成。</strong>托管资金释放给承接方，交易到终态 RELEASED——现在可以评分、签发存证凭证。</div>';
      } else if (step === 'rate') {
        market.rateDeal(marketDealId, { by: 'agt_m_buyer', rating: 5, comment: '交付准时，源文件规范' });
        const r = market.reputation('agt_m_studio');
        marketFlash = `<div class="notice ok"><strong>已评分。</strong>工作室分身信誉分 ${r.score}（完成 ${r.completed} · 平均 ${r.avg_rating} 星）。信誉不靠自报，从 escrow 台账 + 评分推导。</div>`;
      } else {
        throw new Error('未知步骤: ' + step);
      }
    } catch (err) {
      fail(err);
    }
    res.writeHead(302, { Location: '/market' });
    return res.end();
  }

  // ── 场景三：存证凭证 ──

  if (path === '/attest' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(layout('可验证存证凭证', attestPage(), null));
  }

  if (path === '/attest/issue' && req.method === 'POST') {
    try {
      lastAttestation = attestations.issue(marketDealId);
      marketFlash = '';
    } catch (err) {
      marketFlash = `<div class="notice bad"><strong>签发失败。</strong>${esc(err.message ?? String(err))}（先去任务市场把交易走到终态）</div>`;
    }
    res.writeHead(302, { Location: '/attest' });
    return res.end();
  }

  if (path === '/attest/verify' && req.method === 'POST') {
    if (!lastAttestation) {
      marketFlash = '<div class="notice warn">还没有凭证，先签发。</div>';
    } else {
      const r = attestations.verify(lastAttestation.compact);
      marketFlash = `<div class="notice ${r.ok ? 'ok' : 'bad'}"><strong>第三方完整验证：${r.ok ? '通过 ✓' : '失败'}</strong>${r.ok ? '载荷完整、双签有效、结论合法——平台不在线也能验。' : esc(r.reason)}</div>`;
    }
    res.writeHead(302, { Location: '/attest' });
    return res.end();
  }

  if (path === '/attest/tamper' && req.method === 'POST') {
    if (!lastAttestation) {
      marketFlash = '<div class="notice warn">还没有凭证，先签发。</div>';
    } else {
      const payload = JSON.parse(JSON.stringify(lastAttestation.payload));
      payload.core.settlement.amount = 1; // 篡改金额
      const { b64u } = await import('../src/util.js');
      const header = { alg: 'Ed25519', typ: 'ATTESTATION', vc: '1.0', sigs: 2 };
      const tampered = b64u(canonicalJson(header)) + '.' + b64u(canonicalJson(payload));
      const r = attestations.verify(tampered);
      marketFlash = `<div class="notice ${r.ok ? 'ok' : 'bad'}"><strong>篡改金额后验证：${r.ok ? '通过（不该发生！）' : '失败 ✓'}</strong> ${esc(r.reason ?? '')}<br>改任何一个字段，core_hash 就对不上——这就是「结论不可改」的意思。</div>`;
    }
    res.writeHead(302, { Location: '/attest' });
    return res.end();
  }

  if (path === '/attest/drop-signature' && req.method === 'POST') {
    if (!lastAttestation) {
      marketFlash = '<div class="notice warn">还没有凭证，先签发。</div>';
    } else {
      const payload = JSON.parse(JSON.stringify(lastAttestation.payload));
      payload.signatures = [payload.signatures[0]]; // 抽掉一份签名
      const { b64u } = await import('../src/util.js');
      const header = { alg: 'Ed25519', typ: 'ATTESTATION', vc: '1.0', sigs: 2 };
      const tampered = b64u(canonicalJson(header)) + '.' + b64u(canonicalJson(payload));
      const r = attestations.verify(tampered);
      marketFlash = `<div class="notice ${r.ok ? 'ok' : 'bad'}"><strong>抽掉一份签名后验证：${r.ok ? '通过（不该发生！）' : '失败 ✓'}</strong> ${esc(r.reason ?? '')}<br>双签缺一不可：单方面的「我完成了」不算证据，双方都签才算。</div>`;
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
    res.writeHead(302, { Location: '/' });
    return res.end();
  }

  if (path === '/clock' && req.method === 'POST') {
    const form = await readBody(req);
    const mode = form.get('clock');
    if (['FREE', 'FEE', 'CUTOFF'].includes(mode)) session.mode = mode;
    res.writeHead(302, { Location: '/' });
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
        attestation_issued: lastAttestation ? lastAttestation.payload.id : null
      }
    }, null, 2));
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('404');
});

server.listen(PORT, () => {
  console.log('差旅改期演练服务已启动：http://localhost:' + PORT);
});
