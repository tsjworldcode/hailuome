/**
 * 会话头像身份：handle → 稳定的「双字缩写 + 纯色主色 + 第二色细环」。
 *
 * 背景：旧实现用多项式 hash（h * 31 + code）取色，且默认取 handle 首字母。
 * 两个共享长前缀、首字母相同的 handle，hash 色相容易落在相邻区间（几乎同色），
 * 首字母又相同，导致群里两个头像看起来一样。
 *
 * 规则：
 * - FNV-1a 对完整小写 handle 哈希，公共前缀不再主导结果；
 * - 双字缩写：首字母 + `-` 后缀首字符（如 `node-7ax` → N7，`node-1c1` → N1）；
 * - 头像背景为纯色主色，外圈/内描边为第二色细环，同一 handle 永远一致，不同 handle 尽量远离；
 * - 颜色只做区分，不承载身份验证含义。
 */

function normalizeHandle(handle: string): string {
  return handle.trim().replace(/^@+/, '').toLowerCase();
}

function fnv1a(input: string): number {
  let hash = 2166136261 >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

/** FNV-1a 32-bit：主色相；相同 handle（忽略大小写与 @）结果稳定。 */
export function avatarHash(handle: string): number {
  return fnv1a(normalizeHandle(handle));
}

/** 第二色相用独立盐值，避免「主色相近 → 双色也一起相近」。 */
function avatarHash2(handle: string): number {
  return fnv1a(`${normalizeHandle(handle)}#2`);
}

/** 主色相（0–359）；相同 handle（忽略大小写与 @）结果稳定。 */
export function senderHue(handle: string): number {
  return avatarHash(handle) % 360;
}

/** 双字缩写：首字母 + 唯一后缀首字符，避免 hailuo-* 全员都是 H。 */
export function senderLetter(handle: string): string {
  const raw = handle.trim().replace(/^@+/, '');
  if (!raw) return '?';
  const chars = Array.from(raw);
  const first = chars[0].toUpperCase();
  const dash = raw.lastIndexOf('-');
  let second = '';
  if (dash >= 0 && dash < raw.length - 1) {
    const rest = Array.from(raw.slice(dash + 1));
    second = (rest[0] || '').toUpperCase();
  } else if (chars.length > 1) {
    second = chars[chars.length - 1].toUpperCase();
  }
  return second && second !== first ? `${first}${second}` : first;
}

export interface AvatarColors {
  readonly primary: string;
  readonly ring: string;
}

/**
 * 头像配色：纯色主背景 + 第二色柔环（不再使用左右双色渐变）。
 * 第二色相来自独立盐值 hash；若与主色太近（<60°）偏移 120°，保证环色看得出来。
 * 环色用较高亮度 + 低透明度叠在内圈，配合 4px 宽度，呈现「厚而柔和」的过渡，
 * 避免早期 2–3px 实色细边要么抢眼要么太细。白字对比度由主色 44% 亮度保证。
 */
export function senderAvatarColors(handle: string): AvatarColors {
  const a = senderHue(handle);
  let b = avatarHash2(handle) % 360;
  const cyclic = Math.min(Math.abs(a - b), 360 - Math.abs(a - b));
  if (cyclic < 60) b = (b + 120) % 360;
  return {
    primary: `hsl(${a}, 54%, 44%)`,
    ring: `hsla(${b}, 46%, 62%, 0.42)`,
  };
}
