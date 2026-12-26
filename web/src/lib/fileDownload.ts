/**
 * W3：文件保存统一入口。
 *
 * - 普通浏览器：保持原有 Blob + <a download> 行为。
 * - 海螺安卓 App 内：WebView 不支持 Blob 的 a[download]，改走原生桥把字节保存到
 *   系统「下载/Hailuo」；失败时回退浏览器下载（浏览器环境仍可正常下载）。
 */
import { appBridge } from './appBridge';

function triggerBrowserDownload(fileName: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = fileName;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    // 留出浏览器调度下载的时间后再回收 ObjectURL
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

/** 保存导出的 JSON / 附件等 Blob 文件；不记录文件名与内容日志。 */
export async function saveBlobAsFile(
  fileName: string,
  blob: Blob,
  mime: string = blob.type || 'application/octet-stream',
): Promise<void> {
  if (appBridge.isAvailable()) {
    try {
      const saved = await appBridge.saveFile(fileName, mime, blob);
      if (saved) return;
    } catch {
      // 原生保存失败：回退到浏览器下载逻辑
    }
  }
  triggerBrowserDownload(fileName, blob);
}
