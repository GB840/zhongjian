/**
 * HTTP 层冒烟测试：用真实 HTTP 请求跑完差旅改期的完整链路。
 * 需要先启动服务：node server/app.js
 */
const BASE = process.env.BASE || 'http://localhost:8787';

let cookie = '';
let failures = 0;

async function call(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (cookie) headers.cookie = cookie;
  if (options.form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    options.body = new URLSearchParams(options.form).toString();
  }
  const res = await fetch(BASE + path, { ...options, headers, redirect: 'manual' });
  const setCookie = res.headers.getSetCookie?.() ?? [];
  for (const raw of setCookie) {
    const pair = raw.split(';')[0];
    if (pair.startsWith('sid=')) cookie = pair;
  }
  const text = await res.text();
  return { status: res.status, text, location: res.headers.get('location') };
}

function check(name, condition, detail) {
  const mark = condition ? '通过' : '失败';
  if (!condition) failures += 1;
  console.log('  ' + mark + ' · ' + name + (detail ? '  → ' + detail : ''));
}

async function main() {
  console.log('差旅改期 · HTTP 冒烟测试 @ ' + BASE + '\n');

  console.log('① 选择身份（王芳）');
  const home = await call('/switch?t=wang');
  check('重定向到差旅页', home.status === 302 && home.location === '/travel', 'status ' + home.status + ' → ' + home.location);
  const page = await call('/travel');
  check('差旅页渲染出行程', page.text.includes('王芳') && page.text.includes('MU'), '');
  check('差旅页显示分身与授权', page.text.includes('出行助理') && page.text.includes('单笔上限'), '');
  const lobby = await call('/');
  check('根路径是场景门厅（三个入口）', lobby.text.includes('/travel') && lobby.text.includes('/market') && lobby.text.includes('/attest'), '');

  console.log('\n② 起飞前 20 小时改期 → 应收改签费并要求本人确认');
  const fee = await call('/reschedule', {
    method: 'POST',
    form: { clock: 'FEE', flight_id: 'NEXT_DAY_AM', cabin: 'Y' }
  });
  check('页面提示需要你点头', fee.text.includes('要你点头'), '');
  check('拆出改签费与差价', fee.text.includes('改签费') && fee.text.includes('舱位差价'), '');

  console.log('\n③ 审批中心能看到这条待审批');
  const approvals = await call('/approvals');
  check('审批中心有记录', approvals.text.includes('出票改签'), '');
  const state1 = JSON.parse((await call('/api/state')).text);
  const pending = state1.requests.find((r) => r.status === 'PENDING_APPROVAL');
  check('存在 PENDING_APPROVAL 请求', Boolean(pending), pending ? pending.id : '无');
  check('原因写明附加审批条件', pending ? pending.reason.includes('附加审批条件') : false, pending ? pending.reason : '');

  console.log('\n④ 本人批准 → 出票 → 结算');
  const approved = await call('/approvals/' + pending.id, {
    method: 'POST',
    form: { decision: 'APPROVED', note: '确认为本人差旅订单' }
  });
  check('跳回审批中心', approved.status === 302, 'status ' + approved.status);
  const state2 = JSON.parse((await call('/api/state')).text);
  const settled = state2.requests.find((r) => r.id === pending.id);
  check('请求变为 SETTLED', settled && settled.status === 'SETTLED', settled ? settled.status : '未找到');
  check('结算金额正确', settled && settled.amount === 146, settled ? '¥' + settled.amount : '');

  console.log('\n⑤ 请求详情可查');
  const detail = await call('/requests/' + pending.id);
  check('详情页含时间线', detail.text.includes('时间线') && detail.text.includes('APPROVAL_RECORDED'), '');
  check('详情页含审批人', detail.text.includes('P_王芳'), '');

  console.log('\n⑥ 起飞前 1.5 小时 → 业务不可行');
  const cutoff = await call('/reschedule', {
    method: 'POST',
    form: { clock: 'CUTOFF', flight_id: 'NEXT_DAY_AM', cabin: 'Y' }
  });
  check('页面说明这件事做不了', cutoff.text.includes('这件事做不了'), '');
  check('区分于授权不够', cutoff.text.includes('和你的授权无关'), '');

  console.log('\n⑦ 调整授权额度后可继续');
  const auth = await call('/authorize', {
    method: 'POST',
    form: {
      max_amount_per_action: '2000',
      max_total_amount: '4000',
      max_actions: '10',
      auto_approve_under: '500',
      require_human_over: '1500'
    }
  });
  check('重新授权跳转回差旅页', auth.status === 302 && auth.location === '/travel', 'status ' + auth.status + ' → ' + auth.location);
  const clock = await call('/clock', { method: 'POST', form: { clock: 'FREE' } });
  check('切换模拟时间', clock.status === 302, 'status ' + clock.status);
  const after = await call('/reschedule', {
    method: 'POST',
    form: { flight_id: 'NEXT_DAY_PM', cabin: 'Y' }
  });
  check('免费窗口下新额度自动放行', after.text.includes('改好了'), '');

  console.log('\n⑦b 免费窗口但仍要收改签费 → 供应商门槛依旧生效');
  await call('/clock', { method: 'POST', form: { clock: 'FEE' } });
  const stillAsk = await call('/reschedule', {
    method: 'POST',
    form: { flight_id: 'NEXT_DAY_AM', cabin: 'Y' }
  });
  check('额度放宽也不绕过供应商条件', stillAsk.text.includes('要你点头'), '');

  console.log('\n⑧ 审计链完整性');
  const audit = await call('/audit');
  check('审计页校验通过', audit.text.includes('完整性校验：通过'), '');
  const state3 = JSON.parse((await call('/api/state')).text);
  check('接口报告审计链有效', state3.audit.ok === true, '共 ' + state3.audit.count + ' 条');

  console.log('\n⑨ 真人验证入口：从零开始');
  const fresh = await call('/start?t=liu');
  check('重定向到差旅页', fresh.status === 302 && fresh.location === '/travel', 'status ' + fresh.status + ' → ' + fresh.location);
  const freshHome = await call('/travel');
  check('显示尚未授权', freshHome.text.includes('还没有任何授权'), '');
  const blocked = await call('/reschedule', {
    method: 'POST',
    form: { flight_id: 'NEXT_DAY_AM', cabin: 'Y' }
  });
  check('未授权时分身不能办事', blocked.text.includes('没有授权'), '');
  await call('/authorize', {
    method: 'POST',
    form: {
      max_amount_per_action: '800',
      max_total_amount: '1600',
      max_actions: '6',
      auto_approve_under: '200',
      require_human_over: '300'
    }
  });
  const allowed = await call('/reschedule', {
    method: 'POST',
    form: { flight_id: 'NEXT_DAY_AM', cabin: 'Y' }
  });
  check('授权后分身可以办事', allowed.text.includes('改好了') || allowed.text.includes('要你点头'), '');

  console.log('\n' + (failures === 0 ? '冒烟测试全部通过' : '失败 ' + failures + ' 项'));
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('冒烟测试异常：', error.message);
  process.exit(1);
});
