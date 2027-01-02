# 中见 ZhongJian —— AI 分身信任层（最小方案）

> 分身办事，真人主权，公证锚定。
> 名取自传统契约文化中的「中见人」：立约时的见证中间人——不偏向任何一方，只负责让约定可验证、可追溯。
> 定位（2027-01-01 校准）：**智能体身份·授权·存证层**，自定位「可验证凭证应用机构 / 应用服务机构」，
> 不碰资金清结算、不自称签发机构；市场与差旅是履约演示载体，不是上线产品。

```bash
node --test                      # 107 个用例（…+ 落盘 5 + 市场/凭证落盘 5 + 鉴权 4 + 新栈场景 6）
node examples/closed-loop.js     # 信任层闭环演示
node examples/travel-reschedule.js   # 差旅改期场景 7 个分支演示
node examples/p2p-demo.js        # 端云混合双终端演示（规则天花板/收据回签/篡改检出）
node examples/marketplace-demo.js   # escrow 担保交易演示（接单→托管→交付→验收→放款 / 争议退款）
node examples/task-market-demo.js   # 任务市场演示（挂牌→报价→成单→担保交付→评分→信誉排序）
node examples/attestation-demo.js    # 可验证存证凭证演示（双签签发→换平台离线验证→篡改检出→交付物复验）
node examples/daemon-demo.js     # 终端常驻/离线唤醒演示（对方关机投信→开机补收→回执→回签闭环）
node examples/a2a-demo.js        # A2A v1.0 跨机演示（发现→闭环→天花板→调包检出，三真实 HTTP 服务）
node examples/gate-demo.js       # Gate 接线演示（AOS 执行体执行前问判定：放行/弹真人/硬拒/验签）

node server/app.js               # 多场景门厅服务 → http://localhost:8787（/ 门厅、/travel 差旅、/market 真实交易、/attest 存证、/notary 公证处；全量落盘 data/app/）
node scripts/smoke.js            # HTTP 层冒烟测试（29 项断言，需服务已启动）

# 公证处节点（落盘 + 鉴权，重启不丢；缺 NOTARY_TOKEN 直接拒绝启动）
NOTARY_TOKEN=change-me-please node server/notary-app.js   # → http://localhost:8788（数据落 data/notary）
NOTARY_TOKEN=change-me-please GATE_TOKEN=change-me-too node server/gate-app.js  # → http://localhost:8789
```

> 服务鉴权：除 `GET /health` 外全部接口要 `Authorization: Bearer <token>`（`NOTARY_TOKEN` / `GATE_TOKEN`
> 至少 8 位）。`NotaryClient({ baseUrl, token })` 自动带头。已知边界：单节点单令牌，多租户令牌在 P1。

零依赖，Node >= 20（开发环境 v22.23.2）。断网可跑。

## 这层解决什么

当两个人的 AI 分身互相办事时，真正的问题不是"怎么让两个 AI 聊起来"——那用 A2A 或 MCP 就够了。
真正的问题是三件事：

1. **它是谁？** 这个分身背后是谁、有没有经过实名核验。
2. **它被允许做什么？** 授权范围、金额上限、有效期，能不能被传递、能不能被放大。
3. **出了事谁负责？** 谁批的、谁付的、谁裁决，能不能事后证明没被篡改。

## 三条不可让步的规则

| 规则 | 代码位置 | 行为 |
|---|---|---|
| 额度超限 = 硬拒绝 | `src/policy.js` | 审批永远不能绕过额度，超了就是 DENY |
| 子授权只能收窄 | `src/delegations.js` | 范围、额度、有效期、审批阈值都不许放大 |
| 冒充真人不可授权 | `src/delegations.js` | `send_message_as_human` 等动作在建授权时就抛错 |

再加两条：
- **对外内容必须带 AI 披露**（`src/requests.js`），对应《人工智能生成合成内容标识办法》。
- **所有关键动作进哈希链**（`src/audit.js`），改一条记录整条链立刻验不过。

## 目录

```
src/
  anchors.js         身份锚点 = 信任的根（人/组织的实名核验结果）
  agents.js          AI 分身身份 + Ed25519 密钥 + Agent Card（对齐 A2A 形状）
  credentials.js     VC-lite 可验证凭证：签发 / 验签 / 过期 / 锚点绑定
  delegations.js     授权委托：scope / 额度 / 有效期 / 白名单 / 撤销 / 传递
  policy.js          风险分级 + 审批闸门（ALLOW / REQUIRE_APPROVAL / DENY）
  requests.js        动作请求状态机 + 披露校验 + 结算 + 争议 + 仲裁
  audit.js           追加式哈希链，不可篡改
  trust.js           门面：把上面串成一条链
  notary.js          TrustNotary：公证处内核（登记簿/规则签名/收据见证/哈希锚定/邮局）
  notary-store.js    FileNotaryStore：公证处落盘（原子快照 + 密钥 0600 + 启动整链自校验）
  notary-client.js   NotaryClient：公证处 HTTP 客户端（与 TrustNotary 接口形状一致，可切换注入；支持 Bearer token）
  agentkit.js        TerminalAgent：终端侧 SDK（本地闸门+信封协议+收据回签）
  a2a.js             A2A v1.0 适配层：Agent Card 发现 + JSONRPC SendMessage，信任信封挂 Message.metadata
  gate.js            TrustGate：统一判定点（六关判定管线 + 判定签名 + 审计入链）
  escrow.js          EscrowRegistry：担保交易状态机（找活→接单→托管→交付→验收→放款/退款）
  market.js          TaskMarket：任务市场（卖方挂牌/需求板/报价/信誉排序，成单落 escrow）
  attestation.js     AttestationRegistry：可验证存证凭证（双签+交付物哈希绑定，换平台离线可验）
  mailbox.js         MailboxStore：公证处"邮局"角色（存转发离线信箱 + 在线心跳）
  daemon.js          TerminalDaemon：终端常驻服务（心跳+轮询收信+离线唤醒，两端不同时在线也能闭环）
  scenarios/
    travel.js        垂直场景：差旅改期（业务规则 + 供应商附加条件 + 重新授权）
server/app.js        差旅改期演练服务（零依赖 HTTP，6 个身份可并行演练；走新栈全链路）
server/data-layer.js 演示节点数据层装配（escrow/市场/凭证/分身密钥落盘 + 每事件同步持久化 + 篡改拒启）
server/notary-app.js trust-notary 公证处 HTTP 服务（零依赖 JSON API；Bearer 鉴权；可落盘）
server/gate-app.js   trust-gate 统一判定点 HTTP 服务（外部 agent 接线口；Bearer 鉴权）
server/auth.js       服务层鉴权（assertToken fail-fast / bearerOk 常量时间比较）
scripts/smoke.js     HTTP 层冒烟测试
test/                107 个用例
examples/            九个可运行演示
docs/
  信任层最小方案.md   完整设计（模型、状态机、合规映射、生产化路线、30 天计划）
  场景-差旅改期.md    场景设计、失败模式、真人验证脚本与判定标准
  中和架构总设计.md   三层中和架构 + 端云混合部署形态（§5.6/§5.7/§6.6）
  合规对齐表.md       六个原语 ↔ 分布式数字身份规定 / 智能体实施意见 逐条对齐（含差距清单）
  部署与接入指引.md   起节点 + 三种接入方式（进程内 SDK / HTTP / daemon 常驻）+ /evaluate 契约
```

## 端云混合拆分（2027-01-01）

按 `docs/中和架构总设计.md` §5.6 定案，信任层拆成两个形态（`npm run demo:p2p` 可看全程）：

- **`TerminalAgent`（终端侧 SDK）**：跑在用户自己的设备上——本地策略引擎 + 本地私钥 + 本地审计链。
  对手方以"远端存根"登记进本地（`agents.registerRemote`），只存对方公钥，私钥永远不离开对方终端。
- **`TrustNotary`（平台侧公证处）**：只做四件事——Agent Card 登记、授权规则签名下发、
  收据见证、审计链头哈希锚定。不碰内容、不碰动作、不持任何用户私钥。

三条硬语义（`test/split.test.js` 逐条覆盖）：

1. **规则天花板**：公证处签名的授权规则是本地闸门之上的硬边界。本地授权被改成 800，
   规则写 500 就是 500，超了在状态机启动前直接 DENY，不可审批（`requests.create` 的 `decisionOverride`）。
2. **收据双签**：执行方签收据 → 公证处存证 → 发起方验收回签；同一请求出现两份不同收据当场检出
   （`E_RECEIPT_CONFLICT`）。
3. **锚定防篡改**：本地审计链头锚定公证处；本地链被重写后同 seq 异哈希 → `E_ANCHOR_CONFLICT`。
   防不住作恶第一秒，但作恶必留痕、必被检出。

公证处有两种注入形态（接口形状一致，测试里两种都覆盖）：

- **进程内对象**（`TrustNotary`，`test/split.test.js`）——单机演练用；
- **HTTP 服务**（`server/notary-app.js` + `NotaryClient`，`test/notary-http.test.js`）——
  写操作全走 HTTP，公证处是唯一事实源，冲突（异钥登记 / 锚点冲突 / 收据冲突）由服务端当场返回；
  读操作走本地缓存（跨终端前 `pullAgent` / `pullReceipt` 预热）；
  **规则验签在终端本地完成**——公钥来自 `/health` 下发，不信任服务器"对自己签名的自述"。

跨终端信封协议五关验签：登记簿公钥比对 → 发起方签名 → 载荷摘要一致 → 规则天花板 → AI 披露指名执行方。

## 核心概念速览

```js
const trust = new TrustLayer();

// 1. 身份锚点：信任的根，平台自己不是信任根
const anchor = trust.anchors.register({
  anchorId: 'anc_1', type: 'mobile_realname', subjectRef: 'P_1', verified: true
});

// 2. 分身身份 + 凭证
const agent = trust.agents.create({
  name: '我的分身', ownerPrincipalId: 'P_1', anchorId: anchor.anchor_id
});
const cred = trust.credentials.issue(agent.agent_id);   // 绑定已核验锚点

// 3. 授权：人给分身划边界
const dlg = trust.delegations.create({
  grantorPrincipal: 'P_1',
  granteeAgentId: agent.agent_id,
  scopes: [{ resource: 'order:*', actions: ['purchase'] }],
  limits: { max_amount_per_action: 500, max_total_amount: 2000, max_actions: 5 },
  approvalPolicy: { auto_approve_under: 100, require_human_over: 300 }
});

// 4. 办事：带凭证、带授权
const req = trust.requests.create({
  initiatorAgentId: agent.agent_id,
  executorAgentId: vendorAgent.agent_id,
  principalId: 'P_1',
  action: 'purchase', resource: 'order:1', amount: 1200,
  delegationId: dlg.delegation_id,
  credentialCompact: cred.compact
});
// req.status === 'PENDING_APPROVAL'（1200 > require_human_over 300）

trust.requests.approve(req.request_id, { approverId: 'P_1', decision: 'APPROVED' });
await trust.requests.execute(req.request_id, { handler: async (r) => doTheThing(r) });
trust.requests.settle(req.request_id, { amount: 1200, receiptRef: 'r-1' });
```

## 真人验证材料包（5 人 × 3 场）

> 2027-01-02 起 `server/app.js` 已接新栈：每次改期先过 Gate 六关（含公证规则天花板，本地授权调多高都拦得住），
> 执行走信封协议（发起方签名 → 执行方验签 → 收据 → 回签 → 双方锚定），请求详情页可直接展示
> 六关证据、判定签名、收据双签与锚定记录，`/notary` 页可看公证处全部存证。被试看到的就是生产语义。

```bash
powershell -ExecutionPolicy Bypass -File scripts\start-validation.ps1   # 一键起服务 + 打印被试入口链接
node scripts/tally-validation.js --csv docs/真人验证/记录表-2027-01.csv   # 填完自动出结论
node scripts/tally-validation.js --csv docs/真人验证/示例数据-用于看报告格式.csv  # 看报告长什么样
```

`docs/真人验证/` 下是完整材料：

| 文件 | 给谁 | 作用 |
|---|---|---|
| 00-主持人手册.md | 主持人 | 测哪三个假设、**绝对不能做的事**、逐字开场脚本、中止条件 |
| 01-被试须知与同意.md | 被试 | 知情说明与签字（含录音单独同意项） |
| 02-任务卡.md | 被试 | 三场任务，主持人只念加粗部分 |
| 03-观察记录表.md | 主持人 | 纸质填写版，含"记原话不记结论"规则 |
| 04-记录表模板.csv | 统计 | 表格版，空表 |
| 05-结论模板.md | 总结 | 四条判定标准 + 每条不通过时改哪里 |

判定标准不是靠印象定的——`tally-validation.js` 把能机器判的判掉，判不了的明确标成"需人工判断"。
样本不足时它会拒绝出"不通过"结论（那只是噪声）。

## 当前限制（重要）

这套代码是**策略内核 + 一个演练场**，不是能上线的产品。以下是刻意留下的缺口：

- 锚点核验是模拟的，`verified: true` 是手工标记，没有接真实 KYC。
- 分身私钥已随数据层落盘（`data/app/key.json`，重启后同一终端沿用同一身份签名，凭证双签重启仍验得过）；
  公证处私钥同样落盘（`key.json`）。写入时 chmod 0600，**但 Windows 下 POSIX 权限位不生效**，
  须靠 NTFS ACL 保护目录；生产必须换 KMS / HSM，接口不变。
- 演示节点已全量落盘（`data/app/state.json`：审计链/锚点/分身档案/escrow/市场/已签发凭证；
  每条审计事件同步原子写入；启动整链自校验 + 恢复凭证整批验签，被改一条 → `E_APP_STORE_TAMPERED` 拒绝启动）。
  已知边界：改 state.json 里审计链之外的档案字段，整链校验可能不报错，但恢复的凭证当场验不过（同样拒启）；
  差旅场景的授权/请求是演练态，重启即重置（其历史审计事件仍在链里）。
- 凭证是 agent 自签，生产应改为由核验方或机构持私钥签发。
- 公证处已落盘 + Bearer 鉴权（`NOTARY_TOKEN` / `GATE_TOKEN`），但仍是**单节点单令牌**：
  没有多租户隔离、没有按 agent 分令牌与限流；`state.json` 是整份快照，量大了要换追加日志 / 数据库。
- 审计链只防「改中间/删中间」，**删尾部**本地看不出来——靠锚定到公证处才闭环（终端链头已锚定）。
- 差旅场景的航司规则是模拟的，出票是模拟的，没有接任何真实航司接口。
- 仲裁裁决是人给结论，不是自动裁决，也没有用真实纠纷样本校准过。

设计文档里有每一项的生产化路径和 30 天验证计划。

## 免责声明

本项目是早期研究/演示内核（v0.1.0），不是可上线的生产产品：锚点核验为模拟、凭证为分身自签、
资金仅为记账、无真实 KYC / KMS / 支付通道，且尚未经过真人验证或外部接入方检验。
`docs/合规对齐表.md` 为**工程自评，不是法律意见**；合规认定、资质准入与合同效力请咨询法务并以官方原文为准。
许可证见 [LICENSE](LICENSE)（MIT）；安全边界与漏洞披露见 [SECURITY.md](SECURITY.md)。
