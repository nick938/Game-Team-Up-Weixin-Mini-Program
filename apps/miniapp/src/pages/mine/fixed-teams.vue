<script setup lang="ts">
import { pageThemeBackground, pageThemeForeground, pageThemeStyle } from '../../utils/app-theme';
import { useAppTheme } from '../../composables/useAppTheme';
import { onLoad } from '@dcloudio/uni-app';
import { ref } from 'vue';
import AdminFixedTeams from '../../components/admin-fixed-teams/index.vue';
defineOptions({ name: 'MineFixedTeamsPage' });
useAppTheme();
const initialPlanId = ref('');
onLoad((query = {}) => {
  initialPlanId.value = String(query.planId || '');
});
</script>

<template>
  <page-meta :page-style="pageThemeStyle" :background-color="pageThemeBackground">
    <navigation-bar :front-color="pageThemeForeground" :background-color="pageThemeBackground" />
  </page-meta>
  <app-shell variant="form">
    <admin-fixed-teams personal :initial-plan-id="initialPlanId" />
  </app-shell>
</template>
