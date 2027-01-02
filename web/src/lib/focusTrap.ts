/**
 * UX-AUDIT-13c：自绘弹层（ImageLightbox / ConfirmDialog / LogoutConfirmDialog）的焦点管理。
 *
 * 项目里这些弹层是 fixed 覆盖层 + role="dialog"，不是原生 <dialog>，需要补：
 *  - 打开时把焦点移入弹层（优先 [data-dialog-autofocus]，否则首个可交互控件）
 *  - Tab / Shift+Tab 在弹层内循环，不跑到背后的页面
 *  - 关闭（卸载）时把焦点还给打开前的元素
 *
 * 不读写 storage / env / 网络，满足前端组件隔离约束。
 */

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'textarea:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

function isVisible(element: HTMLElement): boolean {
  if (element.hidden) return false;
  if (element.getAttribute('aria-hidden') === 'true') return false;
  // offsetParent 为 null 通常表示 display:none（fixed 定位元素在部分浏览器也为 null，故仅作辅助）
  const style = window.getComputedStyle(element);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  return true;
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const nodes = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return nodes.filter((node) => isVisible(node));
}

export function createFocusTrap(container: HTMLElement): () => void {
  if (typeof document === 'undefined') return () => {};

  const previouslyFocused =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;

  const preferred = container.querySelector<HTMLElement>('[data-dialog-autofocus]');
  const initial = (preferred && isVisible(preferred) ? preferred : getFocusableElements(container)[0]) ?? container;
  if (initial === container) {
    if (!container.hasAttribute('tabindex')) container.setAttribute('tabindex', '-1');
  }
  // preventScroll：弹层打开时不要因为聚焦把底层滚动容器带动滚动
  initial.focus({ preventScroll: true });

  function handleKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Tab') return;
    const focusable = getFocusableElements(container);
    if (focusable.length === 0) {
      event.preventDefault();
      container.focus({ preventScroll: true });
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (event.shiftKey) {
      if (!active || active === first || !container.contains(active)) {
        event.preventDefault();
        last.focus({ preventScroll: true });
      }
    } else if (!active || active === last || !container.contains(active)) {
      event.preventDefault();
      first.focus({ preventScroll: true });
    }
  }

  document.addEventListener('keydown', handleKeydown, true);

  return () => {
    document.removeEventListener('keydown', handleKeydown, true);
    if (previouslyFocused && document.contains(previouslyFocused)) {
      previouslyFocused.focus({ preventScroll: true });
    }
  };
}
