/**
 * ログイン中の端末の一覧・切断と、大事な操作の前の本人確認
 */
import { userRepository, hasPassword } from '../../repositories/userRepository.js';
import { verifyPassword } from '../../utils/password.js';
import { sessionRepository } from '../../repositories/sessionRepository.js';
import { recordSecurityEvent, type RequestContext } from '../../utils/securityLog.js';
import { AuthenticationError, ErrorCodes, ValidationError } from '../../utils/errors.js';

export const sessionManagement = {
  /** 大事な操作の前の本人確認をパスキーで済ませた */
  markReauthenticated(userId: number, sessionId: string | undefined, ctx: RequestContext = {}) {
    if (!sessionId) throw new AuthenticationError('ログインし直してください');
    sessionRepository.markAuthenticated(sessionId);
    recordSecurityEvent(userId, 'reauth', ctx, 'passkey');
  },

  /** ログイン中の端末の一覧（本人分）。current は今のリクエストのログイン */
  listSessions(userId: number, currentSessionId: string | undefined) {
    return sessionRepository.listActive(userId).map((s) => ({
      id: s.id,
      method: s.method,
      ip: s.ip,
      user_agent: s.user_agent,
      created_at: s.created_at,
      last_used_at: s.last_used_at,
      expires_at: s.expires_at,
      current: s.id === currentSessionId,
    }));
  },

  /** 本人のログインを1つ切る。本人のものでなければ false */
  revokeSession(userId: number, sessionId: string, ctx: RequestContext = {}): boolean {
    const session = sessionRepository.findById(sessionId);
    if (!session || session.user_id !== userId || session.revoked_at) return false;
    sessionRepository.revoke(sessionId);
    recordSecurityEvent(userId, 'session_revoked', ctx, session.user_agent ?? undefined);
    return true;
  },

  /** 今のログイン以外を全部切る */
  revokeOtherSessions(userId: number, currentSessionId: string, ctx: RequestContext = {}): void {
    sessionRepository.revokeAllForUser(userId, currentSessionId);
    recordSecurityEvent(userId, 'session_revoked', ctx, 'others');
  },

  /**
   * 大事な操作の前の本人確認。パスワードが合えば、今のログインの「本人確認した時刻」を更新する
   */
  async reauthenticate(
    userId: number,
    sessionId: string | undefined,
    password: string,
    ctx: RequestContext = {},
  ): Promise<void> {
    const user = userRepository.findById(userId);
    if (!user || !sessionId) throw new AuthenticationError('ログインし直してください');
    if (!hasPassword(user)) {
      throw new ValidationError(
        'パスワードを設定していません。パスキーか Authentik で確認してください',
      );
    }
    if (!(await verifyPassword(password, user.password_hash))) {
      recordSecurityEvent(userId, 'reauth_failed', ctx);
      throw new AuthenticationError(
        'パスワードが間違っています',
        ErrorCodes.AUTH_INVALID_CREDENTIALS,
      );
    }
    sessionRepository.markAuthenticated(sessionId);
    recordSecurityEvent(userId, 'reauth', ctx);
  },

  /** 直近（10 分以内）に本人確認したログインか */
  isRecentlyAuthenticated(sessionId: string | undefined): boolean {
    const session = sessionId ? sessionRepository.findById(sessionId) : undefined;
    return Boolean(
      session && Date.now() - new Date(session.authenticated_at).getTime() <= 10 * 60 * 1000,
    );
  },
};
