<script setup lang="ts">
import { computed } from 'vue';
import { useNotificationStore } from '../../core/stores/notification';
import { useOverlayStore } from '../../core/stores/overlay';
import { desktopModeLabel, useDesktopGroup } from '../../core/composables/useDesktopGroup';

const notificationStore = useNotificationStore();
const overlay = useOverlayStore();
const { configured, mode } = useDesktopGroup();
const sync = computed(() => {
  if (notificationStore.desktopSync === 'syncing') return { color: 'bg-blue-500', text: '同步中' };
  if (notificationStore.desktopReachable === false) return { color: 'bg-amber-500', text: '检查连接' };
  switch (notificationStore.desktopSync) {
    case 'completed': return { color: 'bg-green-500', text: '已同步' };
    case 'warning': return { color: 'bg-amber-500', text: '同步有提醒' };
    case 'error': return { color: 'bg-red-500', text: '同步失败' };
    default: return { color: 'bg-gray-400', text: notificationStore.desktopReachable ? '电脑已连接' : '检查同步' };
  }
});

const statusConfig = computed(() => {
  // P0 优先级：VCPLog 未连接时，覆盖 Core 状态显示红灯
  const logStatus = notificationStore.vcpStatus.status;
  if (logStatus !== 'connected') {
    return {
      color: 'bg-red-500',
      shadow: 'shadow-red-500/50',
      text: 'VCPLog 未连接'
    };
  }

  // 正常模式：显示 Core 引擎状态
  const s = notificationStore.vcpCoreStatus.status;
  switch (s) {
    case 'ready':
      return {
        color: 'bg-green-500',
        shadow: 'shadow-green-500/50',
        text: 'Core Active'
      };
    case 'initializing':
    case 'connecting':
      return {
        color: 'bg-yellow-500',
        shadow: 'shadow-yellow-500/50',
        text: 'Booting...'
      };
    case 'error':
      return {
        color: 'bg-red-500',
        shadow: 'shadow-red-500/50',
        text: 'Core Error'
      };
    default:
      return {
        color: 'bg-gray-400',
        shadow: 'shadow-gray-400/20',
        text: 'Unknown'
      };
  }
});
</script>

<template>
  <button v-if="configured" type="button"
    class="flex items-center gap-1 min-w-0 py-1 text-[11px] leading-tight text-[var(--secondary-text)] active:opacity-60"
    :aria-label="[mode && desktopModeLabel(mode), sync.text, '打开同步面板'].filter(Boolean).join('，')"
    @click="overlay.openSyncSession()">
    <span aria-hidden="true" class="w-1.5 h-1.5 rounded-full shrink-0" :class="sync.color"></span>
    <span v-if="mode" class="truncate">{{ desktopModeLabel(mode) }}</span>
    <span v-if="mode" aria-hidden="true">·</span>
    <span class="shrink-0">{{ sync.text }}</span>
  </button>
  <div
    v-else
    class="flex items-center gap-1.5 select-none"
    :title="notificationStore.vcpCoreStatus.message"
    :aria-label="statusConfig.text"
  >
    <!-- 所有状态使用静态颜色与文字，避免页头常驻刷新。 -->
    <div
      data-testid="core-status-dot"
      aria-hidden="true"
      class="w-1.5 h-1.5 rounded-full transition-colors duration-500"
      :class="[statusConfig.color, statusConfig.shadow]"
    ></div>
    
    <!-- 状态文字 -->
    <span class="text-[9px] opacity-40 uppercase font-mono tracking-tighter">
      {{ statusConfig.text }}
    </span>
  </div>
</template>
