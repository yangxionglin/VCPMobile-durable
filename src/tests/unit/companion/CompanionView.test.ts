import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { useOverlayStore } from '@/core/stores/overlay';
import { invokeMock, mockInvoke } from '@/tests/mocks/tauri';
import CompanionView from '@/features/companion/CompanionView.vue';

vi.mock('@/core/stores/appLifecycle', () => ({
  useAppLifecycleStore: () => ({ lifecycleSnapshot: { phase: 'active' } }),
}));

const command = 'read_companion_progress';
const progress = {
  at: 1700000000000, freeGB: 80, memoryFreeMB: 1000,
  campaign: { status: '等待复核', published: 31, reviewed: 32, total: 40, held: 1 },
  crew: { id: 'sample-run', latest: 1699999999000, done: true },
  tasks: [
    { ref: '2222abcd', owner: '甲', status: 'running', updated: 1699999999000, steps: 3, finished: 2 },
    { ref: '1212abcd', owner: '乙', status: 'failed', updated: 1600000000000 },
  ],
};
const show = () => mount(CompanionView, { props: { isOpen: true, active: true, zIndex: 35 } });
let pinia: ReturnType<typeof createPinia>;
beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  mockInvoke(command, () => progress);
});
afterEach(() => {
  disposePinia(pinia);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('uses the page stack, respects pages above it and returns to the previous page', () => {
  const overlay = useOverlayStore();
  overlay.openLogCenter();
  overlay.openCompanion();
  overlay.openCompanion();
  overlay.openTaskCenter();
  overlay.closeCompanion();
  expect(overlay.pageStackTop?.type).toBe('taskCenter');
  overlay.popPage();
  expect(overlay.isCompanionOpen).toBe(true);
  overlay.closeCompanion();
  expect(overlay.pageStackTop?.type).toBe('logCenter');
  overlay.popToRoot();
});

it('reads a progress summary with no URL or token from the UI and filters older issues', async () => {
  const view = show();
  await flushPromises();
  expect(invokeMock.mock.calls.filter(c => c[0] === command)).toEqual([[command]]);
  expect(view.text()).toContain('等待复核');
  expect(view.text()).toContain('sample-run');
  expect(view.text()).toContain('已结束');
  expect(view.text()).toContain('2 / 3 步');
  expect(view.text()).not.toContain('1212abcd');
  await view.findAll('.filters button')[2].trigger('click');
  expect(view.text()).toContain('1212abcd');
  expect(view.text()).not.toContain('2222abcd');
  await view.get('[aria-label="返回"]').trigger('click');
  expect(view.emitted('close')).toHaveLength(1);
  view.unmount();
});

it('pauses off screen, refreshes immediately on return and discards late replies', async () => {
  const read = vi.fn(async () => progress);
  mockInvoke(command, read);
  const view = show();
  await flushPromises();
  await vi.advanceTimersByTimeAsync(15000);
  expect(read).toHaveBeenCalledTimes(2);
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  document.dispatchEvent(new Event('visibilitychange'));
  await nextTick();
  await vi.advanceTimersByTimeAsync(30000);
  expect(read).toHaveBeenCalledTimes(2);
  expect(view.text()).not.toContain('sample-run');
  visibility.mockReturnValue('visible');
  document.dispatchEvent(new Event('visibilitychange'));
  await flushPromises();
  expect(read).toHaveBeenCalledTimes(3);
  let deliver!: (data: unknown) => void;
  mockInvoke(command, () => new Promise(resolve => { deliver = resolve; }));
  await view.get('[aria-label="刷新电脑进度"]').trigger('click');
  await view.setProps({ active: false });
  deliver(progress);
  await flushPromises();
  expect(view.text()).not.toContain('sample-run');
  await view.setProps({ isOpen: false });
  view.unmount();
  mockInvoke(command, read);
  await vi.advanceTimersByTimeAsync(60000);
  expect(read).toHaveBeenCalledTimes(3);
});

it('marks stale data on disconnect and clears it when authorization expires', async () => {
  const view = show();
  await flushPromises();
  mockInvoke(command, () => Promise.reject('OFFLINE'));
  await vi.advanceTimersByTimeAsync(15000);
  expect(view.text()).toContain('上次读取');
  expect(view.text()).toContain('sample-run');
  const rejected = vi.fn(() => Promise.reject('UNAUTHORIZED'));
  mockInvoke(command, rejected);
  await vi.advanceTimersByTimeAsync(30000);
  expect(view.text()).toContain('同步令牌');
  expect(view.text()).not.toContain('sample-run');
  await vi.advanceTimersByTimeAsync(60000);
  expect(rejected).toHaveBeenCalledOnce();
  mockInvoke(command, () => ({ ...progress, tasks: null, crew: null, campaign: null }));
  await view.get('.link').trigger('click');
  await flushPromises();
  expect(view.text()).toContain('暂时无法读取工单');
  view.unmount();
});
