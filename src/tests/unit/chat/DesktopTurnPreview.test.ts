import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { effectScope, nextTick } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import InputEnhancer from '@/features/chat/InputEnhancer.vue';
import MessageRenderer from '@/features/chat/MessageRenderer.vue';
import { useChatHistoryStore } from '@/core/stores/chatHistoryStore';
import { useChatSessionStore } from '@/core/stores/chatSessionStore';
import { useAssistantStore } from '@/core/stores/assistant';
import { useNotificationStore } from '@/core/stores/notification';
import { useSettingsStore } from '@/core/stores/settings';
import { useOverlayStore } from '@/core/stores/overlay';
import { makeConfigSnapshot, makeSettings } from '@/tests/helpers/config';
import CoreStatusIndicator from '@/components/ui/CoreStatusIndicator.vue';
import type { DesktopTurnSnapshot } from '@/core/stores/desktopTurnPreview';
import { installWindow, mockWindowRead, windowPage } from '@/tests/helpers/chatWindow';
import { invokeMock, mockInvoke } from '@/tests/mocks/tauri';

vi.mock('@/core/utils/platform', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/core/utils/platform')>()),
  isIOS: true,
}));
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
let pinia: ReturnType<typeof createPinia>;
const owner = { id: 'agent-a', type: 'agent' as const };
beforeEach(() => {
  localStorage.clear();
  pinia = createPinia();
  setActivePinia(pinia);
});
afterEach(() => {
  disposePinia(pinia);
});

async function openMeeting(topic = 'group_topic_1') {
  const group = { type: 'group' as const, id: 'team' };
  useAssistantStore().groups = [{
    id: group.id, name: 'Test', avatarCalculatedColor: null, members: ['agent-a'],
    mode: 'sequential', desktopMode: 'meeting',
  }];
  installWindow(useChatSessionStore(), group, topic);
  mockWindowRead([]);
  await useChatHistoryStore().ensureWindow();
}

it('displays the synced desktop mode and actual sync receipt independently of VCPLog', async () => {
  await openMeeting();
  useSettingsStore().snapshot = makeConfigSnapshot(makeSettings({
    'sync.serverUrl': 'wss://fixture.invalid', 'sync.httpUrl': 'https://fixture.invalid', 'sync.token': 'fixture',
  }));
  const status = useNotificationStore();
  const panel = vi.spyOn(useOverlayStore(), 'openSyncSession').mockImplementation(() => {});
  const view = mount(CoreStatusIndicator, { global: { plugins: [pinia] } });
  try {
    expect(view.text()).toContain('会议模式');
    status.updateDesktopSync({ sessionId: 2, status: 'connecting' });
    await nextTick();
    expect(view.text()).toContain('同步中');
    status.updateDesktopSync({ sessionId: 2, status: 'completed' });
    status.updateDesktopSync({ sessionId: 1, status: 'error' });
    await nextTick();
    expect(view.text()).toContain('已同步');
    expect(view.text()).not.toContain('VCPLog 未连接');
    status.desktopReachable = false;
    await nextTick();
    expect(view.text()).toContain('检查连接');
    await view.get('button').trigger('click');
    expect(panel).toHaveBeenCalledOnce();
    const store = useAssistantStore();
    store.groups = [{ ...store.groups[0], desktopMode: 'coordinator' }];
    await nextTick();
    expect(view.text()).toContain('统筹接话');
    expect(store.groups[0].mode).toBe('sequential');
  } finally {
    view.unmount();
  }
});

it('keeps stable rows and reloads new replies and incomplete messages after an automatic sync', async () => {
  const history = useChatHistoryStore();
  installWindow(useChatSessionStore(), owner, 'default');
  const stable = { id: 'a', role: 'user' as const, timestamp: 1, content: 'first', updatedAt: 1, content_hash: 'h1' };
  const partial = { id: 'b', role: 'assistant' as const, timestamp: 2, content: '', isThinking: true };
  mockWindowRead([stable, partial]);
  await history.ensureWindow();
  const existing = history.currentChatHistory[0];
  const final = { ...partial, content: 'done', isThinking: false };
  const other = { ...final, id: 'c', timestamp: 3, content: 'another speaker' };
  mockInvoke('reconcile_chat_window', args => {
    expect(args?.force).toBe(false);
    expect(args?.known).toEqual([expect.objectContaining({ id: 'a', contentHash: 'h1', updatedAt: 1 })]);
    return { ...windowPage([final, other]), memberIds: ['a', 'b', 'c'] };
  });
  await history.reconcileWindow(false, true);
  expect(history.currentChatHistory[0]).toBe(existing);
  expect(history.displayHistory.map(row => row.content)).toEqual(['first', 'done', 'another speaker']);
});

it('preserves unsupported meeting drafts and never dispatches a declined message to local speakers', async () => {
  await openMeeting();
  const history = useChatHistoryStore();
  const clear = vi.fn();
  const route = vi.fn(() => false);
  mockInvoke('route_desktop_continuation_message', route);
  await history.sendMessage('a'.repeat(8001), clear);
  expect(clear).not.toHaveBeenCalled();
  expect(route).not.toHaveBeenCalled();
  await history.sendMessage('meeting request', clear);
  expect(route).toHaveBeenCalledOnce();
  expect(history.displayHistory[0].desktopPreview?.state).toBe('unconfirmed');
  expect(invokeMock.mock.calls.some(([cmd]) =>
    cmd === 'append_single_message' || cmd === 'handle_group_chat_message')).toBe(false);
});

it('keeps a meeting draft in the default topic and routes a supported turn once', async () => {
  await openMeeting('default');
  const history = useChatHistoryStore();
  const clear = vi.fn();
  const route = vi.fn(() => true);
  mockInvoke('route_desktop_continuation_message', route);
  await history.sendMessage('start', clear);
  expect(clear).not.toHaveBeenCalled();
  expect(route).not.toHaveBeenCalled();
  await openMeeting();
  await history.sendMessage('start', clear);
  expect(clear).toHaveBeenCalledOnce();
  expect(route).toHaveBeenCalledOnce();
  expect(history.displayHistory[0].desktopPreview?.state).toBe('received');
});

it('echoes and clears the composer before ACK, shows actual thinking and partial text, then keeps the synced final', async () => {
  const session = useChatSessionStore(),
    history = useChatHistoryStore();
  installWindow(session, owner, 'default');
  mockWindowRead([]);
  await history.ensureWindow();
  const receipt = deferred<boolean>();
  mockInvoke('route_desktop_continuation_message', () => receipt.promise);
  const reads: ReturnType<typeof deferred<DesktopTurnSnapshot>>[] = [];
  mockInvoke('read_desktop_turn_live', () => {
    const d = deferred<DesktopTurnSnapshot>();
    reads.push(d);
    return d.promise;
  });
  const scope = effectScope();
  scope.run(() => history.observeDesktopTurns(() => true));
  const input = mount(InputEnhancer, {
    props: {
      onSend: (s: string, clear: () => void) => {
        void history.sendMessage(s, clear);
      },
    },
    global: { plugins: [pinia], directives: { longpress: {}, guide: {} } },
  });
  const textarea = input.get('textarea');
  let bubble: ReturnType<typeof mount> | undefined;
  try {
    await textarea.setValue('hello desktop');
    await input.get('[aria-label="发送消息"]').trigger('click');
    await vi.waitFor(() => expect(history.displayHistory[0]?.content).toBe('hello desktop'));
    expect((textarea.element as HTMLTextAreaElement).value).toBe('');
    expect(history.currentChatHistory).toHaveLength(0); // No speculative DB or window row.
    expect(history.displayHistory[0].desktopPreview?.state).toBe('sending');
    const user = history.displayHistory[0];
    await textarea.setValue('next draft');
    receipt.resolve(true);
    await flushPromises();
    expect(history.displayHistory[1].desktopPreview?.state).toBe('queued');
    expect((textarea.element as HTMLTextAreaElement).value).toBe('next draft');
    const replyId = 'agent-result';
    const snap = (
      version: number,
      state: 'thinking' | 'streaming' | 'completed',
      content: string,
    ): DesktopTurnSnapshot => ({ version, state, replies: [{ id: replyId, name: 'Agent', state, content }] });
    reads[0].resolve(snap(1, 'thinking', ''));
    await flushPromises();
    bubble = mount(MessageRenderer, {
      props: { message: history.displayHistory[1] },
      global: { plugins: [pinia], directives: { longpress: {} } },
    });
    expect(bubble.text()).toContain('正在思考');
    reads[1].resolve(snap(2, 'streaming', 'first'));
    await flushPromises();
    await bubble.setProps({ message: history.displayHistory[1] });
    expect(bubble.text()).toContain('first');
    expect(bubble.text()).not.toContain('正在思考');
    const storedUser = { id: user.id, role: 'user', content: 'hello desktop', timestamp: user.timestamp };
    const storedReply = {
      id: replyId,
      role: 'assistant',
      content: 'first and final',
      timestamp: user.timestamp + 1,
      finishReason: 'stop',
    };
    mockInvoke('reconcile_chat_window', () => windowPage([storedUser, storedReply]));
    await history.reconcileWindow(true);
    reads[2].resolve(snap(3, 'streaming', 'first and'));
    await flushPromises();
    expect(history.displayHistory.map((x) => [x.id, x.content])).toEqual([
      [user.id, 'hello desktop'],
      [replyId, 'first and final'],
    ]);
    expect(history.displayHistory[1].desktopPreview).toBeUndefined();
    expect(reads).toHaveLength(3);
    expect(history.displayHistory.every((r) => !r.desktopPreview)).toBe(true);
    expect(
      invokeMock.mock.calls.filter(([cmd]) => cmd === 'route_desktop_continuation_message'),
    ).toHaveLength(1);
    expect(
      invokeMock.mock.calls.some(
        ([cmd]) => cmd === 'append_single_message' || cmd === 'handle_agent_chat_message',
      ),
    ).toBe(false);
  } finally {
    scope.stop();
    bubble?.unmount();
    input.unmount();
  }
});

it('restores the original composer when the desktop declines the turn and the local save fails', async () => {
  const session = useChatSessionStore(),
    history = useChatHistoryStore();
  installWindow(session, owner, 'local');
  mockWindowRead([]);
  await history.ensureWindow();
  mockInvoke('route_desktop_continuation_message', () => false);
  mockInvoke('append_single_message', () => {
    throw new Error('disk unavailable');
  });
  const input = mount(InputEnhancer, {
    props: { onSend: history.sendMessage },
    global: { plugins: [pinia], directives: { longpress: {}, guide: {} } },
  });
  try {
    const textarea = input.get('textarea');
    await textarea.setValue('recover this draft');
    await input.get('[aria-label="发送消息"]').trigger('click');
    await vi.waitFor(() =>
      expect(invokeMock.mock.calls.some(([cmd]) => cmd === 'append_single_message')).toBe(true),
    );
    expect((textarea.element as HTMLTextAreaElement).value).toBe('recover this draft');
    expect(history.displayHistory).toHaveLength(0);
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === 'handle_agent_chat_message')).toBe(false);
  } finally {
    input.unmount();
  }
});

it('retries ambiguous delivery with the same ID, ignores late polls in another topic', async () => {
  const session = useChatSessionStore(),
    history = useChatHistoryStore();
  installWindow(session, owner, 'a');
  mockWindowRead([]);
  await history.ensureWindow();
  const requests: string[] = [];
  mockInvoke('route_desktop_continuation_message', (args) => {
    requests.push(String(args?.requestId));
    if (requests.length === 1) throw new Error('lost ACK');
    return true;
  });
  const late = deferred<DesktopTurnSnapshot>();
  mockInvoke('read_desktop_turn_live', () => late.promise);
  const scope = effectScope();
  scope.run(() => history.observeDesktopTurns(() => true));
  try {
    const clear = vi.fn();
    await history.sendMessage('same text', clear);
    expect(history.displayHistory[0].desktopPreview?.state).toBe('unconfirmed');
    await history.retryDesktopTurn(requests[0]);
    await flushPromises();
    expect(requests).toEqual([requests[0], requests[0]]);
    expect(clear).toHaveBeenCalledTimes(1);
    installWindow(session, owner, 'b');
    await history.ensureWindow();
    late.resolve({
      version: 4,
      state: 'completed',
      replies: [{ id: 'previous-reply', state: 'completed', content: 'other conversation' }],
    });
    await flushPromises();
    await nextTick();
    expect(history.displayHistory).toHaveLength(0);
  } finally {
    scope.stop();
  }
});
