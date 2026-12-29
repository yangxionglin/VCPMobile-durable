<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { ArrowLeft, MonitorCheck } from '@lucide/vue';
import SlidePage from '../../components/ui/SlidePage.vue';
import RefreshButton from '../../components/ui/RefreshButton.vue';
import { useCompanion } from './useCompanion';

const props = defineProps<{ isOpen: boolean; active: boolean; zIndex: number }>();
const emit = defineEmits<{ close: [] }>();
const { snapshot, busy, error, refresh } = useCompanion(() => props.isOpen && props.active);
const batch = computed(() => snapshot.value?.campaign);
const status = new Map([
  ['queued', '排队中'], ['running', '执行中'], ['needs_attention', '需关注'],
  ['paused', '已暂停'], ['completed_with_gaps', '完成有缺口'], ['completed', '已完成'],
  ['cancelled', '已取消'], ['superseded', '已移交'], ['failed', '失败'],
]);
const phase = new Map([
  ['budget_exhausted', '预算已用尽'], ['pause_requested', '申请暂停'],
  ['awaiting_instruction_review', '待核对指令'], ['blocked', '等待排障'],
  ['results_ready', '已生成结果'], ['starting_batch', '准备下一批'],
  ['cancel_requested', '申请停止'], ['candidate_declined', '本版未采用'],
  ['execution_transferred', '已移交'],
]);
const issues = new Set(['needs_attention', 'paused', 'completed_with_gaps', 'failed']);
const filters = { recent: '近两天', doing: '进行中', issues: '需关注', all: '全部' };
const selected = ref<keyof typeof filters>('recent');
const limit = ref(10);
const groups = computed(() => {
  const all = snapshot.value?.tasks ?? [];
  const cutoff = (snapshot.value?.at ?? 0) - 48 * 3600000;
  return {
    recent: all.filter(t => t.updated && t.updated >= cutoff),
    doing: all.filter(t => t.status === 'running' || t.status === 'queued'),
    issues: all.filter(t => issues.has(t.status)),
    all,
  };
});
const rows = computed(() => groups.value[selected.value]);
const formatter = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const time = (ms: number | null) => ms && ms < 8640000000000000 ? formatter.format(ms) : '暂无记录';
watch(selected, () => { limit.value = 10; });
watch(() => props.isOpen, open => {
  if (!open) {
    selected.value = 'recent';
    limit.value = 10;
  }
});
</script>

<template>
  <SlidePage :is-open="isOpen" :z-index="zIndex">
    <div class="companion">
      <header>
        <button type="button" aria-label="返回" @click="emit('close')"><ArrowLeft :size="20" /></button>
        <h1>随行工作台</h1>
        <small>只读</small>
        <RefreshButton label="刷新电脑进度" :loading="busy" :disabled="busy" @refresh="refresh" />
      </header>
      <main v-if="isOpen" :aria-busy="busy">
        <section v-if="error" role="alert" class="warning">
          {{ error }}<span v-if="snapshot">以下为上次读取的进度。</span>
          <button type="button" class="link" @click="refresh">重新连接</button>
        </section>
        <div v-if="!snapshot && !error" class="empty" role="status">正在读取电脑进度…</div>
        <template v-if="snapshot">
          <section>
            <div class="line">
              <MonitorCheck :size="17" />
              <b>{{ error ? '上次更新' : '电脑快照' }}</b>
              <time>{{ time(snapshot.at) }}</time>
            </div>
            <p v-if="!error">查看时每 15 秒刷新</p>
            <p class="counts">
              <span>磁盘可用 {{ snapshot.freeGB ?? '—' }} GB</span>
              <span>内存可用 {{ snapshot.memoryFreeMB ?? '—' }} MB</span>
            </p>
          </section>
          <section>
            <div class="line">
              <h2>批次进度</h2>
              <span>{{ batch?.status ?? '暂无队列状态' }}</span>
            </div>
            <template v-if="batch">
              <div class="metrics">
                <div>已发布<strong>{{ batch.published ?? '—' }}</strong></div>
                <div>已复核<strong>{{ batch.reviewed ?? '—' }}<small v-if="batch.total"> / {{ batch.total }}</small></strong></div>
                <div>单列<strong>{{ batch.held ?? '—' }}</strong></div>
              </div>
              <progress v-if="batch.total && batch.reviewed != null && batch.reviewed <= batch.total"
                aria-label="批次复核进度" :value="batch.reviewed" :max="batch.total" />
              <p v-if="batch.states" class="counts">
                <span>待执行 {{ batch.states.ready ?? '—' }}</span>
                <span>请求中 {{ batch.states.sending ?? '—' }}</span>
                <span>待复核 {{ batch.states.review ?? '—' }}</span>
                <span>待核账 {{ batch.states.hold ?? '—' }}</span>
              </p>
              <p>最近发布记录 · {{ time(batch.publishedAt) }}</p>
            </template>
          </section>
          <section>
            <div class="line">
              <h2>剧组最近一轮</h2>
              <span>{{ snapshot.crew ? (snapshot.crew.done ? '已结束' : '未见结束记录') : '暂无记录' }}</span>
            </div>
            <template v-if="snapshot.crew">
              <p><code>{{ snapshot.crew.id }}</code> · {{ time(snapshot.crew.latest) }}</p>
              <p>仅显示最近活动时间，验收结果以报告为准。</p>
            </template>
          </section>
          <section>
            <h2>接续工单</h2>
            <p v-if="!snapshot.tasks">暂时无法读取工单。</p>
            <template v-else>
              <div class="filters" role="group" aria-label="筛选工单">
                <button v-for="(label, key) in filters" :key="key" type="button"
                  :aria-pressed="selected === key" @click="selected = key">
                  {{ label }} <b>{{ groups[key].length }}</b>
                </button>
              </div>
              <article v-for="task in rows.slice(0, limit)" :key="task.ref">
                <div class="line">
                  <b>{{ task.owner || '工单' }} <code>{{ task.ref }}</code></b>
                  <span :class="{ warning: issues.has(task.status) }">{{ status.get(task.status) ?? '状态未知' }}</span>
                </div>
                <p>
                  <span v-if="task.steps">{{ task.finished ?? '—' }} / {{ task.steps }} 步 · </span>
                  <span v-if="task.phase && phase.has(task.phase)">{{ phase.get(task.phase) }} · </span>
                  {{ time(task.updated) }}
                </p>
              </article>
              <div v-if="!rows.length" class="empty">{{ selected === 'recent' ? '近两天没有更新的工单' : '没有符合条件的工单' }}</div>
              <button v-if="rows.length > limit" type="button" class="link w-full" @click="limit += 10">查看更多工单</button>
            </template>
          </section>
        </template>
      </main>
    </div>
  </SlidePage>
</template>

<style scoped>
.companion {
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--primary-bg);
  color: var(--primary-text);
  font-size: 14px;
  font-variant-numeric: tabular-nums;
}
header, .line { display: flex; align-items: center; gap: 8px; }
header {
  flex-shrink: 0;
  padding: calc(var(--vcp-safe-top, 24px) + 4px) 12px 4px 4px;
  border-bottom: 1px solid var(--border-color);
}
h1, h2 { font-size: 15px; font-weight: 700; }
h1 { flex: 1; font-size: 17px; }
button { min-height: 44px; min-width: 44px; display: inline-flex; align-items: center; justify-content: center; gap: 4px; }
button:active { opacity: .6; }
main { min-height: 0; flex: 1; overflow-y: auto; padding-bottom: calc(var(--vcp-safe-bottom, 48px) + 12px); }
section { padding: 15px 16px; border-bottom: 1px solid var(--border-color); overflow-wrap: anywhere; }
.line > :last-child { margin-left: auto; flex-shrink: 0; font-size: 13px; }
small, p, code, .empty { font-size: 12px; opacity: .75; font-weight: 400; }
p { line-height: 1.65; margin-top: 5px; }
.counts { display: flex; flex-wrap: wrap; column-gap: 12px; }
.metrics { display: grid; grid-template-columns: 1fr 1.4fr .7fr; margin-top: 14px; font-size: 12px; }
strong { display: block; font-size: 22px; margin-top: 2px; }
progress { width: 100%; height: 5px; accent-color: var(--highlight-text); }
.filters { display: grid; grid-template-columns: repeat(4, 1fr); font-size: 12px; margin-top: 5px; }
.filters button { flex-wrap: wrap; border-bottom: 2px solid transparent; }
.filters [aria-pressed=true], .link { color: var(--highlight-text); font-weight: 600; }
.filters [aria-pressed=true] { border-bottom-color: currentColor; }
article { border-top: 1px solid var(--border-color); padding: 13px 0; }
.warning { color: var(--danger-color, #d44343); }
.link { margin-inline: auto; display: flex; }
.empty { padding: 28px 0; text-align: center; }
</style>
