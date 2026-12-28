/** 仅在收件气泡与滚动面板、浏览器视口均有交集时逐条确认。 */
export function observeUnreadBubbles(
  panel: HTMLElement,
  conversation: string,
  current: () => boolean,
  unread: Set<string>,
  inFlight: Set<string>,
  confirm: (id: string) => Promise<void>,
): () => void {
  const visible = new Set<HTMLElement>();
  let draining = false;
  let closed = false;
  async function drain(): Promise<void> {
    if (draining) return;
    draining = true;
    try {
      for (const el of visible) {
        visible.delete(el);
        const id = el.dataset.inboundId;
        if (closed || !current() || !id || el.dataset.conversation !== conversation ||
            !unread.has(id) || inFlight.has(id) || !panel.contains(el)) continue;
        const box = el.getBoundingClientRect();
        const area = panel.getBoundingClientRect();
        if (!box.width || !box.height || box.right <= Math.max(0, area.left) ||
            box.left >= Math.min(innerWidth, area.right) || box.bottom <= Math.max(0, area.top) ||
            box.top >= Math.min(innerHeight, area.bottom)) continue;
        inFlight.add(id);
        try {
          await confirm(id);
        } catch {
          // 保留未读，下一轮同步或重新进入视口时再试。
        } finally {
          inFlight.delete(id);
        }
      }
    } finally {
      draining = false;
    }
  }
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const el = entry.target as HTMLElement;
      if (entry.isIntersecting) visible.add(el);
      else visible.delete(el);
    }
    void drain();
  });
  panel.querySelectorAll('[data-inbound-id]').forEach(el => observer.observe(el));
  return () => { closed = true; observer.disconnect(); visible.clear(); };
}
