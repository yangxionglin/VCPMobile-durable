import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue';
import { useDocumentVisibility } from '@vueuse/core';
import { invoke } from '@tauri-apps/api/core';
import { useAppLifecycleStore } from '../../core/stores/appLifecycle';

type Metric = number | null;

export interface Ticket {
  ref: string;
  owner: string;
  status: string;
  phase: string | null;
  updated: Metric;
  steps: Metric;
  finished: Metric;
}

export interface Progress {
  at: number;
  freeGB: Metric;
  memoryFreeMB: Metric;
  campaign: {
    status: string | null;
    published: Metric;
    reviewed: Metric;
    total: Metric;
    held: Metric;
    publishedAt: Metric;
    states: { ready: Metric; sending: Metric; review: Metric; hold: Metric } | null;
  } | null;
  crew: { id: string; latest: Metric; done: boolean } | null;
  tasks: Ticket[] | null;
}

const failures = new Map([
  ['UNAUTHORIZED', '同步令牌已失效，请在同步设置中核对。'],
  ['CONFIG', '请先在同步设置中连接电脑。'],
  ['UNAVAILABLE', '这台电脑尚未启用随行工作台。'],
  ['PAUSED', '电脑已暂停异地查看。'],
  ['INVALID_PROGRESS', '电脑返回的进度格式有误，请稍后刷新。'],
]);

export function useCompanion(active: () => boolean) {
  const lifecycle = useAppLifecycleStore();
  const visibility = useDocumentVisibility();
  const visible = computed(() => {
    const phase = lifecycle.lifecycleSnapshot?.phase;
    return active() && visibility.value === 'visible' && (!phase || phase === 'active');
  });
  const snapshot = shallowRef<Progress | null>(null);
  const busy = ref(false);
  const error = ref('');
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function reset() {
    generation++;
    clearTimeout(timer);
    busy.value = false;
    error.value = '';
    snapshot.value = null;
  }

  async function refresh() {
    if (!visible.value || busy.value) return;
    clearTimeout(timer);
    const current = generation;
    busy.value = true;
    let retry = true;
    try {
      const data = await invoke<Progress>('read_companion_progress');
      if (current !== generation) return;
      snapshot.value = data;
      error.value = '';
    } catch (reason) {
      if (current !== generation) return;
      const code = String(reason);
      retry = !failures.has(code);
      if (!retry) snapshot.value = null;
      error.value = failures.get(code) ?? '暂时连不上电脑，将自动重试。';
    } finally {
      if (current === generation) {
        busy.value = false;
        if (visible.value && retry) timer = setTimeout(refresh, error.value ? 30000 : 15000);
      }
    }
  }

  watch(visible, (show) => {
    reset();
    if (show) void refresh();
  }, { immediate: true, flush: 'sync' });
  onScopeDispose(reset);
  return { snapshot, busy, error, refresh };
}
