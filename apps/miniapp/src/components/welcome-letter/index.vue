<script setup lang="ts">
import { component } from '../../design/tokens';
import { useAppTheme } from '../../composables/useAppTheme';
useAppTheme();
defineOptions({ name: 'WelcomeLetter' });
import { reactive, toRefs, onMounted, watch } from 'vue';
import { useTabBarOverlay } from '../../composables/useTabBarOverlay';
import { onShow } from '@dcloudio/uni-app';

import { isSinglePage } from '../../utils/runtime';
import { hasReadWelcome, markWelcomeRead } from '../../utils/welcome';
const props = withDefaults(defineProps<{ enabled?: boolean }>(), { enabled: true });
const state = reactive({
  show: false,
});
const { show } = toRefs(state);
const { afterLeave } = useTabBarOverlay(show, { waitForAfterLeave: true });
function syncVisibility() {
  state.show = !isSinglePage() && props.enabled !== false && !hasReadWelcome();
}
function dismiss() {
  markWelcomeRead();
  state.show = false;
}
onMounted(() => {
  syncVisibility();
});
onShow(() => {
  syncVisibility();
});
watch(() => props.enabled, syncVisibility);
</script>
<template>
  <wd-popup
    :duration="component.sheet.duration"
    @after-leave="afterLeave"
    root-portal
    :z-index="1100"
    :model-value="show"
    :close-on-click-modal="false"
    custom-class="!w-11/12 !max-w-[320px] !rounded-3xl"
  >
    <view class="p-6 box-border bg-surface">
      <view class="flex items-center justify-between gap-4 mb-5">
        <view>
          <view class="brand-kicker">开黑星球｜游戏搭子</view>
          <view class="text-2xl font-bold mt-2">欢迎来开黑！</view>
        </view>
        <wd-img
          custom-class="w-14 h-14 rounded-2xl surface-shadow"
          src="/static/images/brand/avatar-v1.jpg"
          mode="aspectFill"
          :radius="16"
          :show-loading="false"
          :show-error="false"
        />
      </view>
      <view class="text-sm leading-6 mb-5">
        <view>想玩就发车，别有负担。有人上车就一起玩，今天没人上车也别气馁，下次再约。</view>
        <view class="mt-3">
          有常玩的游戏？发车时打开「每天循环」，设好时间，每天就会自动发车。说不定下次就遇到合拍的搭子。
        </view>
      </view>
      <wd-button block @click="dismiss">去找搭子</wd-button>
    </view>
  </wd-popup>
</template>
