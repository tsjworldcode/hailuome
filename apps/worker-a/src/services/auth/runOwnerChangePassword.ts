/**
 * NCF-2B-2：站主改密核心（窄 deps，无 Env / Hono）。
 * Worker 零 PBKDF2；日志禁止 dump 密码/hash。
 *
 * OWNER-SINGLE-CHANGE：正式路径支持两种单独操作：
 *   - 只改登录用户名：new_password_hash 留空，校验旧密码后仅重命名凭证（密码 verifier 原样保留）；
 *   - 只改密码：new_username 留空，仅更新 password verifier。
 * 首次强制设置 / 老 secret 迁移仍要求新用户名 + 新密码同时填写。
 */
import type {
  OwnerChangePasswordCommand,
  OwnerChangePasswordDeps,
  OwnerChangePasswordResult,
} from './types';

function resolveLoginUser(command: OwnerChangePasswordCommand): string {
  if (command.jwtOwnerUsername && command.jwtOwnerUsername.length > 0) {
    return command.jwtOwnerUsername;
  }
  return command.bootstrapHandle ?? command.jwtSub;
}

export async function runOwnerChangePassword(
  command: OwnerChangePasswordCommand,
  deps: OwnerChangePasswordDeps,
): Promise<OwnerChangePasswordResult> {
  const oldPassword = command.oldPassword ?? '';
  const newPassword = command.newPassword ?? '';
  const oldPasswordHash = command.oldPasswordHash ?? '';
  const newPasswordHash = command.newPasswordHash ?? '';
  const newUsernameRaw = command.newUsername ?? '';

  const credEmpty = await deps.credentialsRepo.isEmpty();

  if (credEmpty) {
    // 老 secret 迁移路径：必须先设新密码
    if (!oldPassword || !newPasswordHash) {
      return {
        status: 'invalid',
        httpStatus: 400,
        error_code: 'AUTH_INVALID',
        message: '迁移路径须 old_password 与 new_password_hash',
      };
    }
  } else if (!oldPasswordHash) {
    // 正式路径：无论只改用户名还是只改密码，都必须先用当前密码证明身份
    return {
      status: 'invalid',
      httpStatus: 400,
      error_code: 'AUTH_INVALID',
      message: '请填写当前登录密码',
    };
  }

  // 是否真的改密码：正式路径 new_password_hash 可留空（只改用户名）
  const passwordChanging = newPasswordHash.length > 0;

  // 正式路径至少改一样：只改用户名或只改密码均可，但不能两项都空（防无意义写库）
  if (!credEmpty && !newUsernameRaw && !passwordChanging) {
    return {
      status: 'invalid',
      httpStatus: 400,
      error_code: 'AUTH_INVALID',
      message: '请填写新用户名或新密码（至少一项）',
    };
  }

  if (!credEmpty && passwordChanging && deps.passwordProof.compare(oldPasswordHash, newPasswordHash)) {
    return {
      status: 'same_password',
      httpStatus: 400,
      error_code: 'SAME_PASSWORD',
      message: '新密码与旧密码相同',
    };
  }

  if (passwordChanging) {
    const newHashFormat = deps.passwordFormat.validateNewHash(newPasswordHash);
    if (!newHashFormat.ok) {
      return {
        status: 'weak_password',
        httpStatus: 400,
        error_code: 'WEAK_PASSWORD',
        message: newHashFormat.reason ?? 'new_password_hash 无效',
      };
    }
  }

  if (credEmpty && newPassword) {
    const strength = deps.passwordFormat.checkStrength(newPassword);
    if (!strength.ok) {
      return {
        status: 'weak_password',
        httpStatus: 400,
        error_code: 'WEAK_PASSWORD',
        message: strength.reason ?? '新密码强度不足',
      };
    }
    if (oldPassword === newPassword) {
      return {
        status: 'same_password',
        httpStatus: 400,
        error_code: 'SAME_PASSWORD',
        message: '新密码与旧密码相同',
      };
    }
  }

  const handle = deps.bootstrap.bootstrapHandle(command.jwtSub);
  const mustChange = await deps.mustChangeRepo.get();

  // OWNER-RENAME：首次强制设置必须给新用户名与新密码；普通场景允许分别单独修改
  if (mustChange && !newUsernameRaw) {
    return {
      status: 'invalid',
      httpStatus: 400,
      error_code: 'AUTH_INVALID',
      message: '首次设置须填写新用户名',
    };
  }
  if (mustChange && !passwordChanging) {
    return {
      status: 'invalid',
      httpStatus: 400,
      error_code: 'AUTH_INVALID',
      message: '首次设置须填写新密码',
    };
  }
  if (newUsernameRaw) {
    if (newUsernameRaw === 'admin') {
      return {
        status: 'invalid',
        httpStatus: 400,
        error_code: 'AUTH_INVALID',
        message: '不能使用默认用户名 admin，请另设用户名',
      };
    }
    const unameCheck = deps.usernameRules.validate(newUsernameRaw);
    if (!unameCheck.ok) {
      return {
        status: 'invalid',
        httpStatus: 400,
        error_code: 'AUTH_INVALID',
        message: unameCheck.reason,
      };
    }
  }

  if (credEmpty) {
    const expected = deps.bootstrap.legacySecretExpected();
    if (!expected || oldPassword !== expected) {
      return {
        status: 'invalid',
        httpStatus: 401,
        // OWNER-OLD-PWD：改密场景单独给码，避免前端笼统显示「账号或密码错误」
        error_code: 'OLD_PASSWORD_INCORRECT',
        message: '旧密码错误',
      };
    }
    const parsedNew = deps.passwordFormat.parseHash(newPasswordHash);
    if (!parsedNew) {
      return {
        status: 'weak_password',
        httpStatus: 400,
        error_code: 'WEAK_PASSWORD',
        message: 'new_password_hash 格式无效',
      };
    }
    try {
      await deps.credentialsRepo.insertCredential({
        username: handle,
        passwordHash: newPasswordHash,
        iterations: parsedNew.iterations,
        saltHex: parsedNew.saltHex,
      });
    } catch (err) {
      deps.logger.error('[auth] 迁移写入 owner_credentials 失败', err);
      return {
        status: 'internal_error',
        httpStatus: 500,
        error_code: 'INTERNAL_ERROR',
        message: '密码写入失败，请稍后重试',
      };
    }
    await deps.mustChangeRepo.clear();
    return {
      status: 'ok',
      httpStatus: 200,
      data: await deps.rewrapHints.buildSuccessData({ migrated_from_legacy: true }),
    };
  }

  const loginUser = resolveLoginUser(command);
  const cred = await deps.credentialsRepo.loadByUsername(loginUser);
  if (!cred) {
    return {
      status: 'invalid',
      httpStatus: 401,
      error_code: 'AUTH_INVALID',
      message: '当前登录态找不到对应凭证',
    };
  }
  if (!(await deps.passwordProof.verifyStored(oldPasswordHash, cred.password_hash))) {
    return {
      status: 'invalid',
      httpStatus: 401,
      error_code: 'OLD_PASSWORD_INCORRECT',
      message: '旧密码错误',
    };
  }

  // 只有确认改密码时才解析新 hash；只改用户名时沿用原 verifier
  let parsedNew: { iterations: number; saltHex: string } | null = null;
  if (passwordChanging) {
    parsedNew = deps.passwordFormat.parseHash(newPasswordHash);
    if (!parsedNew) {
      return {
        status: 'weak_password',
        httpStatus: 400,
        error_code: 'WEAK_PASSWORD',
        message: 'new_password_hash 格式无效',
      };
    }
  }

  const targetUsername = newUsernameRaw || cred.username;

  if (targetUsername !== cred.username) {
    const existing = await deps.credentialsRepo.usernameExists(targetUsername);
    if (existing) {
      return {
        status: 'invalid',
        httpStatus: 400,
        error_code: 'AUTH_INVALID',
        message: '新用户名已被占用',
      };
    }
  }

  const usernameChanging = targetUsername !== cred.username;
  try {
    if (usernameChanging) {
      if (passwordChanging && parsedNew) {
        // 同时改用户名与密码：以新 verifier 重建凭证行
        await deps.credentialsRepo.replaceUsername({
          fromUsername: cred.username,
          toUsername: targetUsername,
          passwordHash: newPasswordHash,
          iterations: parsedNew.iterations,
          saltHex: parsedNew.saltHex,
        });
      } else {
        // 只改登录名：保留原 password_hash / iterations / salt，不触碰密码
        await deps.credentialsRepo.renameUsername({
          fromUsername: cred.username,
          toUsername: targetUsername,
        });
      }
      await deps.totpMigration.migrateUsername(cred.username, targetUsername);
    } else if (passwordChanging && parsedNew) {
      // 只改密码（用户名不变）
      await deps.credentialsRepo.updatePassword({
        username: cred.username,
        passwordHash: newPasswordHash,
        iterations: parsedNew.iterations,
        saltHex: parsedNew.saltHex,
      });
    }
  } catch (err) {
    deps.logger.error('[auth] 更新 owner_credentials 失败', err);
    return {
      status: 'internal_error',
      httpStatus: 500,
      error_code: 'INTERNAL_ERROR',
      message: passwordChanging ? '密码更新失败，请稍后重试' : '用户名更新失败，请稍后重试',
    };
  }

  if (mustChange) {
    await deps.mustChangeRepo.clear();
  }

  return {
    status: 'ok',
    httpStatus: 200,
    data: await deps.rewrapHints.buildSuccessData({
      ...(usernameChanging ? { username_changed_to: targetUsername } : {}),
      // 只改用户名时密码未变，adapter 跳过 D1 计数并返回全部 requires_*=false
      passwordChanged: passwordChanging,
    }),
  };
}
