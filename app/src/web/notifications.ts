import type { Notice } from '../server/types.ts';

/**
 * Notifications from this browser, for a Kansei tab that is open but not being looked at: an agent asks something,
 * finishes a reply or fails. They are made here, from the server's `notify` events, so they need the tab to stay
 * open; a closed tab hears nothing. The choice is this browser's own (the server keeps none of it), since the
 * permission is too.
 */
const KEY = 'kansei.notifications';

export type BrowserPermission = 'unsupported' | NotificationPermission;

/** What the browser allows. "unsupported": it has no notifications for pages (Safari on an iPhone, unless Kansei is on the Home Screen). */
export const browserPermission = (): BrowserPermission => (typeof Notification === 'undefined' ? 'unsupported' : Notification.permission);

/** Whether the owner turned notifications on in this browser, and the browser still allows them. */
export function browserNotificationsOn(): boolean {
  try { return localStorage.getItem(KEY) === '1' && browserPermission() === 'granted'; } catch { return false; }
}

/** Turns them on, asking the browser for permission the first time. Resolves with what the browser allows now. */
export async function enableBrowserNotifications(): Promise<BrowserPermission> {
  if (typeof Notification === 'undefined') return 'unsupported';
  const permission = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
  try { if (permission === 'granted') localStorage.setItem(KEY, '1'); } catch { /* private mode: it lasts until the tab closes */ }
  return permission;
}

export function disableBrowserNotifications(): void {
  try { localStorage.removeItem(KEY); } catch { /* private mode */ }
}

/** Questions this tab shows as notifications, by agent: they go once the agent no longer waits for an answer. */
const questions = new Map<string, Notification[]>();

/** Takes down what an agent asked: it was answered, dismissed, withdrawn or timed out. */
export function closeQuestions(agentId: string): void {
  for (const shown of questions.get(agentId) ?? []) shown.close();
  questions.delete(agentId);
}

/**
 * Shows a notice, unless the owner is looking at the chat it is about. `open` runs when they click it, after this
 * tab has come to the front.
 */
export function showBrowserNotification(notice: Notice, selectedId: string | null, open: () => void): void {
  if (!browserNotificationsOn()) return;
  const watching = document.visibilityState === 'visible' && document.hasFocus() && notice.agentId === selectedId;
  if (watching) return;
  try {
    const shown = new Notification(notice.title, {
      body: notice.body,
      // A second Kansei tab does not say it twice. A question has a tag of its own: a browser shows a notification
      // with a tag it already shows without a sound, so a second question in the same reply would go unnoticed.
      ...(notice.promptId ?? notice.messageId ? { tag: notice.promptId ?? notice.messageId } : {}),
      icon: document.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]')?.href,
    });
    shown.onclick = () => { window.focus(); open(); shown.close(); };
    if (notice.kind === 'question' && notice.agentId) questions.set(notice.agentId, [...questions.get(notice.agentId) ?? [], shown]);
  } catch { /* some browsers only notify from a service worker; nothing to show then */ }
}
