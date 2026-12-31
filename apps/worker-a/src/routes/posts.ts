/**
 * 帖子接口（M2-2 / M2-3）。
 *
 * postsApp 挂在 /api/posts/* ，JWT 鉴权由 index.ts 的 app.use('/api/posts/*') 保障。
 *
 * POST /api/posts   — 发帖（D1 写 posts + dirty 置 true）
 * PATCH /api/posts/:id — 修改本人原帖正文（重新签名 + 刷新公开缓存；转发不可改）
 * DELETE /api/posts/:id — 删帖（D1 软删除 + dirty 置 true）（M2-3）
 *
 * ⚠️ M2 红线：HTTP 同步路径禁止 KV.put。
 *   - posts 写入 D1 `posts` 表（CONTENT_DB）
 *   - dirty 标记写入 D1 `system_config`（IDENTITY_DB）
 *   - M-OPT-SPLIT-A6-6 方案 C：先 CONTENT 写帖 → 后 IDENTITY 置 dirty；
 *     dirty 失败则 waitUntil(refreshPostsCacheIfDirty({ force:true })) 兜底，
 *     cron 仍每分钟兜底（eventual stale KV 窗口 ≤ 节流/cron）
 *
 * M2-4 已完成：signPost（Ed25519 签名）入库 sig 字段；私钥无效时返回 POST_SIGN_FAILED(500)。
 * M2-5 已完成：POST /api/images 单独接口写 IMAGE_KV；POST /api/posts 接收 images[]。
 */

import { Hono } from 'hono';
import { withSpan, SpanName, writeCounter } from '@hailuo/otel';
import { resolveContentDb, resolveIdentityDb } from '../db/bindings';
import type { Env, AppVariables } from '../env';
import { generateId, nowISO } from '@hailuo/shared-utils';
import { signPost, signRepost } from '@hailuo/shared-crypto';
import { refreshPostsCacheIfDirty } from '../handlers/cron';
import { putPostIndividual, deletePostIndividual } from '../lib/publicCacheMeta';
import { parsePostImageKeys, releasePostImageKeys } from '../lib/mediaObjectRegistry';
import {
  findActiveRepostId,
  precheckRepostOrigin,
  RepostPrecheckError,
  resolveRepostAuthorHandle,
  validateRepostOriginNodeUrl,
  validateRepostOriginPostId,
} from '../lib/repostOrigin';
import { resolveLocalPublicBaseUrl } from '../lib/localPublicBaseUrl';
import { deletePostLinkPreview, resolveLinkPreviewForPost } from '../lib/linkPreview';
import { expandLinkOnlyPost } from '../lib/linkAiSummary';

type AppEnv = { Bindings: Env; Variables: AppVariables };

export const postsApp = new Hono<AppEnv>();

/** 帖子内容最大字符数（Unicode 码点数，与 docs/worker-a-api.md 对齐） */
const MAX_CONTENT_LENGTH = 1200;

// ---------------------------------------------------------------------------
// POST /api/posts — 发帖
// ---------------------------------------------------------------------------

// ALL-AUDIT-Y-16-3：发帖路径挂 withSpan（OTEL_ENABLED 默认关 → 旁路）
postsApp.post('/', (c) =>
  withSpan(c, SpanName.PostCreate, async (span) => {
  span.setAttribute('http.method', 'POST');
  span.setAttribute('http.route', '/api/posts');
  // 解析请求体（JSON）
  let body: { content?: unknown; images?: unknown; videos?: unknown };
  try {
    body = await c.req.json() as { content?: unknown; images?: unknown; videos?: unknown };
  } catch {
    return c.json(
      { ok: false, error_code: 'INVALID_BODY', message: '请求体必须为 JSON' },
      400,
    );
  }

  // 内容校验：非空 + 不超过 1200 字符；保留行首缩进（如首行 6 个空格），只去末尾空白
  const rawContent = typeof body.content === 'string' ? body.content : '';
  let content = rawContent.replace(/\r\n?/g, '\n').trimEnd();
  if (!content.trim()) {
    return c.json(
      { ok: false, error_code: 'CONTENT_REQUIRED', message: '内容不能为空' },
      400,
    );
  }
  if ([...content].length > MAX_CONTENT_LENGTH) {
    // 用 [...str].length 统计 Unicode 码点数，正确处理 emoji / CJK 全角字符
    return c.json(
      { ok: false, error_code: 'CONTENT_TOO_LONG', message: `内容不能超过 ${MAX_CONTENT_LENGTH} 字符` },
      400,
    );
  }

  // 图片 key 校验：必须是 kv:img_ / r2:img_ / b2:img_ 开头（防止客户端传入任意 key）
  // M5-C9：M5-B2 引入 b2: 前缀后，posts.ts 必须同步接受，否则 B2 上传的图片无法发帖
  const ALLOWED_IMAGE_PREFIXES = ['kv:img_', 'r2:img_', 'b2:img_', 'filebase:img_'] as const;
  const rawImages = Array.isArray(body.images) ? body.images : [];
  const imageKeys: string[] = [];
  for (const k of rawImages) {
    if (typeof k !== 'string' || !ALLOWED_IMAGE_PREFIXES.some((p) => k.startsWith(p))) {
      return c.json(
        { ok: false, error_code: 'IMAGE_KEY_INVALID', message: `无效的图片 key：${String(k)}` },
        400,
      );
    }
    imageKeys.push(k);
  }

  // VIDEO-1：每帖最多 1 个视频、与图片互斥；视频只允许 R2/B2/Filebase，禁止 KV
  const ALLOWED_VIDEO_PREFIXES = ['r2:img_', 'b2:img_', 'filebase:img_'] as const;
  const rawVideos = Array.isArray(body.videos) ? body.videos : [];
  if (rawVideos.length > 1) {
    return c.json(
      { ok: false, error_code: 'VIDEO_LIMIT_EXCEEDED', message: '每条帖子最多只能包含 1 个视频' },
      400,
    );
  }
  const videoKeys: string[] = [];
  for (const k of rawVideos) {
    if (typeof k !== 'string' || !ALLOWED_VIDEO_PREFIXES.some((p) => k.startsWith(p))) {
      return c.json(
        { ok: false, error_code: 'VIDEO_KEY_INVALID', message: `无效的视频 key：${String(k)}` },
        400,
      );
    }
    videoKeys.push(k);
  }
  if (imageKeys.length > 0 && videoKeys.length > 0) {
    return c.json(
      { ok: false, error_code: 'MEDIA_CONFLICT', message: '图片与视频不能混发，请二选一' },
      400,
    );
  }

  // LINK-AI-SUMMARY-1：正文只有一个链接时，自动抓取页面并生成「概述 + 评论」；
  // 任何失败静默保留原链接帖，不阻断发帖。页面抓取结果供后续链接预览复用。
  const linkExpansion = await expandLinkOnlyPost(c.env, content);
  content = linkExpansion.content;

  // 生成帖子 ID 和时间戳
  const id = generateId('post');
  const createdAt = nowISO();

  // ------------------------------------------------------------------
  // Ed25519 签名（M2-4）：signPost(id, content, createdAt, privateKeyHex)
  // 签名内容：`${id}:${content}:${createdAt}`
  // 若私钥未设置/无效（PLACEHOLDER）则返回 500，不存未签名帖
  // ------------------------------------------------------------------
  let sig: string;
  try {
    sig = await signPost(id, content, createdAt, c.env.ED25519_PRIVATE_KEY);
  } catch (err) {
    console.error('[posts] Ed25519 签名失败（私钥未配置或格式错误）', err);
    return c.json(
      { ok: false, error_code: 'POST_SIGN_FAILED', message: '帖子签名失败，请检查节点私钥配置' },
      500,
    );
  }

  // ------------------------------------------------------------------
  // M-OPT-SPLIT-A6-6 方案 C：先 CONTENT INSERT posts → 后 IDENTITY 置 dirty。
  // dirty 失败不回滚帖；waitUntil force 刷新 + cron 兜底。
  // ------------------------------------------------------------------
  const contentDb = resolveContentDb(c.env);
  const identityDb = resolveIdentityDb(c.env);
  const dirtyAt = nowISO();
  let dirtyOk = false;
  try {
    await contentDb
      .prepare(
        `INSERT INTO posts (id, content, sig, image_keys, video_keys, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(id, content, sig, JSON.stringify(imageKeys), JSON.stringify(videoKeys), createdAt)
      .run();
  } catch (err) {
    console.error('[posts] D1 INSERT posts 失败', err);
    return c.json(
      { ok: false, error_code: 'POST_INTERNAL', message: '发帖写入失败，请重试' },
      500,
    );
  }
  // LINK-PREVIEW-1：发帖时服务端抓一次首个外链的预览元数据；失败静默降级，不阻断发帖
  const linkPreview = await resolveLinkPreviewForPost(c.env, id, content, linkExpansion.prefetched);

  try {
    await identityDb
      .prepare(
        `UPDATE system_config SET value = 'true', updated_at = ?
           WHERE key = 'posts_latest_dirty'`,
      )
      .bind(dirtyAt)
      .run();
    dirtyOk = true;
  } catch (err) {
    console.error('[posts] dirty 置位失败（帖已写入；waitUntil force 兜底）', err);
  }

  // 发帖成功后立即异步刷 KV，首页 Timeline 读 Worker B /posts 可立刻看到新帖。
  // M34-OPT-1：同步写单帖独立 key post:{id}，Worker B GET /posts/:id 可 O(1) 直接读取。
  const newPost = {
    id,
    content,
    sig,
    image_keys: JSON.stringify(imageKeys),
    video_keys: JSON.stringify(videoKeys),
    created_at: createdAt,
    link_preview: linkPreview,
  };
  c.executionCtx.waitUntil(
    Promise.all([
      refreshPostsCacheIfDirty(c.env, { bypassThrottle: true, force: !dirtyOk }).catch((err) => {
        console.error('[posts] waitUntil 刷新 posts:latest KV 失败', err);
      }),
      putPostIndividual(c.env, newPost).catch((err) => {
        console.error('[posts] waitUntil 写入 post:{} KV 失败', err);
      }),
    ]),
  );

  // image_urls / video_urls：将 key 转换为 Worker B 访问 URL（/img/:key）；基址读 D1 SSOT
  const publicBase = await resolveLocalPublicBaseUrl(c.env);
  const imageUrls = imageKeys.map((k) => `${publicBase}/img/${k}`);
  const videoUrls = videoKeys.map((k) => `${publicBase}/img/${k}`);

  writeCounter(c.env, 'post.create.success');
  return c.json({
    ok: true,
    data: {
      id,
      content,
      sig,
      created_at: createdAt,
      image_urls: imageUrls,
      video_urls: videoUrls,
      link_preview: linkPreview,
    },
  });
  }),
);

// ---------------------------------------------------------------------------
// POST /api/posts/repost — 纯转发（M9-1-2）
// ---------------------------------------------------------------------------

postsApp.post('/repost', async (c) => {
  let body: {
    origin_node_url?: unknown;
    origin_post_id?: unknown;
    origin_author_handle?: unknown;
  };
  try {
    body = await c.req.json() as typeof body;
  } catch {
    return c.json(
      { ok: false, error_code: 'INVALID_BODY', message: '请求体必须为 JSON' },
      400,
    );
  }

  const urlCheck = validateRepostOriginNodeUrl(body.origin_node_url, c.env);
  if (!urlCheck.ok) {
    return c.json(
      { ok: false, error_code: urlCheck.error_code, message: urlCheck.message },
      400,
    );
  }

  const idCheck = validateRepostOriginPostId(body.origin_post_id);
  if (!idCheck.ok) {
    return c.json(
      { ok: false, error_code: idCheck.error_code, message: idCheck.message },
      400,
    );
  }

  const normalizedOrigin = urlCheck.normalized;
  const originPostId = idCheck.postId;

  const existingRepost = await findActiveRepostId(c.env, normalizedOrigin, originPostId);
  if (existingRepost) {
    return c.json(
      { ok: false, error_code: 'REPOST_ALREADY_EXISTS', message: '已转发过该帖，请先删除原转发帖' },
      409,
    );
  }

  try {
    await precheckRepostOrigin(c.env, normalizedOrigin, originPostId);
  } catch (err) {
    if (err instanceof RepostPrecheckError) {
      return c.json(
        { ok: false, error_code: err.errorCode, message: err.message },
        err.httpStatus as 400 | 403 | 404 | 502,
      );
    }
    console.error('[posts/repost] 原帖预检异常', err);
    return c.json(
      { ok: false, error_code: 'REPOST_ORIGIN_UNREACHABLE', message: '原帖节点不可达' },
      502,
    );
  }

  const authorHandle = await resolveRepostAuthorHandle(
    c.env,
    normalizedOrigin,
    body.origin_author_handle,
  );

  const id = generateId('post');
  const createdAt = nowISO();

  let sig: string;
  try {
    sig = await signRepost(id, normalizedOrigin, originPostId, createdAt, c.env.ED25519_PRIVATE_KEY);
  } catch (err) {
    console.error('[posts/repost] Ed25519 签名失败', err);
    return c.json(
      { ok: false, error_code: 'POST_SIGN_FAILED', message: '转发帖签名失败，请检查节点私钥配置' },
      500,
    );
  }

  const contentDb = resolveContentDb(c.env);
  const identityDb = resolveIdentityDb(c.env);
  const dirtyAt = nowISO();
  let dirtyOk = false;
  try {
    await contentDb
      .prepare(
        `INSERT INTO posts (
             id, content, sig, image_keys, created_at,
             post_kind, repost_of_node_url, repost_of_post_id, repost_of_author_handle
           ) VALUES (?, '', ?, '[]', ?, 'repost', ?, ?, ?)`,
      )
      .bind(id, sig, createdAt, normalizedOrigin, originPostId, authorHandle)
      .run();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('UNIQUE') || message.includes('unique')) {
      return c.json(
        { ok: false, error_code: 'REPOST_ALREADY_EXISTS', message: '已转发过该帖，请先删除原转发帖' },
        409,
      );
    }
    console.error('[posts/repost] D1 INSERT posts 失败', err);
    return c.json(
      { ok: false, error_code: 'POST_INTERNAL', message: '转发写入失败，请重试' },
      500,
    );
  }
  try {
    await identityDb
      .prepare(
        `UPDATE system_config SET value = 'true', updated_at = ?
           WHERE key = 'posts_latest_dirty'`,
      )
      .bind(dirtyAt)
      .run();
    dirtyOk = true;
  } catch (err) {
    console.error('[posts/repost] dirty 置位失败（帖已写入；waitUntil force 兜底）', err);
  }

  // M34-OPT-1：同步写单帖独立 key post:{id}，Worker B GET /posts/:id 可 O(1) 直接读取。
  const repostPost = {
    id,
    sig,
    created_at: createdAt,
    content: '',
    image_keys: '[]',
    video_keys: '[]',
    post_kind: 'repost' as const,
    repost_of_node_url: normalizedOrigin,
    repost_of_post_id: originPostId,
    repost_of_author_handle: authorHandle,
  };
  c.executionCtx.waitUntil(
    Promise.all([
      refreshPostsCacheIfDirty(c.env, { bypassThrottle: true, force: !dirtyOk }).catch((err) => {
        console.error('[posts/repost] waitUntil 刷新 posts:latest KV 失败', err);
      }),
      putPostIndividual(c.env, repostPost).catch((err) => {
        console.error('[posts/repost] waitUntil 写入 post:{} KV 失败', err);
      }),
    ]),
  );

  return c.json({
    ok: true,
    data: {
      id,
      post_kind: 'repost' as const,
      repost_of: {
        node_url: normalizedOrigin,
        post_id: originPostId,
        author_handle: authorHandle,
      },
      sig,
      created_at: createdAt,
    },
  });
});

// ---------------------------------------------------------------------------
// PATCH /api/posts/:id — 修改本人原帖（仅文本内容；转发不可修改）
// ---------------------------------------------------------------------------

postsApp.patch('/:id', (c) =>
  withSpan(c, SpanName.PostUpdate, async (span) => {
    span.setAttribute('http.method', 'PATCH');
    span.setAttribute('http.route', '/api/posts/:id');
    const postId = c.req.param('id');

    let body: { content?: unknown };
    try {
      body = (await c.req.json()) as { content?: unknown };
    } catch {
      return c.json(
        { ok: false, error_code: 'INVALID_BODY', message: '请求体必须为 JSON' },
        400,
      );
    }

    // 保留行首缩进（如首行 6 个空格），只去末尾空白；换行统一为 LF
    const rawContent = typeof body.content === 'string' ? body.content : '';
    const content = rawContent.replace(/\r\n?/g, '\n').trimEnd();
    if (!content.trim()) {
      return c.json(
        { ok: false, error_code: 'CONTENT_REQUIRED', message: '内容不能为空' },
        400,
      );
    }
    if ([...content].length > MAX_CONTENT_LENGTH) {
      return c.json(
        { ok: false, error_code: 'CONTENT_TOO_LONG', message: `内容不能超过 ${MAX_CONTENT_LENGTH} 字符` },
        400,
      );
    }

    const contentDb = resolveContentDb(c.env);
    const identityDb = resolveIdentityDb(c.env);
    const row = await contentDb
      .prepare(
        `SELECT id, content, sig, image_keys, video_keys, created_at, post_kind
           FROM posts WHERE id = ? AND deleted_at IS NULL LIMIT 1`,
      )
      .bind(postId)
      .first<{
        id: string;
        content: string;
        sig: string;
        image_keys: string;
        video_keys: string;
        created_at: string;
        post_kind: string | null;
      }>()
      .catch(() => null);

    if (!row) {
      return c.json(
        { ok: false, error_code: 'POST_NOT_FOUND', message: '帖子不存在或已删除' },
        404,
      );
    }
    if (row.post_kind && row.post_kind !== 'original') {
      return c.json(
        {
          ok: false,
          error_code: 'POST_NOT_EDITABLE',
          message: '转发内容不可修改，可删除后重新转发',
        },
        400,
      );
    }

    // 修改正文后必须用同一 id + created_at 重新签名，远端 verifyPost 才能继续通过
    let sig: string;
    try {
      sig = await signPost(postId, content, row.created_at, c.env.ED25519_PRIVATE_KEY);
    } catch (err) {
      console.error('[posts] 编辑帖子签名失败', err);
      return c.json(
        { ok: false, error_code: 'POST_SIGN_FAILED', message: '帖子签名失败，请检查节点私钥配置' },
        500,
      );
    }

    const editedAt = nowISO();
    try {
      await contentDb
        .prepare(`UPDATE posts SET content = ?, sig = ? WHERE id = ? AND deleted_at IS NULL`)
        .bind(content, sig, postId)
        .run();
    } catch (err) {
      console.error('[posts] D1 更新 posts 失败', err);
      return c.json(
        { ok: false, error_code: 'POST_INTERNAL', message: '修改失败，请重试' },
        500,
      );
    }

    // LINK-PREVIEW-1：正文改了链接就重新解析预览（同 URL 直接复用已有记录，无链接清掉旧预览）
    const linkPreview = await resolveLinkPreviewForPost(c.env, postId, content);

    let dirtyOk = false;
    try {
      await identityDb
        .prepare(
          `UPDATE system_config SET value = 'true', updated_at = ?
             WHERE key = 'posts_latest_dirty'`,
        )
        .bind(editedAt)
        .run();
      dirtyOk = true;
    } catch (err) {
      console.error('[posts] 编辑后 dirty 置位失败（waitUntil force 兜底）', err);
    }

    const imageKeys = parsePostImageKeys(row.image_keys);
    const videoKeys = parsePostImageKeys(row.video_keys ?? '[]');
    const updatedPost = {
      id: postId,
      content,
      sig,
      image_keys: JSON.stringify(imageKeys),
      video_keys: JSON.stringify(videoKeys),
      created_at: row.created_at,
      link_preview: linkPreview,
    };
    c.executionCtx.waitUntil(
      Promise.all([
        refreshPostsCacheIfDirty(c.env, { bypassThrottle: true, force: !dirtyOk }).catch((err) => {
          console.error('[posts] 编辑后刷新 posts:latest KV 失败', err);
        }),
        putPostIndividual(c.env, updatedPost).catch((err) => {
          console.error('[posts] 编辑后写入 post:{} KV 失败', err);
        }),
      ]),
    );

    const publicBase = await resolveLocalPublicBaseUrl(c.env);
    const imageUrls = imageKeys.map((k) => `${publicBase}/img/${k}`);
    const videoUrls = videoKeys.map((k) => `${publicBase}/img/${k}`);
    writeCounter(c.env, 'post.update.success');
    return c.json({
      ok: true,
      data: {
        id: postId,
        content,
        sig,
        created_at: row.created_at,
        image_urls: imageUrls,
        video_urls: videoUrls,
        link_preview: linkPreview,
      },
    });
  }),
);

// ---------------------------------------------------------------------------
// DELETE /api/posts/:id — 删帖（软删除）  ← M2-3 占位，路由结构在此预留
// ---------------------------------------------------------------------------

/**
 * POST /api/posts/batch-delete — 批量软删除本人帖子（Profile 批量管理）。
 * 单次最多 50 个 id，避免 D1 绑定参数超过 100；前端按 50 分批。
 * 只软删除未删除行，保留与单帖删除一致的缓存/媒体/预览清理收尾。
 */
postsApp.post('/batch-delete', (c) =>
  withSpan(c, SpanName.PostDelete, async (span) => {
    span.setAttribute('http.method', 'POST');
    span.setAttribute('http.route', '/api/posts/batch-delete');

    let body: { ids?: unknown };
    try {
      body = (await c.req.json()) as { ids?: unknown };
    } catch {
      return c.json(
        { ok: false, error_code: 'INVALID_BODY', message: '请求体必须为 JSON' },
        400,
      );
    }
    const rawIds = Array.isArray(body.ids) ? body.ids : [];
    const ids = [
      ...new Set(
        rawIds
          .filter((v): v is string => typeof v === 'string')
          .map((v) => v.trim())
          .filter(Boolean),
      ),
    ];
    if (ids.length === 0) {
      return c.json(
        { ok: false, error_code: 'POST_IDS_REQUIRED', message: '请选择要删除的帖子' },
        400,
      );
    }
    if (ids.length > 50) {
      return c.json(
        { ok: false, error_code: 'POST_IDS_TOO_MANY', message: '单次最多删除 50 条帖子' },
        400,
      );
    }

    const contentDb = resolveContentDb(c.env);
    const identityDb = resolveIdentityDb(c.env);
    const placeholders = ids.map(() => '?').join(', ');
    let rows: { id: string; image_keys: string | null; video_keys: string | null }[];
    try {
      const result = await contentDb
        .prepare(
          `SELECT id, image_keys, video_keys
             FROM posts
            WHERE deleted_at IS NULL AND id IN (${placeholders})`,
        )
        .bind(...ids)
        .all<{ id: string; image_keys: string | null; video_keys: string | null }>();
      rows = result.results ?? [];
    } catch (err) {
      console.error('[posts] 批量删帖查询失败', err);
      return c.json(
        { ok: false, error_code: 'POST_INTERNAL', message: '批量删帖失败，请重试' },
        500,
      );
    }

    if (rows.length === 0) {
      return c.json({ ok: true, data: { deleted_ids: [], deleted_count: 0 } });
    }

    const foundIds = rows.map((r) => r.id);
    const foundPlaceholders = foundIds.map(() => '?').join(', ');
    const deletedAt = nowISO();
    let dirtyOk = false;
    try {
      await contentDb
        .prepare(
          `UPDATE posts SET deleted_at = ?
            WHERE deleted_at IS NULL AND id IN (${foundPlaceholders})`,
        )
        .bind(deletedAt, ...foundIds)
        .run();
    } catch (err) {
      console.error('[posts] 批量删帖 D1 软删失败', err);
      return c.json(
        { ok: false, error_code: 'POST_INTERNAL', message: '批量删帖失败，请重试' },
        500,
      );
    }
    try {
      await identityDb
        .prepare(
          `UPDATE system_config SET value = 'true', updated_at = ?
             WHERE key = 'posts_latest_dirty'`,
        )
        .bind(deletedAt)
        .run();
      dirtyOk = true;
    } catch (err) {
      console.error('[posts] 批量删帖 dirty 置位失败（软删已生效；waitUntil force 兜底）', err);
    }

    const mediaKeys = [
      ...new Set(
        rows.flatMap((r) => [
          ...parsePostImageKeys(r.image_keys ?? '[]'),
          ...parsePostImageKeys(r.video_keys ?? '[]'),
        ]),
      ),
    ];

    c.executionCtx.waitUntil(
      Promise.all([
        refreshPostsCacheIfDirty(c.env, {
          bypassThrottle: true,
          force: !dirtyOk,
          priority: 'security',
        }),
        mediaKeys.length > 0 ? releasePostImageKeys(c.env, mediaKeys) : Promise.resolve(),
        ...foundIds.map((id) =>
          deletePostIndividual(c.env, id).catch((err) => {
            console.error('[posts] 批量删帖 waitUntil 删除 post:{} KV 失败', id, err);
          }),
        ),
        ...foundIds.map((id) => deletePostLinkPreview(c.env, id)),
      ]).catch((err) => {
        console.error('[posts] 批量删帖 waitUntil 收尾失败', err);
      }),
    );

    writeCounter(c.env, 'post.delete.success', undefined, foundIds.length);
    return c.json({
      ok: true,
      data: { deleted_ids: foundIds, deleted_count: foundIds.length },
    });
  }),
);

// ALL-AUDIT-Y-16-3：删帖路径挂 span
postsApp.delete('/:id', (c) =>
  withSpan(c, SpanName.PostDelete, async (span) => {
  span.setAttribute('http.method', 'DELETE');
  span.setAttribute('http.route', '/api/posts/:id');
  const postId = c.req.param('id');

  // 查帖子是否存在（未软删除）— A-6-1 CONTENT；写路径 A-6-6 方案 C。
  const contentDb = resolveContentDb(c.env);
  const identityDb = resolveIdentityDb(c.env);
  const row = await contentDb
    .prepare(
      `SELECT id, image_keys, video_keys FROM posts WHERE id = ? AND deleted_at IS NULL LIMIT 1`,
    )
    .bind(postId)
    .first<{ id: string; image_keys: string; video_keys: string }>()
    .catch(() => null);

  if (!row) {
    return c.json(
      { ok: false, error_code: 'POST_NOT_FOUND', message: '帖子不存在或已删除' },
      404,
    );
  }

  // M-OPT-SPLIT-A6-6 方案 C：先 CONTENT 软删 → 后 IDENTITY 置 dirty
  const deletedAt = nowISO();
  let dirtyOk = false;
  try {
    await contentDb
      .prepare(`UPDATE posts SET deleted_at = ? WHERE id = ?`)
      .bind(deletedAt, postId)
      .run();
  } catch (err) {
    console.error('[posts] D1 软删 posts 失败', err);
    return c.json(
      { ok: false, error_code: 'POST_INTERNAL', message: '删帖失败，请重试' },
      500,
    );
  }
  try {
    await identityDb
      .prepare(
        `UPDATE system_config SET value = 'true', updated_at = ?
           WHERE key = 'posts_latest_dirty'`,
      )
      .bind(deletedAt)
      .run();
    dirtyOk = true;
  } catch (err) {
    console.error('[posts] dirty 置位失败（软删已生效；waitUntil force 兜底）', err);
  }

  const imageKeys = parsePostImageKeys(row.image_keys);
  const videoKeys = parsePostImageKeys(row.video_keys ?? '[]');
  const mediaKeys = [...imageKeys, ...videoKeys];

  c.executionCtx.waitUntil(
    Promise.all([
      // M13-16：删帖属安全路径，不消耗非安全 put 日预算
      refreshPostsCacheIfDirty(c.env, {
        bypassThrottle: true,
        force: !dirtyOk,
        priority: 'security',
      }),
      mediaKeys.length > 0 ? releasePostImageKeys(c.env, mediaKeys) : Promise.resolve(),
      // M34-OPT-1：删单帖独立 key post:{id}，Worker B O(1) 读取时返回 404
      deletePostIndividual(c.env, postId).catch((err) => {
        console.error('[posts] waitUntil 删除 post:{} KV 失败', err);
      }),
      // LINK-PREVIEW-1：删帖同步清理派生预览记录
      deletePostLinkPreview(c.env, postId),
    ]).catch((err) => {
      console.error('[posts] waitUntil 删帖后收尾失败', err);
    }),
  );

  writeCounter(c.env, 'post.delete.success');
  return c.json({ ok: true });
  }),
);
