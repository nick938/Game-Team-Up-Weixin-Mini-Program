<script setup lang="ts">
import { usePageActive } from '../../composables/usePageActive';

import { ref, type UnwrapNestedRefs } from 'vue';
import { onShow, onResize, onPageScroll } from '@dcloudio/uni-app';
import { homeNavigationMetrics, type CapsuleRect } from '../../utils/home-navigation';
import type { FormSchema } from '@wot-ui/ui';
import type { FormExpose } from '@wot-ui/ui/components/wd-form/types';
import { useAppTheme } from '../../composables/useAppTheme';
import { useTabBarOverlay } from '../../composables/useTabBarOverlay';
import type { usePublish } from '../../composables/usePublish';
import { platform } from '../../platform/host';
import AppActionDock from '../../components/app-action-dock/index.vue';
defineOptions({ name: 'PublishScreen' });
useAppTheme();
const props = defineProps<{ page: UnwrapNestedRefs<ReturnType<typeof usePublish>>; claimMode?: boolean }>();
const page = props.page;
const claimMode = !!props.claimMode;
const pageActive = usePageActive(claimMode ? 'pages/publish/claim' : 'pages/publish/publish');
function cancelClaim() {
  platform.navigateBack({ delta: 1, fail: () => platform.switchTab({ url: '/pages/publish/publish' }) });
}
const form = ref<FormExpose>();
const cycleTimePicker = ref(false);
useTabBarOverlay(cycleTimePicker);
const navigation = ref(homeNavigationMetrics());
const scrolled = ref(false);
function updateNavigation() {
  const info = uni.getWindowInfo ? uni.getWindowInfo() : uni.getSystemInfoSync();
  let capsule: CapsuleRect | undefined;
  // #ifdef MP-WEIXIN || MP-QQ
  if (uni.getMenuButtonBoundingClientRect) capsule = uni.getMenuButtonBoundingClientRect();
  // #endif
  navigation.value = homeNavigationMetrics(info.statusBarHeight, info.windowWidth, capsule);
}
onShow(updateNavigation);
onResize(updateNavigation);
onPageScroll(({ scrollTop }) => {
  scrolled.value = scrollTop > 24;
});
const schema: FormSchema = {
  isRequired: (path) => ['gameName'].includes(path),
  validate: (model) =>
    ['gameName']
      .filter((key) => !String(model[key] || '').trim())
      .map((key) => ({
        path: [key],
        message: '请选择或输入游戏',
      })),
};
function errorFor(anchor: string) {
  return page.state.validationError?.anchor === anchor ? page.state.validationError.message : '';
}
async function submit() {
  if ((await form.value?.validate())?.valid === false) return;
  await page.onSubmit();
}
function confirmCycleTime(event: { value: string | number | (string | number)[] }) {
  if (typeof event.value === 'string') page.state.cycleStartTime = event.value;
}
</script>
<template>
  <view
    class="publish-page"
    :class="{ 'publish-tab-page': !claimMode }"
    :style="{ '--publish-nav-height': navigation.total + 'px' }"
  >
    <view
      v-if="!claimMode"
      class="publish-navigation"
      :class="{ 'publish-navigation-scrolled': scrolled }"
      :style="{ paddingTop: navigation.status + 'px' }"
    >
      <view
        class="publish-navigation-title"
        :style="{
          height: navigation.height + 'px',
          paddingLeft: navigation.right + 'px',
          paddingRight: navigation.right + 'px',
        }"
        >发起组队开黑</view
      >
    </view>
    <view v-if="!claimMode" class="publish-navigation-spacer" />
    <timeline-preview v-if="page.singlePage" />
    <app-shell
      :active="pageActive"
      v-else
      variant="form"
      :title="
        claimMode
          ? '接手官方车'
          : page.editingId
            ? '调整这局'
            : page.proxyMode
              ? '帮朋友开一局'
              : '发个车，找人一起玩'
      "
    >
      <template v-if="!claimMode || page.state.claimTeamId">
        <view v-if="page.editingId" class="form-note"
          ><text>正在编辑已有队伍</text
          ><wd-button size="small" variant="text" @click="page.startNew">改为新建</wd-button></view
        >

        <view v-if="page.state.claimTeamId" class="panel">
          <view class="section-title">{{ page.gameName }}</view>
          <view class="hint mt-2"
            >{{ page.selectedPlatform }} · {{ page.capacity }} 人 · {{ page.state.timeSummaryLine1 }}
          </view>
          <view class="hint mt-3">填写房间号、Steam好友码或微信号后发车。首位提交成功的人担任车头。</view>
        </view>
        <wd-button v-if="page.state.claimTeamId" variant="text" @click="cancelClaim"
          >取消接手，返回</wd-button
        >
        <wd-form ref="form" :model="page.state" :schema="schema" title-width="84px" center border>
          <view v-if="!page.state.claimTeamId" class="form-section">
            <view id="field-game">
              <app-input
                prop="gameName"
                label="玩什么"
                :model-value="page.gameName"
                :maxlength="40"
                clearable
                required
                hide-asterisk
                placeholder="输入游戏名"
                :error="errorFor('field-game')"
                @update:model-value="page.onGameName(String($event))"
              />
            </view>
            <view v-if="page.state.recentLaunches.length && !page.editingId" class="history-row">
              <text class="history-label">最近发过</text>
              <wd-tag
                v-for="team in page.state.recentLaunches"
                :key="team._id"
                size="small"
                :variant="page.state.selectedHistoryId === team._id ? 'light' : 'text'"
                type="primary"
                round
                @click="page.reuseLaunch(team)"
                >{{ team.gameName }}</wd-tag
              >
            </view>
          </view>
          <view v-if="!claimMode && !page.editingId && !page.state.claimTeamId" class="form-section">
            <wd-cell title="每天循环" label="按北京时间自动发车，由你担任车头">
              <wd-switch
                :model-value="!!page.state.cycleId"
                :disabled="page.proxyMode || page.submitting"
                @update:model-value="page.toggleCycle(Boolean($event))"
              />
            </wd-cell>
          </view>
          <view v-if="!page.state.claimTeamId" class="form-section">
            <view id="field-start">
              <wd-cell
                v-if="page.state.cycleId"
                title="每日开始时间"
                :value="page.state.cycleStartTime"
                is-link
                @click="cycleTimePicker = true"
              />
              <app-datetime-picker
                v-else
                label="开始时间"
                type="datetime"
                :model-value="page.startTimestamp"
                :min-date="page.minTimestamp"
                :max-date="page.maxTimestamp"
                @confirm="page.changeStart(Number($event.value))"
              />
            </view>
            <view v-if="errorFor('field-start')" class="field-error px-4">{{ errorFor('field-start') }}</view>
            <wd-cell id="field-end" title="玩多久（小时）" title-width="112px" center value-align="right">
              <view class="number-input">
                <wd-input-number
                  :model-value="page.state.durationMinutes / 60"
                  :min="0.5"
                  :max="page.state.cycleId ? 23.5 : 24"
                  :step="0.5"
                  :precision="1"
                  step-strictly
                  :immediate-change="false"
                  @update:model-value="page.changeDuration(Number($event) * 60)"
                />
              </view>
            </wd-cell>
          </view>
          <view v-if="!page.state.claimTeamId" class="form-section">
            <wd-cell id="field-capacity" title="本车几位" title-width="112px" center value-align="right">
              <view class="number-input">
                <wd-input-number
                  v-model="page.capacity"
                  disable-input
                  :min="page.state.minimumCapacity"
                  :max="20"
                />
              </view>
            </wd-cell>
          </view>
          <view v-if="errorFor('field-end') || errorFor('field-capacity')" class="field-error mb-3">{{
            errorFor('field-end') || errorFor('field-capacity')
          }}</view>
          <view
            v-if="page.canProxy && !page.editingId && !page.state.claimTeamId && !page.state.cycleId"
            class="form-section"
            ><wd-cell title="帮朋友发车" label="由对方担任车头"
              ><wd-switch
                :model-value="page.proxyMode"
                @update:model-value="page.toggleProxy(Boolean($event))"
            /></wd-cell>
            <view v-if="page.proxyMode" id="field-proxy">
              <wd-cell
                v-if="page.proxyHost"
                :title="page.proxyHost.nickName"
                value="换一个"
                is-link
                @click="page.clearProxyHost"
              />
              <template v-else
                ><wd-search
                  :model-value="page.proxyKeyword"
                  hide-cancel
                  placeholder="搜索朋友在小程序里的昵称"
                  @update:model-value="page.onProxyKeyword(String($event))"
                /><wd-loading v-if="page.proxySearching" /><wd-cell
                  v-for="user in page.proxyResults"
                  :key="user.userId"
                  :title="user.nickName"
                  is-link
                  @click="page.pickProxyHost(user)"
                /><view
                  v-if="page.proxyKeyword && !page.proxySearching && !page.proxyResults.length"
                  class="form-note px-4"
                  >没找到，对方需先设置昵称</view
                ></template
              >
              <view v-if="errorFor('field-proxy')" class="field-error px-4 mb-3">{{
                errorFor('field-proxy')
              }}</view>
            </view>
          </view>
        </wd-form>
        <wd-datetime-picker
          v-if="page.state.cycleId"
          v-model:visible="cycleTimePicker"
          root-portal
          :z-index="1200"
          type="time"
          title="每日开始时间（北京时间）"
          :model-value="page.state.cycleStartTime"
          @confirm="confirmCycleTime"
        />
        <view v-if="page.state.cycleId" class="form-note">
          保存后自动发车。今天的开始时间已过时，从明天开始。
        </view>
        <view v-if="page.state.editLoadError" class="panel"
          ><view class="field-error">{{ page.state.editLoadError }}</view
          ><wd-button variant="text" @click="page.loadEdit(page.editingId)">重新加载</wd-button></view
        >
        <view class="publish-dock-spacer" />
        <view v-if="pageActive" class="publish-dock">
          <app-action-dock :active="pageActive">
            <wd-button
              block
              :loading="page.submitting"
              :disabled="page.submitting || !!page.state.editLoadError"
              @click="submit"
              >{{
                page.editingId
                  ? '保存修改'
                  : page.state.cycleId
                    ? '保存循环计划'
                    : page.proxyMode && page.proxyHost
                      ? '帮 TA 发布'
                      : '发车'
              }}<wd-icon name="arrow-right" size="16px" custom-class="!ml-2" /></wd-button
          ></app-action-dock>
        </view>
        <profile-gate
          :show="page.showProfile"
          @done="page.onProfileDone"
          @close="page.onProfileClose"
        /><entry-notices />
      </template>
      <view v-else class="panel">
        <view class="text-sm mb-3">{{ page.state.editLoadError || '正在加载官方队伍…' }}</view>
        <wd-button v-if="page.state.editLoadError" variant="soft" @click="page.retryClaim"
          >重新加载</wd-button
        >
        <wd-button variant="text" @click="cancelClaim">返回</wd-button>
      </view>
    </app-shell>
  </view>
</template>

<style scoped>
.publish-navigation {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  z-index: 90;
  color: var(--app-ink);
  background: var(--app-frosted);
  transition:
    background-color 180ms ease,
    box-shadow 180ms ease;
}
.publish-navigation-scrolled {
  background: var(--app-frosted);
  box-shadow: 0 1px 0 rgba(98, 85, 231, 0.06);
}
.publish-navigation-title {
  display: flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  max-width: 560px;
  margin: 0 auto;
  font-size: 17px;
  line-height: 24px;
  font-weight: 600;
  white-space: nowrap;
}
.publish-navigation-spacer {
  height: var(--publish-nav-height);
}
.publish-page :deep(.page-form) {
  min-height: calc(100vh - var(--publish-nav-height));
}
@media (prefers-reduced-motion: reduce) {
  .publish-navigation {
    transition: none;
  }
}

.number-input {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  width: 100%;
}
.history-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 2px 12px 10px;
}
.history-row :deep(.wd-tag) {
  max-width: 100%;
  box-sizing: border-box;
}
.history-row :deep(.wd-tag__text) {
  min-width: 0;
  overflow-wrap: anywhere;
}
.history-label {
  flex-shrink: 0;
  color: var(--app-muted);
  font-size: 11px;
  white-space: nowrap;
}
.publish-dock-spacer {
  height: 86px;
}
.publish-dock {
  position: fixed;
  left: 16px;
  right: 16px;
  bottom: calc(var(--window-bottom, 0px) + 8px);
  max-width: 568px;
  margin: 0 auto;
  z-index: 30;
}
/* #ifdef MP-WEIXIN */
.publish-tab-page .publish-dock-spacer {
  height: calc(86px + var(--app-tab-bar-reserve));
}
.publish-tab-page .publish-dock {
  bottom: var(--app-tab-bar-reserve);
  bottom: calc(var(--app-tab-bar-reserve) + env(safe-area-inset-bottom));
}
/* #endif */
</style>
