/**
 * ログイン（sessions）の開始・継続・終了と端末の記憶
 */
import crypto from 'node:crypto';
import logger from '../../utils/logger.js';
import { notifyRefreshTokenReuse } from '../../utils/discord.js';
import { userRepository } from '../../repositories/userRepository.js';
import { refreshTokenRepository } from '../../repositories/refreshTokenRepository.js';
import { sessionRepository, type SessionRow } from '../../repositories/sessionRepository.js';
import { recordSecurityEvent, type RequestContext } from '../../utils/securityLog.js';
import { mailService } from '../mailService.js';
import { alertAdminLogin } from '../../utils/securityAlerts.js';
import { securityEventRepository } from '../../repositories/securityEventRepository.js';
import type { AuthUser } from '../../types/auth.js';
import { findStoredToken, authTokens } from './tokens.js';

// 「この端末では認証アプリのコードを求めない」の期間
export const MFA_TRUST_MS = 30 * 24 * 60 * 60 * 1000;

// ログイン（sessions）の有効期間。リフレッシュで入れ替わっても延びない（使い続けても 30 日で切れる）
const SESSION_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

// セキュリティの記録を残す期間
const SECURITY_EVENT_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;

export type SessionMethod = 'password' | 'totp' | 'passkey' | 'oidc' | 'register' | 'legacy';

export function deviceHash(deviceId: string): string {
  return crypto.createHash('sha256').update(`device:${deviceId}`).digest('hex');
}

function isSessionUsable(session: SessionRow | undefined): session is SessionRow {
  return Boolean(session && !session.revoked_at && new Date(session.expires_at) > new Date());
}

// 正常ローテーション直後の並行リフレッシュ競合を盗用と誤検知しないための猶予。
// この時間内に revoke 済みトークンが再利用されても全無効化せず再発行する。
// （盗用検知はこの猶予を過ぎた再利用に対しては従来どおり機能する）
const REFRESH_REUSE_GRACE_MS = 30_000;

export const authSessions = {
  /** 二段階目を通した端末を、期限（30 日）まで記憶する */
  trustDevice(userId: number, ctx: RequestContext): void {
    if (!ctx.deviceId) return;
    sessionRepository.trustDevice(
      userId,
      deviceHash(ctx.deviceId),
      new Date(Date.now() + MFA_TRUST_MS).toISOString(),
    );
    recordSecurityEvent(userId, 'device_trusted', ctx);
  },

  /**
   * ログインを1つ始める（sessions に1行）。端末の判定と記録もここでまとめて行う。
   * 返すのはアクセストークンとリフレッシュトークン。
   */
  startSession(
    user: AuthUser,
    method: SessionMethod,
    ctx: RequestContext = {},
  ): { token: string; refreshToken: string; sessionId: string } {
    const now = new Date();
    const sessionId = crypto.randomBytes(16).toString('hex');
    const expiresAt = new Date(now.getTime() + SESSION_LIFETIME_MS).toISOString();
    sessionRepository.create({
      id: sessionId,
      user_id: user.id,
      method,
      ip: ctx.ip ?? null,
      user_agent: ctx.userAgent ? ctx.userAgent.slice(0, 300) : null,
      created_at: now.toISOString(),
      last_used_at: now.toISOString(),
      authenticated_at: now.toISOString(),
      expires_at: expiresAt,
    });
    if (method !== 'legacy') {
      recordSecurityEvent(user.id, 'login', ctx, method);
      authSessions.checkDevice(user, ctx);
      if (user.role === 'admin') alertAdminLogin(user, method, ctx);
    }
    return {
      token: authTokens.generateToken(user, sessionId),
      refreshToken: authTokens.generateRefreshToken(user.id, sessionId, expiresAt),
      sessionId,
    };
  },

  /**
   * 端末 Cookie を見て、初めての端末からのログインならメールで知らせる。
   * 端末の記録が1件も無い利用者（この仕組みを入れる前からの利用者・新規登録直後）は、黙って記録だけする
   */
  checkDevice(user: AuthUser, ctx: RequestContext): void {
    if (!ctx.deviceId) return;
    try {
      const first = sessionRepository.countDevices(user.id) === 0;
      const isNew = sessionRepository.rememberDevice(user.id, deviceHash(ctx.deviceId));
      if (!isNew || first) return;
      recordSecurityEvent(user.id, 'new_device', ctx);
      const email = userRepository.findById(user.id)?.email;
      if (email && mailService.isEnabled()) {
        const when = new Date().toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' });
        void mailService
          .send(
            email,
            '新しい端末からログインがありました',
            [
              `${user.username} さん`,
              '',
              'これまでに使われていない端末から、あなたのアカウントにログインがありました。',
              '',
              `日時: ${when}`,
              `IP アドレス: ${ctx.ip ?? '不明'}`,
              `ブラウザ: ${ctx.userAgent ?? '不明'}`,
              '',
              'ご自身のログインであれば、このメールは無視してください。',
              '心当たりがない場合は、すぐにパスワードを変更し、設定画面の「ログイン中の端末」から',
              '覚えのない端末をログアウトさせてください。',
            ].join('\n'),
          )
          .catch((err: Error) =>
            logger.warn('New device mail failed', { userId: user.id, error: err.message }),
          );
      }
    } catch (err) {
      logger.warn('Device check failed', { userId: user.id, error: (err as Error).message });
    }
  },

  /**
   * Logout - revoke refresh token
   */
  logout(refreshToken: string | undefined): void {
    if (refreshToken) {
      const row = findStoredToken(refreshToken);
      if (row) {
        refreshTokenRepository.revoke(row.token);
        if (row.session_id) sessionRepository.revoke(row.session_id);
      }
    }
  },

  /**
   * Refresh access token using refresh token
   */
  refresh(
    oldRefreshToken: string,
    ctx: RequestContext = {},
  ): { token: string; refreshToken: string; user: AuthUser } | null {
    const row = findStoredToken(oldRefreshToken);
    if (!row) return null;

    // ログイン（sessions）が切られた・30 日を過ぎたなら、トークンが生きていても通さない
    const session = row.session_id ? sessionRepository.findById(row.session_id) : undefined;
    if (row.session_id && !isSessionUsable(session)) {
      refreshTokenRepository.revoke(row.token);
      return null;
    }

    if (row.revoked) {
      // 直前（GRACE_MS 以内）に正常ローテーションで revoke されたトークンの再利用は、
      // 盗用ではなく並行リフレッシュの競合（socket と API が同時にリフレッシュ等）と
      // みなす。全無効化（=強制ログアウト）はせず、新しいトークンを再発行する。
      // revoked_at が無い = revokeAllForUser による全無効化なので、グレース対象外。
      const revokedAt = row.revoked_at ? new Date(row.revoked_at).getTime() : 0;
      const withinGrace = revokedAt > 0 && Date.now() - revokedAt <= REFRESH_REUSE_GRACE_MS;

      if (withinGrace) {
        const user = userRepository.findById(row.user_id);
        if (!user) return null;
        const authUser: AuthUser = { id: user.id, username: user.username, role: user.role };
        return { ...authSessions.continueSession(authUser, session, ctx), user: authUser };
      }

      // グレース外の再利用は盗用の強いシグナル — ユーザーの全トークンとログイン（sessions）を無効化する。
      // sessions も切らないと、盗んだ側が直前に得たアクセストークン（15 分）が生き残り、
      // 「ログイン中の端末」にも残り続ける。記憶した端末も解除する（#143）
      logger.warn('Revoked refresh token reused — revoking all tokens for user', {
        userId: row.user_id,
      });
      authSessions.revokeAllUserTokens(row.user_id);
      notifyRefreshTokenReuse({ userId: row.user_id });
      return null;
    }

    if (new Date(row.expires_at) < new Date()) {
      refreshTokenRepository.deleteByToken(row.token);
      return null;
    }

    const user = userRepository.findById(row.user_id);
    if (!user) return null;

    const authUser: AuthUser = { id: user.id, username: user.username, role: user.role };

    refreshTokenRepository.revoke(row.token);
    return { ...authSessions.continueSession(authUser, session, ctx), user: authUser };
  },

  /**
   * リフレッシュで同じログインを続ける。期限はログインしたときのまま。
   * sessions を入れる前に発行されたトークン（session が無い）は、ここで新しいログインとして登録する
   */
  continueSession(
    user: AuthUser,
    session: SessionRow | undefined,
    ctx: RequestContext,
  ): { token: string; refreshToken: string } {
    if (!session) {
      const started = authSessions.startSession(user, 'legacy', ctx);
      return { token: started.token, refreshToken: started.refreshToken };
    }
    sessionRepository.touch(session.id, ctx.ip ?? session.ip, ctx.userAgent ?? session.user_agent);
    return {
      token: authTokens.generateToken(user, session.id),
      refreshToken: authTokens.generateRefreshToken(user.id, session.id, session.expires_at),
    };
  },

  /**
   * Revoke all tokens for a user (password change). ログイン（sessions）もすべて切る
   */
  /** keepSessionId: 本人が自分の画面でパスワードを変えたときの、今のログインだけは残す */
  revokeAllUserTokens(userId: number, keepSessionId?: string): void {
    sessionRepository.revokeAllForUser(userId, keepSessionId);
    // パスワード変更・再設定・二段階のリセットでは、記憶した端末も解除する
    sessionRepository.clearTrustedDevices(userId);
    refreshTokenRepository.revokeAllForUser(userId, keepSessionId);
  },

  /**
   * Cleanup expired tokens
   */
  cleanupExpiredTokens(): number {
    // 終わったログイン（30 日経過）とセキュリティの記録（180 日経過）もここで片付ける
    sessionRepository.cleanup();
    securityEventRepository.deleteOlderThan(
      new Date(Date.now() - SECURITY_EVENT_RETENTION_MS).toISOString(),
    );
    return refreshTokenRepository.cleanupExpired();
  },
};
