import { effectScope, nextTick, ref } from 'vue';
import { expect, it, vi } from 'vitest';
import { useAutoSyncReload } from '@/core/composables/useAutoSyncReload';

it('retains receipts across startup and suspension and serializes overlapping refreshes', async () => {
  const scope = effectScope();
  const ready = ref(false);
  let finish!: () => void;
  const reload = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  const request = scope.run(() => useAutoSyncReload(() => ready.value, reload))!;
  request();
  request();
  expect(reload).not.toHaveBeenCalled();
  ready.value = true;
  await nextTick();
  expect(reload).toHaveBeenCalledTimes(1);
  request();
  request();
  expect(reload).toHaveBeenCalledTimes(1);
  ready.value = false;
  finish();
  await nextTick();
  expect(reload).toHaveBeenCalledTimes(1);
  ready.value = true;
  await nextTick();
  expect(reload).toHaveBeenCalledTimes(2);
  request();
  finish();
  await nextTick();
  expect(reload).toHaveBeenCalledTimes(3);
  scope.stop();
  request();
  finish();
  await nextTick();
  expect(reload).toHaveBeenCalledTimes(3);
});

it('retries a failed view refresh without asking the user to synchronize again', async () => {
  vi.useFakeTimers();
  const scope = effectScope();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const reload = vi.fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('interrupted read'))
      .mockResolvedValue(undefined);
    const request = scope.run(() => useAutoSyncReload(() => true, reload))!;
    request();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reload).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reload).toHaveBeenCalledTimes(2);
  } finally {
    scope.stop();
    warn.mockRestore();
    vi.useRealTimers();
  }
});
