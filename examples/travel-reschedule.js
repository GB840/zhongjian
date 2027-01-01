import { TrustLayer } from '../src/index.js';
import { TravelScenario } from '../src/scenarios/travel.js';

const trust = new TrustLayer();
const scenario = new TravelScenario({ trust });

const line = (t) => console.log('\n' + t + '\n' + '─'.repeat(66));

function show(title, result, extra) {
  console.log(title);
  console.log('  结果：' + result.outcome + '（' + result.kind + '）');
  console.log('  原因：' + result.reason);
  if (result.quote) {
    console.log('  改签费 ¥' + result.quote.change_fee + ' ＋ 舱位差价 ¥' + result.quote.fare_diff + ' ＝ ¥' + result.quote.total);
  }
  if (extra) console.log('  ' + extra);
}

line('行程');
console.log('旅客 李明 · SHA→PEK · MU5103 · 2027-01-15 08:00 · 票面 ¥1280 · 784-2211334455');
console.log('授权：单笔上限 ¥800 / 累计 ¥1600 / 6 次 · 自动放行 < ¥200 · 超 ¥300 需人工');
console.log('对照组供应商：航司代理分身（白名单内唯一可信对手方）');

line('分支 1 · 起飞前 72 小时改期（免费改签）');
const b1 = await scenario.reschedule({ travelerId: 'li', flightId: 'NEXT_DAY_AM', cabin: 'Y', at: '2027-01-12T08:00:00+08:00' });
await show('李明发起改期 → 次日 08:00 经济舱', b1, '新票号 ' + b1.ticket.ticket_no + ' · 状态 ' + b1.request.status);

line('分支 2 · 起飞前 20 小时升舱公务舱（金额超阈值）');
const b2 = await scenario.reschedule({ travelerId: 'wang', flightId: 'NEXT_DAY_PM', cabin: 'F', at: '2027-01-14T12:00:00+08:00' });
await show('王芳发起改期 → 次日 18:30 公务舱', b2);
scenario.approve(b2.request.request_id, { approverId: 'P_王芳', decision: 'APPROVED', note: '确认升舱' });
const b2done = await scenario.executeApproved(b2.request.request_id, { travelerId: 'wang' });
console.log('  本人批准后 → ' + b2done.request.status + ' · 新票号 ' + b2done.ticket.ticket_no);

line('分支 3 · 起飞前 1.6 小时改期（业务规则不允许）');
const b3 = await scenario.reschedule({ travelerId: 'chen', flightId: 'NEXT_DAY_AM', cabin: 'Y', at: '2027-01-15T16:00:00+08:00' });
await show('陈静发起改期', b3, '这是航司规则，与授权无关，不该惊动用户去审批');

line('分支 4 · 授权额度不足（权限拒绝）');
const b4 = await scenario.reschedule({ travelerId: 'zhao', flightId: 'NEXT_DAY_AM', cabin: 'Y', at: '2027-01-14T12:00:00+08:00' });
await show('赵六发起改期（单笔上限 ¥60，本次改签费 ¥88）', b4, '这才是「不让你做」，和业务规则不是一回事');

line('分支 5 · 供应商要求本人确认改签费');
const b5 = await scenario.reschedule({ travelerId: 'liu', flightId: 'NEXT_DAY_AM', cabin: 'Y', at: '2027-01-14T12:00:00+08:00' });
await show('刘洋发起改期（起飞前 20 小时）', b5, '金额只有 ¥99 没超阈值，是航司侧要求本人确认');

line('分支 6 · 撤销授权后立刻失效');
scenario.revoke('zhang', { by: 'P_张伟', reason: '行程取消' });
const b6 = await scenario.reschedule({ travelerId: 'zhang', flightId: 'NEXT_DAY_AM', cabin: 'Y', at: '2027-01-14T09:00:00+08:00' });
await show('张伟再次发起改期', b6);

line('分支 7 · 改签费争议与仲裁');
scenario.dispute(b2.request.request_id, {
  by: 'P_王芳',
  reason: '航班取消无法出行，要求退还改签费与舱位差价',
  evidence: [{ type: 'airline_notice', ref: 'notice-2027-0116' }]
});
scenario.arbitrate(b2.request.request_id, {
  arbiterId: 'trust_layer',
  decision: 'INITIATOR_FAVORED',
  rationale: '航司取消属不可抗力，改签费与差价应由航司退还'
});
const b7 = trust.requests.require(b2.request.request_id);
console.log('  争议 → 仲裁：' + b7.status + ' / ' + b7.arbitration.decision);
console.log('  裁决理由：' + b7.arbitration.rationale);

line('审计链');
const audit = trust.verifyAudit();
console.log('校验：' + (audit.ok ? '通过' : '失败') + ' · 共 ' + audit.count + ' 条记录');
console.log('平台状态：' + JSON.stringify(trust.summary()));
