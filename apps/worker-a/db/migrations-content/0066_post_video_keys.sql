-- VIDEO-1：帖子视频媒体 key 列表（JSON 数组；每帖最多 1 个视频，且与图片互斥）
ALTER TABLE posts ADD COLUMN video_keys TEXT NOT NULL DEFAULT '[]';
