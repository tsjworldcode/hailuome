/**
 * VIDEO-1：帖主发视频前端限制（与 Worker A POST /api/posts & /api/images 约束对齐）。
 * 视频仅允许 MP4 / WebM；单文件 ≤ 25 MB；单帖 1 个视频且与图片互斥；前端读取 metadata 校验 ≤ 60 秒。
 */
export const MAX_VIDEO_BYTES = 25 * 1024 * 1024;
export const MAX_VIDEO_DURATION_SEC = 60;
export const ACCEPTED_VIDEO_TYPES = ['video/mp4', 'video/webm'] as const;
export const ACCEPTED_VIDEO_ACCEPT_ATTR = 'video/mp4,video/webm';

export function isAcceptedVideoType(type: string): boolean {
  return (ACCEPTED_VIDEO_TYPES as readonly string[]).includes(type.split(';')[0].trim().toLowerCase());
}

/** 读取本地视频时长（秒）；失败抛错，调用方转成中文提示 */
export function probeVideoDuration(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    if (typeof document === 'undefined') {
      reject(new Error('no document'));
      return;
    }
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    const cleanup = (): void => {
      video.removeAttribute('src');
      video.load();
    };
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error('timeout'));
    }, 8000);
    video.onloadedmetadata = () => {
      window.clearTimeout(timer);
      const duration = video.duration;
      cleanup();
      if (!Number.isFinite(duration) || duration <= 0) {
        reject(new Error('invalid duration'));
        return;
      }
      resolve(duration);
    };
    video.onerror = () => {
      window.clearTimeout(timer);
      cleanup();
      reject(new Error('load failed'));
    };
    video.src = url;
  });
}
