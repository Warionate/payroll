/**
 * パスワードでのログインと二段階目
 */
import crypto from 'node:crypto';
import logger from '../../utils/logger.js';
import { userRepository, hasPassword, type UserRow } from '../../repositories/userRepository.js';
import { hashPassword, verifyPassword, needsRehash } from '../../utils/password.js';
import { sessionRepository } from '../../repositories/sessionRepository.js';
import { recordSecurityEvent, type RequestContext } from '../../utils/securityLog.js';
import { AuthorizationError, ErrorCodes } from '../../utils/errors.js';
import { mfaService } from '../mfaService.js';
import { mfaRepository } from '../../repositories/mfaRepository.js';
import type { AuthUser } from '../../types/auth.js';
import { deviceHash, authSessions } from './sessions.js';
import { authTokens } from './tokens.js';
import { authRoles } from './roles.js';

/**
 * 管理者はパスワードだけではログインさせない（パスキーか Authentik を使う）。
 * 締め出されたときの非常口として ADMIN_PASSWORD_LOGIN=allow で外せる。
 * テスト（NODE_ENV=test）では E2E が管理者をパスワードで作って入るので外す。
 */
function adminPasswordLoginAllowed(): boolean {
  return process.env.ADMIN_PASSWORD_LOGIN === 'allow' || process.env.NODE_ENV === 'test';
}

// Precomputed Argon2id hash of a random string. When a login targets a
// non-existent username we still run one comparison against this hash
// so the response time does not reveal whether the username exists
// (timing-based user enumeration mitigation).
const DUMMY_PASSWORD_HASH = await hashPassword(crypto.randomBytes(32).toString('hex'));

export const loginFlow = {
  /**
   * Authenticate user with username and password
   */
  async login(
    username: string,
    password: string,
    ctx: RequestContext = {},
  ): Promise<
    | { user: AuthUser; token: string; refreshToken: string }
    | { mfaPending: string; methods: { totp: boolean; passkey: boolean; oidc: boolean } }
    | null
  > {
    // ログイン欄はユーザー名とメールアドレスの両方を受ける。ユーザー名を先に探し、
    // 見つからず @ を含むときだけ確認済みのメールアドレスとして探す
    // ユーザー ID は小文字で持つ。大文字で打たれても通す（ルール導入前の ID は打たれたとおりで探す）
    const user =
      userRepository.findByUsername(username) ??
      userRepository.findByUsername(username.trim().toLowerCase()) ??
      (username.includes('@') ? userRepository.findByEmail(username) : undefined);
    if (!user) {
      // Equalize timing with the valid-username path to avoid leaking which
      // usernames exist. The result is intentionally ignored.
      await verifyPassword(password, DUMMY_PASSWORD_HASH);
      logger.warn(`Failed login attempt for username: ${username}`);
      return null;
    }

    // パスワード無しのアカウントは、パスワードでは入れない（間違いと同じ応答にする）。
    // 照合にかかる時間も揃え、パスワード無しのアカウントだと見分けられないようにする
    const validPassword = hasPassword(user)
      ? await verifyPassword(password, user.password_hash)
      : (await verifyPassword(password, DUMMY_PASSWORD_HASH)) && false;
    if (!validPassword) {
      logger.warn(`Failed login attempt for username: ${username}`);
      recordSecurityEvent(user.id, 'login_failed', ctx, 'password');
      return null;
    }

    // bcrypt 時代のハッシュ（や古いパラメータ）は、平文が手元にあるこの時点で作り直す
    if (needsRehash(user.password_hash)) {
      userRepository.updatePassword(user.id, await hashPassword(password));
      logger.info(`Password hash upgraded to Argon2id: user #${user.id}`);
    }

    // Authentik と連携済みなら、role の正は Authentik。パスワードでのログインでも確認しに行く。
    // Authentik に届かないとき（null）は DB の role を据え置く（ログインは止めない）。
    const role = user.oidc_sub ? await authRoles.syncRoleFromAuthentik(user) : user.role;

    // 二つ目の手段を持つ人は、パスワードが合ったら二段階目（認証アプリのコード・パスキー・Authentik の
    // どれか）に進む。ここではまだログインさせない（パスワードだけでは入れない）
    const needsSecondStep = mfaService.enforced()
      ? mfaService.hasSecondFactor(user)
      : mfaService.totpEnabled(user);
    // ただし、前に二段階目（コードかパスキー）を通して「この端末を記憶」した端末なら、期限までは求めない
    if (
      needsSecondStep &&
      ctx.deviceId &&
      sessionRepository.isDeviceTrusted(user.id, deviceHash(ctx.deviceId))
    ) {
      const authUser: AuthUser = { id: user.id, username: user.username, role };
      logger.info(`User logged in on a trusted device: ${user.username}`);
      const method = mfaService.totpEnabled(user)
        ? 'totp'
        : mfaRepository.countPasskeys(user.id) > 0
          ? 'passkey'
          : 'password';
      return { user: authUser, ...authSessions.startSession(authUser, method, ctx) };
    }
    if (needsSecondStep) {
      const mfaPending = authTokens.issueMfaPending(user.id);
      return {
        mfaPending,
        methods: {
          totp: mfaService.totpEnabled(user),
          passkey: mfaRepository.countPasskeys(user.id) > 0,
          oidc: Boolean(user.oidc_sub),
        },
      };
    }

    // 管理者はパスワードが合っていても通さない（パスワードを当てられても全員の給与が見られないように）。
    // パスワードの照合の後で判定するので、この応答からパスワードの正誤は漏れるが、
    // 正しいパスワードを知っている相手にしか返らない
    if (role === 'admin' && !adminPasswordLoginAllowed()) {
      logger.warn(`Admin password-only login blocked: ${user.username}`);
      recordSecurityEvent(user.id, 'admin_mfa_blocked', ctx);
      throw new AuthorizationError(
        '管理者はパスキーか Authentik でログインしてください',
        ErrorCodes.AUTH_MFA_REQUIRED,
      );
    }

    const authUser: AuthUser = { id: user.id, username: user.username, role };
    logger.info(`User logged in: ${user.username}`);
    return { user: authUser, ...authSessions.startSession(authUser, 'password', ctx) };
  },

  /** ログインの二段階目をパスキーで済ませた（passkeyService で本人のパスキーと確かめたあと） */
  async completeMfaPasskeyLogin(
    user: UserRow,
    ctx: RequestContext = {},
    rememberDevice = false,
  ): Promise<{ user: AuthUser; token: string; refreshToken: string }> {
    const role = user.oidc_sub ? await authRoles.syncRoleFromAuthentik(user) : user.role;
    const authUser: AuthUser = { id: user.id, username: user.username, role };
    logger.info(`User logged in with password + passkey: ${user.username}`);
    const session = authSessions.startSession(authUser, 'passkey', ctx);
    if (rememberDevice) authSessions.trustDevice(user.id, ctx);
    return { user: authUser, ...session };
  },

  /**
   * ログインの二段階目。パスワードのあとに受け取った目印と、認証アプリのコード（または回復コード）で入る。
   * 合わなければ null
   */
  async completeMfaLogin(
    pendingToken: string | undefined,
    code: string,
    ctx: RequestContext = {},
    rememberDevice = false,
  ): Promise<{ user: AuthUser; token: string; refreshToken: string } | null> {
    const uid = authTokens.pendingUserId(pendingToken);
    const user = userRepository.findById(uid);
    if (!user) return null;
    const used = mfaService.verifyLoginCode(user, code);
    if (!used) {
      recordSecurityEvent(user.id, 'login_failed', ctx, 'totp');
      return null;
    }
    if (used === 'recovery') recordSecurityEvent(user.id, 'recovery_code_used', ctx);

    const role = user.oidc_sub ? await authRoles.syncRoleFromAuthentik(user) : user.role;
    const authUser: AuthUser = { id: user.id, username: user.username, role };
    logger.info(`User logged in with password + ${used}: ${user.username}`);
    // 先にログインを始める（初めての端末ならここで「新しい端末」のお知らせが出る）。そのあとで記憶する
    const session = authSessions.startSession(authUser, 'totp', ctx);
    // 回復コードで入ったとき（端末を失くした等）は記憶しない
    if (rememberDevice && used === 'totp') authSessions.trustDevice(user.id, ctx);
    return { user: authUser, ...session };
  },

  /**
   * パスワード以外（パスキー）で本人確認が済んだ利用者にログインのトークンを発行する。
   * Authentik 連携済みなら、パスワードのときと同じく role を Authentik に合わせる。
   */
  async issueSession(
    user: {
      id: number;
      username: string;
      role: 'user' | 'admin';
      oidc_sub: string | null;
    },
    ctx: RequestContext = {},
  ): Promise<{ user: AuthUser; token: string; refreshToken: string }> {
    const role = user.oidc_sub ? await authRoles.syncRoleFromAuthentik(user) : user.role;
    const authUser: AuthUser = { id: user.id, username: user.username, role };
    return { user: authUser, ...authSessions.startSession(authUser, 'passkey', ctx) };
  },

  /** 目印の人が使える二段階目の手段（Authentik でログインし直す、は含めない） */
  pendingMethods(userId: number): { totp: boolean; passkey: boolean; oidc: boolean } {
    const user = userRepository.findById(userId);
    return {
      totp: user ? mfaService.totpEnabled(user) : false,
      passkey: user ? mfaRepository.countPasskeys(user.id) > 0 : false,
      oidc: Boolean(user?.oidc_sub),
    };
  },
};
