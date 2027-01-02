/** @jsxImportSource preact */
/**
 * UX-APPLE-9：图片全屏灯箱（ImageLightbox）
 * UX-APPLE-10：移动端滑动手势（左右滑切图、双指缩放、下滑关闭）
 *
 * 纯前端组件，给 PostCard / Profile 帖图网格点开用。
 * 行为要点：
 *  - 固定全屏 + 黑色半透明背景（bg-black/85）+ z-50
 *  - 键盘：左右切图 / ESC 关闭 / + - 缩放 / 0 重置
 *  - 滚轮缩放（带 ctrl/meta 修饰键避免误触）
 *  - 触控：单指水平滑 > 屏宽 25% 切图；垂直下滑 > 屏高 20% 关闭；
 *    双指缩放（pointer 双点算距离变化）；已缩放时滑动 = 平移
 *  - 单图时隐藏左右翻页按钮
 *  - mount 时锁 body 滚动，cleanup 复原
 *  - 单图点击图片本身 = 关闭；非图片区域（背景）点击 = 关闭
 *  - 不用任何 PII / 持久化；不读 storage / import.meta.env / fetch
 *
 * §F-02 红线：零 worker-a / WORKER_A_URL / localhost:8787 字面量；零 lib/api
 * 引用；零 storage / import.meta.env 访问。详见 .cursor/rules/04-frontend-guidelines.mdc。
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { CSSProperties, VNode } from 'preact';
import { t } from '../lib/i18n';
import { createFocusTrap } from '../lib/focusTrap';
import { MediaImage } from './MediaImage';

/**
 * 缩放下限 / 上限（CSS transform: scale 倍数）
 * UX-APPLE-10d：上限 8x——长截图在 80vh 适配高度下可能只有约 90px 宽（如 1080×7896 文章截图），
 * 4x 仍不足以让文字放大到帖子卡片宽度；同时视口固定为 90vw×80vh，放大后可平移查看全图。
 */
const MIN_SCALE = 1;
const MAX_SCALE = 8;
const SCALE_STEP = 0.25;

/** 触屏手势阈值（按屏宽/屏高比例计算触发距离） */
const SWIPE_HORIZONTAL_RATIO = 0.25;
const SWIPE_VERTICAL_RATIO = 0.2;
/** 双指缩放最小变化像素（避免轻微抖动导致缩放跳变） */
const PINCH_MIN_DELTA = 8;
/** 位移超出容差前不算「已开始拖动」 */
const DRAG_START_THRESHOLD = 6;
/** UX-AUDIT-13c：快速轻扫速度阈值（px/ms，约 110px/s；与 EMIL RULES 一致） */
const SWIPE_VELOCITY_THRESHOLD = 0.11;
/** 抬手前停顿超过该时长视为「手指已停」→ 速度归零（避免停顿后仍按旧速度甩出） */
const VELOCITY_REST_MS = 50;

export interface ImageLightboxProps {
  /** 待展示的图片 URL 列表（至少 1 张） */
  readonly images: readonly string[];
  /** 当前展示的下标（0-based） */
  readonly index: number;
  /** 关闭回调（ESC / 背景点击 / 关闭按钮） */
  readonly onClose: () => void;
  /** 切到指定下标回调（左右键 / 翻页按钮） */
  readonly onIndexChange?: (next: number) => void;
  /** 图片 alt 文本（用于 a11y） */
  readonly alt?: string;
}

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function wrapIndex(next: number, total: number): number {
  if (total <= 0) return 0;
  const mod = ((next % total) + total) % total;
  return mod;
}

export function ImageLightbox({
  images,
  index,
  onClose,
  onIndexChange,
  alt,
}: ImageLightboxProps): VNode | null {
  const total = images.length;
  const safeIndex = clamp(index, 0, Math.max(0, total - 1));
  const currentSrc = total > 0 ? images[safeIndex] : '';
  const [scale, setScale] = useState(MIN_SCALE);
  const [tx, setTx] = useState(0);
  const [ty, setTy] = useState(0);
  // UX-AUDIT-13c：拖动/双指期间禁用 transform 过渡（track 阶段必须 1:1 跟手），松手才走过渡
  const [dragging, setDragging] = useState(false);
  const hasMultiple = total > 1;

  // UX-APPLE-10c：平移必须跨手势累积，并按裁剪框限制范围，避免松手/再次拖动时回弹或把图片拖出屏幕
  // UX-APPLE-10d：裁剪框改为固定的 90vw×80vh 视口（不再随未放大图片 shrink-to-fit 成一条窄缝）
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const txRef = useRef(0);
  const tyRef = useRef(0);
  const dragOriginRef = useRef<{ tx: number; ty: number }>({ tx: 0, ty: 0 });

  // UX-APPLE-10b：scale 必须走 ref，pointer 监听器不能读闭包里的过期 scale
  const scaleRef = useRef(MIN_SCALE);

  function clampPan(nextTx: number, nextTy: number, nextScale: number): { tx: number; ty: number } {
    const stage = stageRef.current;
    const img = stage ? (stage.querySelector('img') as HTMLImageElement | null) : null;
    if (!stage || !img) return { tx: nextTx, ty: nextTy };
    // 缩放后的图片内容超出裁剪框的宽高各一半，就是允许平移的最大距离
    const maxX = Math.max(0, (img.offsetWidth * nextScale - stage.clientWidth) / 2);
    const maxY = Math.max(0, (img.offsetHeight * nextScale - stage.clientHeight) / 2);
    return { tx: clamp(nextTx, -maxX, maxX), ty: clamp(nextTy, -maxY, maxY) };
  }

  const commitPan = (nextTx: number, nextTy: number, nextScale: number = scaleRef.current): void => {
    const bounded = clampPan(nextTx, nextTy, nextScale);
    txRef.current = bounded.tx;
    tyRef.current = bounded.ty;
    setTx(bounded.tx);
    setTy(bounded.ty);
  };

  const resetPan = (): void => {
    txRef.current = 0;
    tyRef.current = 0;
    setTx(0);
    setTy(0);
  };

  const commitScale = (next: number): void => {
    const clamped = clamp(next, MIN_SCALE, MAX_SCALE);
    scaleRef.current = clamped;
    setScale(clamped);
    // 缩放变化后立即把已有位移夹回新的边界；1x 时位移归零
    commitPan(txRef.current, tyRef.current, clamped);
  };

  // UX-APPLE-10：pointer 拖动状态机（单指 pan / 双指 pinch）
  // UX-APPLE-10b：suppressClickRef 吞掉手势结束后的合成 click，避免滑切图后又关灯箱
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const startDistanceRef = useRef<number>(0);
  const startScaleRef = useRef<number>(MIN_SCALE);
  const dragStartRef = useRef<{ x: number; y: number; index: number } | null>(null);
  const draggingRef = useRef<boolean>(false);
  const pinchActiveRef = useRef<boolean>(false);
  const suppressClickRef = useRef<boolean>(false);
  /** UX-AUDIT-13c：单指最近一次 move 的位置/速度（px/ms），用于抬手速度甩动判定 */
  const lastMoveRef = useRef<{ x: number; y: number; t: number; vx: number; vy: number; valid: boolean }>({
    x: 0,
    y: 0,
    t: 0,
    vx: 0,
    vy: 0,
    valid: false,
  });

  const armClickSuppress = (): void => {
    suppressClickRef.current = true;
  };
  const consumeSuppressedClick = (): boolean => {
    if (!suppressClickRef.current) return false;
    suppressClickRef.current = false;
    return true;
  };

  // ESC / 方向键 / 缩放键；与 body / main 锁滚动
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    // UX-AUDIT-13c：实际滚动容器是 main.hailuo-main-scroll（/post/ 裸页是 main），body 锁不到它
    const mainScroll = document.querySelector<HTMLElement>('main.hailuo-main-scroll, main');
    const prevMainOverflow = mainScroll?.style.overflow ?? '';
    if (mainScroll) mainScroll.style.overflow = 'hidden';

    function handleKey(event: KeyboardEvent): void {
      // 不拦截用户输入（虽然灯箱全屏但保留扩展位）
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (!hasMultiple) return;
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        const next = wrapIndex(safeIndex + 1, total);
        onIndexChange?.(next);
        commitScale(MIN_SCALE);
        resetPan();
        return;
      }
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        const next = wrapIndex(safeIndex - 1, total);
        onIndexChange?.(next);
        commitScale(MIN_SCALE);
        resetPan();
        return;
      }
      if (event.key === '+' || event.key === '=') {
        event.preventDefault();
        commitScale(scaleRef.current + SCALE_STEP);
        return;
      }
      if (event.key === '-' || event.key === '_') {
        event.preventDefault();
        commitScale(scaleRef.current - SCALE_STEP);
        return;
      }
      if (event.key === '0') {
        event.preventDefault();
        commitScale(MIN_SCALE);
        resetPan();
      }
    }
    window.addEventListener('keydown', handleKey);
    return () => {
      window.removeEventListener('keydown', handleKey);
      document.body.style.overflow = prevOverflow;
      if (mainScroll) mainScroll.style.overflow = prevMainOverflow;
    };
  }, [hasMultiple, safeIndex, total, onClose, onIndexChange]);

  // UX-AUDIT-13c：焦点进入灯箱（关闭按钮）、Tab 不跑到背景帖子、关闭时还焦点给打开图片的按钮
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    return createFocusTrap(dialog);
  }, []);

  // 切图时重置缩放/位移
  useEffect(() => {
    commitScale(MIN_SCALE);
    resetPan();
  }, [safeIndex]);

  // UX-APPLE-10 / 10b：pointer 事件（单指 pan / 双指 pinch / 滑切图 / 滑关闭）
  // scale 一律读 scaleRef；手势确认后 armClickSuppress，合成 click 在捕获阶段吃掉
  useEffect(() => {
    if (typeof window === 'undefined') return;

    function distance(a: { x: number; y: number }, b: { x: number; y: number }): number {
      const dx = a.x - b.x;
      const dy = a.y - b.y;
      return Math.hypot(dx, dy);
    }

    function resetDragState(): void {
      pointersRef.current = new Map();
      startDistanceRef.current = 0;
      startScaleRef.current = MIN_SCALE;
      dragStartRef.current = null;
      draggingRef.current = false;
      pinchActiveRef.current = false;
      lastMoveRef.current = { x: 0, y: 0, t: 0, vx: 0, vy: 0, valid: false };
    }

    function onPointerDown(event: PointerEvent): void {
      // UX-APPLE-10d：桌面鼠标在已放大时允许拖动平移（1x 时保留单击关闭/双击放大，不进入拖动状态机）
      if (event.pointerType === 'mouse') {
        if (event.button !== 0 || scaleRef.current <= MIN_SCALE + 0.01) return;
        const stage = stageRef.current;
        if (!stage || !(event.target instanceof Node) || !stage.contains(event.target)) return;
      }
      lastMoveRef.current = { x: event.clientX, y: event.clientY, t: performance.now(), vx: 0, vy: 0, valid: false };
      setDragging(false);
      pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      const pointCount = pointersRef.current.size;
      if (pointCount === 1) {
        dragStartRef.current = { x: event.clientX, y: event.clientY, index: safeIndex };
        dragOriginRef.current = { tx: txRef.current, ty: tyRef.current };
        draggingRef.current = false;
        pinchActiveRef.current = false;
      } else if (pointCount === 2) {
        const points = Array.from(pointersRef.current.values());
        startDistanceRef.current = distance(points[0], points[1]);
        startScaleRef.current = scaleRef.current;
        dragStartRef.current = null;
        draggingRef.current = true;
        pinchActiveRef.current = false;
      }
    }

    function onPointerMove(event: PointerEvent): void {
      if (!pointersRef.current.has(event.pointerId)) return;
      const now = performance.now();
      const lastMove = lastMoveRef.current;
      if (lastMove.valid) {
        const dt = Math.max(now - lastMove.t, 8);
        lastMoveRef.current = {
          x: event.clientX,
          y: event.clientY,
          t: now,
          vx: (event.clientX - lastMove.x) / dt,
          vy: (event.clientY - lastMove.y) / dt,
          valid: true,
        };
      } else {
        lastMoveRef.current = { x: event.clientX, y: event.clientY, t: now, vx: 0, vy: 0, valid: true };
      }
      pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      const points = Array.from(pointersRef.current.values());

      if (points.length === 2) {
        const currentDistance = distance(points[0], points[1]);
        const distDelta = Math.abs(currentDistance - startDistanceRef.current);
        // UX-APPLE-10b：未超过 PINCH_MIN_DELTA 不算 pinch，避免双指轻触抖动改 scale
        if (!pinchActiveRef.current) {
          if (distDelta < PINCH_MIN_DELTA) return;
          pinchActiveRef.current = true;
          setDragging(true);
          armClickSuppress();
        }
        const base = startDistanceRef.current || 1;
        const ratio = currentDistance / base;
        const next = clamp(startScaleRef.current * ratio, MIN_SCALE, MAX_SCALE);
        commitScale(next);
        return;
      }

      if (points.length === 1 && dragStartRef.current) {
        const start = dragStartRef.current;
        const dx = event.clientX - start.x;
        const dy = event.clientY - start.y;
        if (!draggingRef.current) {
          if (Math.abs(dx) < DRAG_START_THRESHOLD && Math.abs(dy) < DRAG_START_THRESHOLD) {
            return;
          }
          draggingRef.current = true;
          armClickSuppress();
          setDragging(true);
        }

        if (scaleRef.current > MIN_SCALE + 0.01) {
          // 已缩放：在本次拖动起始位移上累加，并限制在图片边界内（上下左右都可平移）
          const origin = dragOriginRef.current;
          commitPan(origin.tx + dx, origin.ty + dy);
          return;
        }

        txRef.current = dx;
        tyRef.current = Math.max(0, dy);
        setTx(dx);
        setTy(Math.max(0, dy));
      }
    }

    function onPointerUp(event: PointerEvent): void {
      if (!pointersRef.current.has(event.pointerId)) return;
      const wasTwo = pointersRef.current.size === 2;
      pointersRef.current.delete(event.pointerId);
      if (wasTwo && pointersRef.current.size === 1) {
        const remaining = Array.from(pointersRef.current.values())[0];
        dragStartRef.current = { x: remaining.x, y: remaining.y, index: safeIndex };
        dragOriginRef.current = { tx: txRef.current, ty: tyRef.current };
        draggingRef.current = true;
        startDistanceRef.current = 0;
        pinchActiveRef.current = false;
        lastMoveRef.current = { x: remaining.x, y: remaining.y, t: performance.now(), vx: 0, vy: 0, valid: false };
        return;
      }
      if (pointersRef.current.size === 0) {
        const start = dragStartRef.current;
        const liveScale = scaleRef.current;
        if (start && draggingRef.current && liveScale <= MIN_SCALE + 0.01) {
          const dx = event.clientX - start.x;
          const dy = event.clientY - start.y;
          const screenW = window.innerWidth || 1;
          const screenH = window.innerHeight || 1;
          // UX-AUDIT-13c：距离阈值 + 速度甩动（抬手 50ms 内有效）；反向甩回优先取消
          const now = performance.now();
          const lastMove = lastMoveRef.current;
          const rested = !lastMove.valid || now - lastMove.t > VELOCITY_REST_MS;
          const vx = rested ? 0 : lastMove.vx;
          const vy = rested ? 0 : lastMove.vy;
          const movingHorizontally = Math.abs(dx) > Math.abs(dy);
          const movingVertically = Math.abs(dy) > Math.abs(dx);
          const flickedBackX = movingHorizontally && Math.abs(vx) >= SWIPE_VELOCITY_THRESHOLD && Math.sign(vx) !== Math.sign(dx || 1);
          const flickedBackY = movingVertically && dy > 0 && vy <= -SWIPE_VELOCITY_THRESHOLD;
          const flickNext = movingHorizontally && dx < 0 && vx <= -SWIPE_VELOCITY_THRESHOLD && !flickedBackX;
          const flickPrev = movingHorizontally && dx > 0 && vx >= SWIPE_VELOCITY_THRESHOLD && !flickedBackX;
          const horizontalOut = Math.abs(dx) > screenW * SWIPE_HORIZONTAL_RATIO && movingHorizontally && !flickedBackX;
          if (hasMultiple && dx !== 0 && (horizontalOut || flickNext || flickPrev)) {
            armClickSuppress();
            if (dx < 0) goNext();
            else goPrev();
            setDragging(false);
            resetPan();
            resetDragState();
            return;
          }
          const flickDown = movingVertically && dy > 0 && vy >= SWIPE_VELOCITY_THRESHOLD && !flickedBackY;
          const verticalOut = dy > 0 && dy > screenH * SWIPE_VERTICAL_RATIO && movingVertically && !flickedBackY;
          if (flickDown || verticalOut) {
            armClickSuppress();
            setDragging(false);
            onClose();
            resetDragState();
            return;
          }
          setDragging(false);
          resetPan();
        }
        // 双指缩放结束 / 已放大平移松手也要恢复过渡（否则 transform 会一直无过渡）
        setDragging(false);
        resetDragState();
      }
    }

    function onPointerCancel(): void {
      resetPan();
      setDragging(false);
      resetDragState();
    }

    // 手势结束后浏览器仍会派发 click：捕获阶段吃掉，避免滑切图后又关灯箱
    function onClickCapture(event: Event): void {
      if (!suppressClickRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      suppressClickRef.current = false;
    }

    window.addEventListener('pointerdown', onPointerDown, { passive: true });
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerup', onPointerUp, { passive: true });
    window.addEventListener('pointercancel', onPointerCancel, { passive: true });
    window.addEventListener('click', onClickCapture, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('click', onClickCapture, true);
      resetDragState();
    };
  }, [hasMultiple, safeIndex, total, onClose]);

  if (total === 0) return null;

  function goPrev(): void {
    const next = wrapIndex(safeIndex - 1, total);
    onIndexChange?.(next);
  }
  function goNext(): void {
    const next = wrapIndex(safeIndex + 1, total);
    onIndexChange?.(next);
  }
  function bumpScale(delta: number): void {
    commitScale(scaleRef.current + delta);
  }
  /** UX-APPLE-10d：把长截图/纵向图片一次放大到视口宽度（不超过 MAX_SCALE），并定位到顶部方便阅读 */
  function fitWidth(): void {
    const stage = stageRef.current;
    const img = stage ? (stage.querySelector('img') as HTMLImageElement | null) : null;
    if (!stage || !img || img.offsetWidth <= 0) return;
    const next = clamp(stage.clientWidth / img.offsetWidth, MIN_SCALE, MAX_SCALE);
    commitScale(next);
    const maxY = Math.max(0, (img.offsetHeight * next - stage.clientHeight) / 2);
    if (maxY > 0) commitPan(0, maxY, next);
    else resetPan();
  }
  function resetTransform(): void {
    commitScale(MIN_SCALE);
    resetPan();
  }
  function onWheel(event: WheelEvent): void {
    // UX-AUDIT-13c：灯箱是模态覆盖层，任何滚轮都不应把背后页面 roll 走（单图也一样）
    event.preventDefault();
    // 仅在用户主动表达「想缩放」时（ctrl/meta 按下）生效；普通滚轮在桌面也用于翻页
    if (event.ctrlKey || event.metaKey) {
      bumpScale(event.deltaY < 0 ? SCALE_STEP : -SCALE_STEP);
    } else if (hasMultiple) {
      // 无修饰键的滚轮 → 切图（更顺手）
      if (event.deltaY > 0) goNext();
      else if (event.deltaY < 0) goPrev();
    }
  }

  const transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
  const imageStyle: CSSProperties = {
    transform,
    transformOrigin: 'center center',
    // UX-AUDIT-13c：拖动/双指期间无过渡（1:1 跟手），松手/复位时才用强 ease-out 收束
    transition: dragging ? 'none' : 'transform 140ms cubic-bezier(0.23, 1, 0.32, 1)',
  };

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={alt || t('lightboxCloseAria')}
      data-hailuo-image-lightbox="true"
      style={{ touchAction: 'none' }}
      onWheel={onWheel}
      onClick={(e) => {
        if (consumeSuppressedClick()) return;
        if (e.target === e.currentTarget) onClose();
      }}
      class="hailuo-overlay-in fixed inset-0 z-50 flex flex-col items-center justify-center bg-black/85 backdrop-blur-sm"
    >
      {/* 顶部工具条：计数 + 缩放控件 + 关闭 */}
      <div class="absolute inset-x-0 top-0 flex items-center justify-between gap-2 px-4 py-3 text-sm text-white">
        <span aria-live="polite" class="tabular-nums">
          {hasMultiple ? `${safeIndex + 1} / ${total}` : ''}
        </span>
        <div class="flex items-center gap-1">
          <button
            type="button"
            onClick={() => bumpScale(-SCALE_STEP)}
            disabled={scale <= MIN_SCALE}
            aria-label={t('lightboxZoomOut')}
            title={t('lightboxZoomOut')}
            class="inline-flex h-11 w-11 items-center justify-center rounded-full bg-white/10 text-white transition hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <span aria-hidden="true" class="text-lg leading-none">−</span>
          </button>
          <button
            type="button"
            onClick={() => bumpScale(SCALE_STEP)}
            disabled={scale >= MAX_SCALE}
            aria-label={t('lightboxZoomIn')}
            title={t('lightboxZoomIn')}
            class="inline-flex h-11 w-11 items-center justify-center rounded-full bg-white/10 text-white transition hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <span aria-hidden="true" class="text-lg leading-none">+</span>
          </button>
          <button
            type="button"
            onClick={fitWidth}
            aria-label={t('lightboxFitWidth')}
            title={t('lightboxFitWidth')}
            class="inline-flex h-11 items-center justify-center rounded-full bg-white/10 px-3 text-xs text-white transition hover:bg-white/20"
          >
            {t('lightboxFitWidth')}
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('lightboxCloseAria')}
            title={t('lightboxClose')}
            data-dialog-autofocus
            class="ml-1 inline-flex h-11 w-11 items-center justify-center rounded-full bg-white/10 text-white transition hover:bg-white/20"
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.25"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <line x1="6" y1="6" x2="18" y2="18" />
              <line x1="6" y1="18" x2="18" y2="6" />
            </svg>
          </button>
        </div>
      </div>

      {/* 上一张 */}
      {hasMultiple && (
        <button
          type="button"
          onClick={goPrev}
          aria-label={t('lightboxPrevAria')}
          title={t('lightboxPrev')}
          class="absolute left-2 top-1/2 -translate-y-1/2 inline-flex h-11 w-11 items-center justify-center rounded-full bg-white/10 text-white transition hover:bg-white/20 sm:left-4"
        >
          <svg
            width="22"
            height="22"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.25"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <polyline points="15 18 9 12 15 6" />
          </svg>
        </button>
      )}

      {/* 当前图：固定视口裁剪（90vw×80vh），图片按 80vh/90vw 适配后在其内部缩放平移；
          点击图片 = 重置缩放或关闭；双击 = 缩放切换 */}
      <div
        ref={stageRef}
        class="relative flex h-[80vh] w-[90vw] items-center justify-center overflow-hidden"
      >
        <button
          type="button"
          onClick={() => {
            if (consumeSuppressedClick()) return;
            if (scaleRef.current > MIN_SCALE) resetTransform();
            else onClose();
          }}
          onDblClick={() => {
            bumpScale(scale >= MAX_SCALE ? -MAX_SCALE + MIN_SCALE : SCALE_STEP * 2);
          }}
          class={`block max-h-full max-w-full overflow-visible rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-white/60 ${
            scale > MIN_SCALE ? 'cursor-grab active:cursor-grabbing' : 'cursor-zoom-in'
          }`}
        >
          <MediaImage
            key={currentSrc}
            src={currentSrc}
            alt={alt || ''}
            decoding="async"
            style={imageStyle}
            class="max-h-[80vh] max-w-[90vw] select-none object-contain shadow-2xl"
            draggable={false}
          />
        </button>
      </div>

      {/* 下一张 */}
      {hasMultiple && (
        <button
          type="button"
          onClick={goNext}
          aria-label={t('lightboxNextAria')}
          title={t('lightboxNext')}
          class="absolute right-2 top-1/2 -translate-y-1/2 inline-flex h-11 w-11 items-center justify-center rounded-full bg-white/10 text-white transition hover:bg-white/20 sm:right-4"
        >
          <svg
            width="22"
            height="22"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.25"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <polyline points="9 18 15 12 9 6" />
          </svg>
        </button>
      )}

      {/* UX-APPLE-10：移动端触屏提示（< sm 显示）+ 全局 sr-only 描述（读屏用户） */}
      <p
        class="pointer-events-none absolute inset-x-0 bottom-4 px-4 text-center text-xs text-white/70 sm:hidden"
        aria-hidden="true"
      >
        {t('lightboxHintSwipe')}
      </p>
      <span class="sr-only">{t('lightboxHintSwipe')} · {t('lightboxHintPinch')}</span>
    </div>
  );
}
