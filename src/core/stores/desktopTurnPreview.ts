import { computed, onScopeDispose, shallowReactive, watch } from 'vue';
import type { ChatMessage, MessageShell } from '../types/chat';
import type { ConversationKey } from './chatSessionStore';
import { readLocalPreference, writeLocalPreference } from '../preferences/localPreference';
import { forgetDesktopSendRequest } from '../utils/desktopSendRequest';

type Topic = Pick<ConversationKey, 'ownerType' | 'ownerId' | 'topicId'>;
type Reply = {
  id: string;
  agentId?: string;
  name?: string;
  content: string;
  state: 'thinking' | 'streaming' | 'completed' | 'failed';
};
export interface DesktopTurnSnapshot {
  version: number;
  state: Reply['state'] | 'queued' | 'unavailable';
  replies: Reply[];
}
interface Turn extends Topic {
  id: string;
  timestamp: number;
  text?: string;
  delivery: 'sending' | 'unconfirmed' | 'accepted';
  userObserved: boolean;
  readInterrupted?: boolean;
  snapshot?: DesktopTurnSnapshot;
}
type ReadSnapshot = (topic: Topic, requestId: string, after: number) => Promise<DesktopTurnSnapshot>;
type Shell = (message: { role: string; name?: string; agentId?: string }) => MessageShell;
const sameTopic = (a: Topic, b: Topic) =>
  a.ownerType === b.ownerType && a.ownerId === b.ownerId && a.topicId === b.topicId;
const terminal = (s?: DesktopTurnSnapshot) =>
  s?.state === 'completed' || s?.state === 'failed' || s?.state === 'unavailable';
function authoritative(row: ChatMessage | undefined, reply: Reply) {
  if (!row || row.role !== 'assistant') return false;
  if (row.finishReason) return true;
  if (row.isThinking) return false;
  if (row.content && row.content.length >= reply.content.length && row.content.startsWith(reply.content))
    return true;
  if (row.content && reply.content.startsWith(row.content)) return false;
  return (
    (reply.state === 'completed' || reply.state === 'failed') && Boolean(row.content || row.blocks?.length)
  );
}
const storageKey = 'vcp.desktop.liveReceipts.v1';
// Retain only handles for WebView recovery; message bodies live in the regular chat database.
function restoreReceipts(): Turn[] {
  const stored = readLocalPreference(storageKey);
  if (!stored.ok || !stored.raw) return [];
  try {
    const receipts: unknown = JSON.parse(stored.raw);
    if (!Array.isArray(receipts)) return [];
    return receipts
      .slice(-64)
      .filter(
        (r) =>
          r &&
          ['agent', 'group'].includes(r.ownerType) &&
          typeof r.id === 'string' &&
          /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(r.id) &&
          typeof r.ownerId === 'string' &&
          typeof r.topicId === 'string' &&
          Number.isFinite(r.timestamp) &&
          r.timestamp > Date.now() - 86_400_000,
      )
      .map(({ ownerType, ownerId, topicId, id, timestamp }) => ({
        ownerType,
        ownerId,
        topicId,
        id,
        timestamp,
        delivery: 'accepted',
        userObserved: false,
      }));
  } catch {
    return [];
  }
}

/** Project receipt-bound desktop activity without feeding speculative rows into history sync or pagination. */
export function useDesktopTurnPreview(
  current: () => Topic | null,
  history: () => ChatMessage[],
  latest: () => boolean,
  userName: () => string,
  shell: Shell,
  read: ReadSnapshot,
  enabled: boolean,
) {
  const turns = shallowReactive(new Map<string, Turn>());
  if (enabled) for (const r of restoreReceipts()) turns.set(r.id, r);
  function saveReceipts() {
    const rows = [...turns.values()]
      .filter((t) => t.delivery === 'accepted' && !terminal(t.snapshot))
      .slice(-64)
      .map(({ ownerType, ownerId, topicId, id, timestamp }) => ({
        ownerType,
        ownerId,
        topicId,
        id,
        timestamp,
      }));
    writeLocalPreference(storageKey, JSON.stringify(rows));
  }
  function begin(topic: Topic, id: string, text: string) {
    for (const old of turns.values()) {
      if (old.delivery === 'accepted' && old.timestamp < Date.now() - 86_400_000) turns.delete(old.id);
    }
    const old = turns.get(id);
    turns.set(id, {
      ownerId: topic.ownerId,
      ownerType: topic.ownerType,
      topicId: topic.topicId,
      id,
      timestamp: old?.timestamp ?? Date.now(),
      text,
      delivery: 'sending',
      userObserved: old?.userObserved ?? false,
    });
  }
  function accept(id: string) {
    const t = turns.get(id);
    if (t && t.delivery !== 'accepted') {
      turns.set(id, { ...t, delivery: 'accepted' });
      forgetDesktopSendRequest(t.ownerType, t.ownerId, t.topicId, id);
      saveReceipts();
    }
  }
  function uncertain(id: string) {
    const t = turns.get(id);
    if (t && !t.userObserved && t.delivery !== 'accepted') turns.set(id, { ...t, delivery: 'unconfirmed' });
  }
  function applySnapshot(id: string, s: DesktopTurnSnapshot) {
    const t = turns.get(id);
    if (
      !t ||
      terminal(t.snapshot) ||
      (s.state !== 'unavailable' && t.snapshot && s.version < t.snapshot.version)
    )
      return;
    if (!t.readInterrupted && t.snapshot?.version === s.version && t.snapshot.state === s.state) return;
    const snapshot =
      s.state === 'unavailable' && t.snapshot?.replies.length
        ? { ...s, replies: t.snapshot.replies.filter(r => r.content) } : s;
    turns.set(id, { ...t, snapshot, readInterrupted: false });
    if (terminal(s)) saveReceipts();
  }

  const scoped = computed(() => {
    const key = current();
    return key ? [...turns.values()].filter((t) => sameTopic(key, t)) : [];
  });
  watch([history, scoped], ([rows, inTopic]) => {
    if (!latest()) return;
    const stored = new Map(rows.map((r) => [r.id, r]));
    for (const t of inTopic) {
      if (!t.userObserved && stored.has('msg_mobile_' + t.id)) {
        turns.set(t.id, { ...t, userObserved: true });
        accept(t.id); // The history can arrive before an ambiguous HTTP receipt.
      }
      const replies = t.snapshot?.replies;
      if (!replies || !(t.userObserved || stored.has('msg_mobile_' + t.id))) continue;
      // A private turn has one assistant. A group may still dispatch additional members.
      const privateReplyFinished =
        t.ownerType === 'agent' && replies.some((r) => stored.get(r.id)?.finishReason);
      if (
        (privateReplyFinished || terminal(t.snapshot)) &&
        replies.every((r) => authoritative(stored.get(r.id), r))
      ) {
        turns.delete(t.id);
        if (privateReplyFinished && !terminal(t.snapshot)) saveReceipts();
      }
    }
  });

  const displayHistory = computed(() => {
    const rows = history();
    if (!latest() || !scoped.value.length) return rows;
    const display = new Map(rows.map((row) => [row.id, row]));
    for (const t of scoped.value) {
      const userId = 'msg_mobile_' + t.id;
      const persistedUser = display.get(userId);
      if (!persistedUser && !t.userObserved && t.text !== undefined) {
        const name = userName();
        display.set(userId, {
          id: userId,
          role: 'user',
          name,
          shell: shell({ role: 'user', name }),
          content: t.text,
          timestamp: t.timestamp,
          desktopPreview: { requestId: t.id, state: t.delivery === 'accepted' ? 'received' : t.delivery },
        });
      }
      if (t.delivery !== 'accepted') continue;
      const snap = t.snapshot;
      if (!t.text && !persistedUser && !snap) continue;
      const started = snap && snap.state !== 'queued';
      const replies: Reply[] = snap?.replies.length
        ? snap.replies
        : terminal(snap)
          ? []
          : [
              {
                id: 'desktop_wait_' + t.id,
                content: '',
                state: 'thinking',
              },
            ];
      for (const [index, r] of replies.entries()) {
        if (t.readInterrupted && !r.content && !snap?.replies.length && !persistedUser && !t.text) continue;
        const stable = display.get(r.id);
        if (authoritative(stable, r)) continue;
        const agentId = r.agentId || (t.ownerType === 'agent' ? t.ownerId : undefined);
        const name = r.name || (t.ownerType === 'group' && !agentId ? '群聊' : undefined);
        display.set(r.id, {
          id: r.id,
          role: 'assistant',
          agentId,
          name,
          shell: shell({ role: 'assistant', agentId, name }),
          content: r.content,
          timestamp: stable?.timestamp ?? (persistedUser?.timestamp ?? t.timestamp) + index + 1,
          desktopPreview: {
            requestId: t.id,
            state: t.readInterrupted && r.state !== 'completed' && r.state !== 'failed'
              ? 'reconnecting' : snap?.state === 'unavailable' ? 'received' : started ? r.state : 'queued',
          },
        });
      }
    }
    return [...display.values()].sort((a, b) => a.timestamp - b.timestamp);
  });

  // Attached by ChatView. Leaving a topic stops renewing its long poll; returning resumes from its cursor.
  function observe(foreground: () => boolean) {
    const inflight = new Set<string>();
    let disposed = false;
    const eligible = () => !disposed && foreground() && current() && latest();
    const wanted = (t?: Turn) =>
      Boolean(
        t && eligible() && sameTopic(current()!, t) && t.delivery === 'accepted' && !terminal(t.snapshot),
      );
    const active = computed(() => (eligible() ? scoped.value.filter((t) => wanted(t)).map((t) => t.id) : []));
    async function follow(id: string) {
      inflight.add(id);
      let backoff = 500;
      try {
        while (wanted(turns.get(id))) {
          const t = turns.get(id)!;
          try {
            const snapshot = await read(t, id, t.snapshot?.version ?? 0);
            if (!wanted(turns.get(id))) return;
            applySnapshot(id, snapshot);
            backoff = 500;
          } catch {
            const last = turns.get(id);
            if (!last || !wanted(last)) return;
            if (!last.readInterrupted) turns.set(id, { ...last, readInterrupted: true });
            await new Promise((resolve) => setTimeout(resolve, backoff));
            backoff = Math.min(backoff * 2, 8000);
          }
        }
      } finally {
        inflight.delete(id);
      }
    }
    watch(
      active,
      (ids) => {
        for (const id of ids) if (!inflight.has(id)) void follow(id);
      },
      { immediate: true },
    );
    onScopeDispose(() => {
      disposed = true;
    });
  }
  return {
    begin,
    accept,
    uncertain,
    discard: (id: string) => turns.delete(id),
    failed: (id: string) => {
      const t = turns.get(id);
      return t?.delivery === 'unconfirmed' ? t : undefined;
    },
    displayHistory,
    observe,
  };
}
