import { computed } from 'vue';
import { useAssistantStore } from '../stores/assistant';
import { useChatSessionStore } from '../stores/chatSessionStore';
import { useSettingsStore } from '../stores/settings';
import { isIOS } from '../utils/platform';

const labels = new Map([
  ['meeting', '会议模式'], ['coordinator', '统筹接话'], ['sequential', '顺序发言'],
  ['naturerandom', '自然随机'], ['invite_only', '邀请发言'], ['jev', 'JEV 智控'],
  ['game', '游戏模式'],
]);

export function desktopModeLabel(mode?: string | null) {
  return mode ? labels.get(mode) ?? '电脑自定义模式' : '等待同步';
}

export function useDesktopGroup() {
  const settings = useSettingsStore();
  const assistants = useAssistantStore();
  const session = useChatSessionStore();
  const configured = computed(() => {
    const sync = settings.settings?.sync;
    return Boolean(isIOS && sync?.httpUrl?.trim() && sync.serverUrl?.trim() && sync.token?.trim());
  });
  const group = computed(() => {
    const key = session.currentConversationKey;
    if (!isIOS || key?.ownerType !== 'group') return null;
    return assistants.groups.find(item => item.id === key.ownerId) ?? null;
  });
  const mode = computed(() => {
    const current = group.value;
    if (!configured.value || !current?.desktopMode || !current.members.length ||
        !session.currentTopicId?.startsWith('group_topic_') || current.desktopMode === 'game') return null;
    return current.desktopMode;
  });
  return { configured, group, mode };
}
