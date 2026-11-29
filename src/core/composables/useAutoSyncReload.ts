import { onScopeDispose, watch } from 'vue';

/** Retain native sync receipts until the foreground view can read the committed DB. */
export function useAutoSyncReload(ready: () => boolean, reload: () => Promise<void>) {
  let pending = false;
  let running = false;
  let disposed = false;
  let retry: ReturnType<typeof setTimeout> | undefined;

  const drain = async () => {
    if (running || disposed || !ready() || !pending) return;
    running = true;
    clearTimeout(retry);
    try {
      while (pending && !disposed && ready()) {
        pending = false;
        await reload();
      }
    } catch (error) {
      pending = true;
      console.warn('[AutoSync] Data reload failed:', error);
      if (!disposed && ready()) retry = setTimeout(drain, 5_000);
    } finally {
      running = false;
    }
  };

  watch(ready, () => { void drain(); });
  onScopeDispose(() => {
    disposed = true;
    clearTimeout(retry);
  });
  return () => {
    pending = true;
    void drain();
  };
}
