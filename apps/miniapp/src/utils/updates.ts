// Add new announcements at the top. Keep an announcement's id stable after release.
export const UPDATES = [
  {
    id: '2026-12-02-daily-fixed-teams',
    date: '2026-12-02',
    title: '2.3.0 · 想玩就发车',
    items: [
      {
        title: '每天循环发车',
        description: '发车时打开「每天循环」，设好开始时间、时长和人数，每天自动发车。',
      },
      {
        title: '管理你的循环计划',
        description: '在「我的 → 我的循环计划」查看和编辑计划，也可以从自己担任车头的固定车详情进入编辑。',
      },
    ],
  },
  {
    id: '2026-10-19-card-reactions',
    date: '2026-10-19',
    title: '大厅更清爽，卡片互动更方便',
    items: [
      {
        title: '卡片更紧凑，找队伍更方便',
        description: '合并人数、时间和车头信息，减少卡片高度；常用游戏直接筛选，其他游戏在「更多」中搜索。',
      },
      {
        title: '在队伍卡片上直接互动',
        description: '大厅、游戏专区和「我的」都能直接点图标互动。每人每队一个，再点取消，也可以换一个。',
      },
      {
        title: '发车和查看队伍更顺畅',
        description: '修复部分情况下发车成功后仍报错、队伍详情无法正常展示的问题。',
      },
    ],
  },
] as const;
