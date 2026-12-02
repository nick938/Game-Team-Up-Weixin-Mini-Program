import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { harness } = require('../../../tests/support/miniapp.cjs');
const plan = {
  id: 'plan-test-123',
  gameName: 'CS2',
  hostOpenid: 'host',
  startTime: '21:00',
  endTime: '23:00',
  capacity: 4,
  platform: 'Steam',
  voice: '不限',
  enabled: true,
};
test('admin chooses an eligible host, saves a stable plan and preserves it across a failed request', async () => {
  let failing = true;
  const h = harness({
    callTeam: async (action) => {
      if (action === 'adminUsers')
        return {
          list: [
            { _id: 'host', openid: 'host', nickName: '车头' },
            { _id: 'banned', nickName: '车头二', banned: true },
          ],
        };
      if (action === 'adminFixedTeams') return { list: [] };
      if (failing) throw new Error('网络失败');
      return { generationErrors: [] };
    },
  });
  const page = h.page('components/admin-fixed-teams/index');
  await page.load();
  page.edit();
  page.bindings.hostKeyword.value = '车头';
  assert.equal(page.bindings.matchingHosts.value.length, 1);
  page.chooseHost(page.bindings.matchingHosts.value[0]);
  assert.equal(page.form.hostOpenid, 'host');
  page.form.gameName = 'CS2';
  const id = page.form.id;
  await page.save();
  assert.equal(page.bindings.editing.value, true);
  assert.equal(page.form.id, id);
  failing = false;
  await page.save();
  assert.equal(page.bindings.editing.value, false);
  assert.equal(h.calls.filter((c) => c.action === 'adminSaveFixedTeam').length, 2);
  assert.ok(h.calls.filter((c) => c.action === 'adminSaveFixedTeam').every((c) => c.input.plan.id === id));
});
test('committed save with a generation failure is reported separately and does not invite duplicate plans', async () => {
  const alerts = [];
  const h = harness({
    dialog: { alert: async (input) => alerts.push(input) },
    callTeam: async (action) => {
      if (action === 'adminSaveFixedTeam')
        return { generationErrors: [{ id: plan.id, message: '车头已封禁' }] };
      return { list: [] };
    },
  });
  const page = h.page('components/admin-fixed-teams/index');
  page.edit(plan);
  await page.save();
  assert.equal(page.bindings.editing.value, false);
  assert.match(alerts[0].title, /已保存/);
  assert.match(alerts[0].msg, /封禁/);
});
test('cancelled pause does not mutate the plan', async () => {
  const h = harness({
    dialog: {
      confirm: async () => {
        throw new Error('cancel');
      },
    },
  });
  const page = h.page('components/admin-fixed-teams/index');
  await page.toggle(plan);
  assert.equal(h.calls.filter((c) => c.action === 'adminSetFixedTeamEnabled').length, 0);
});
test('Mine opens self-service plans and group requests copy the author WeChat only after confirmation', async () => {
  const confirmations = [];
  const copied = [];
  let cancelled = false;
  const h = harness({
    platform: { setClipboardData: (input) => copied.push(input.data) },
    dialog: {
      confirm: async (input) => {
        confirmations.push(input);
        if (cancelled) throw new Error('cancel');
      },
    },
  });
  const page = h.page('pages/mine/mine').bindings.page;
  page.openFixedTeams();
  assert.deepEqual(h.navigation, ['/pages/mine/fixed-teams']);
  page.openAuthor('group');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(confirmations[0].title, '申请新增群昵称');
  assert.match(confirmations[0].msg, /我的 → 编辑资料 → 群组标识.*自行选择并保存/);
  assert.match(confirmations[0].msg, /由群主添加作者微信，提供群昵称/);
  assert.deepEqual(copied, ['Louisville_k']);
  cancelled = true;
  page.openAuthor('group');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(copied.length, 1);
});

test('daily publishing saves an overnight plan and retains the ID through profile setup and retry', async () => {
  let attempt = 0;
  const h = harness({
    callTeam: async (action) => {
      assert.equal(action, 'saveMyFixedTeam');
      if (++attempt === 1) throw Object.assign(new Error('完善资料'), { code: 'NEED_PROFILE' });
      if (attempt === 2) throw new Error('网络失败');
      return { generationErrors: [] };
    },
  });
  const page = h.page('pages/publish/publish');
  page.onGameName('CS2');
  page.toggleCycle(true);
  page.state.cycleStartTime = '23:30';
  page.changeDuration(90);
  const id = page.state.cycleId;
  await page.onSubmit();
  assert.equal(page.state.showProfile, true);
  page.onProfileDone({ user: { nickName: '车头' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(page.state.cycleId, id);
  await page.onSubmit();
  assert.equal(page.state.cycleId, '');
  assert.deepEqual(h.navigation, []);
  assert.equal(h.calls.length, 3);
  for (const { input } of h.calls) {
    assert.deepEqual(input.plan, {
      id,
      gameName: 'CS2',
      startTime: '23:30',
      endTime: '01:00',
      capacity: 4,
      platform: 'Steam',
    });
  }
});

test('personal management loads only personal plans, saves their settings and respects an admin pause', async () => {
  const { hostOpenid: _hostOpenid, ...schedule } = plan;
  const mine = { ...schedule, userCreated: true };
  const h = harness({
    callTeam: async (action) => (action === 'myFixedTeams' ? { list: [mine] } : { generationErrors: [] }),
  });
  const page = h.page('components/admin-fixed-teams/index', { personal: true });
  await page.load();
  page.edit(page.bindings.plans.value[0]);
  page.form.gameName = '饥荒';
  await page.save();
  await page.toggle(page.bindings.plans.value[0]);
  await page.toggle({ ...mine, enabled: false, adminPaused: true });
  const writes = h.calls.filter(({ action }) => action !== 'myFixedTeams');
  assert.deepEqual(
    writes.map(({ action }) => action),
    ['saveMyFixedTeam', 'setMyFixedTeamEnabled'],
  );
  assert.equal(writes[0].input.plan.hostOpenid, undefined);
  assert.equal(writes[0].input.plan.platform, undefined);
  assert.equal(writes[0].input.plan.voice, undefined);
  assert.equal(writes[0].input.plan.gameName, '饥荒');
  assert.deepEqual(writes[1].input, { id: plan.id, enabled: false });
});

test('a fixed car opens its plan editor for the host, including an admin-assigned plan', async () => {
  const { hostOpenid: _hostOpenid, ...assigned } = plan;
  const h = harness({
    callTeam: async (action) => (action === 'myFixedTeams' ? { list: [assigned] } : { generationErrors: [] }),
  });
  const detail = h.page('pages/team/detail').bindings.page;
  detail.state.team = { fixedPlanId: plan.id };
  detail.state.role = 'member';
  detail.onEditFixedPlan();
  assert.deepEqual(h.navigation, []);
  detail.state.role = 'host';
  detail.onEditFixedPlan();
  assert.deepEqual(h.navigation, [`/pages/mine/fixed-teams?planId=${plan.id}`]);
  const manager = h.page('components/admin-fixed-teams/index', { personal: true, initialPlanId: plan.id });
  await manager.load();
  assert.equal(manager.bindings.editing.value, true);
  assert.equal(manager.form.id, plan.id);
  await manager.save();
  assert.equal(manager.bindings.editing.value, false);
});

test('time picker writes the selected field and the schedule explains overnight duration', () => {
  const page = harness().page('components/admin-fixed-teams/index');
  page.edit(plan);
  page.bindings.timePicker.value = 'startTime';
  page.confirmTime({ value: '23:30' });
  page.bindings.timePicker.value = 'endTime';
  page.confirmTime({ value: '01:00' });
  assert.equal(page.form.startTime, '23:30');
  assert.equal(page.form.endTime, '01:00');
  assert.equal(page.bindings.durationText.value, '共1小时30分钟');
  assert.equal(page.bindings.timePicker.value, '');
});
test('fixed plan cannot be saved without a game, host or distinct start/end times', async () => {
  const h = harness();
  const page = h.page('components/admin-fixed-teams/index');
  page.edit();
  await page.save();
  page.form.gameName = 'CS2';
  await page.save();
  page.form.hostOpenid = 'host';
  page.form.endTime = page.form.startTime;
  await page.save();
  assert.equal(h.calls.filter((call) => call.action === 'adminSaveFixedTeam').length, 0);
  assert.deepEqual(h.toasts, ['请填写游戏名称', '请选择车头', '开始和结束时间不能相同']);
});
test('selected host shows current profile data and excludes users without a real nickname', async () => {
  const host = {
    _id: 'host',
    openid: 'host',
    nickName: '车头',
    avatarUrl: 'https://example.test/avatar.png',
    steamFriendCode: '001234',
    wechatId: 'game_host',
    groupIds: ['underground-gaming'],
  };
  const h = harness({
    callTeam: async (action) => ({
      list:
        action === 'adminUsers' ? [host, { _id: 'empty', nickName: '未填写昵称', profileReady: false }] : [],
    }),
  });
  const page = h.page('components/admin-fixed-teams/index');
  await page.load();
  page.edit(plan);
  assert.deepEqual(page.bindings.selectedHost.value, host);
  page.bindings.hostKeyword.value = '未填写';
  assert.equal(page.bindings.matchingHosts.value.length, 0);
});
