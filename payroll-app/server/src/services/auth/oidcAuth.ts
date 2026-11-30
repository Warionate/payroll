/**
 * Authentik（OIDC）でのログイン・連携・本人確認
 */
import logger from '../../utils/logger.js';
import { userRepository } from '../../repositories/userRepository.js';
import { authentikService } from '../authentikService.js';
import { sessionRepository } from '../../repositories/sessionRepository.js';
import { recordSecurityEvent, type RequestContext } from '../../utils/securityLog.js';
import { mfaService } from '../mfaService.js';
import { isStrongAmr } from '../oidcService.js';
import { mfaRepository } from '../../repositories/mfaRepository.js';
import type { AuthUser } from '../../types/auth.js';
import { authTokens } from './tokens.js';
import { authSessions } from './sessions.js';
import { authRoles } from './roles.js';

export const oidcAuth = {
  /**
   * Authentik でのログイン。紐づけ済みの sub のときだけ通す（新しいアカウントは作らない）。
   * role は ID トークンの groups に管理者グループがあるかで決める。
   */
  loginWithOidc(
    sub: string,
    groups: string[],
    adminGroup: string | undefined,
    ctx: RequestContext = {},
    amr: string[] = ['mfa'],
  ):
    | { user: AuthUser; token: string; refreshToken: string }
    | { mfaPending: string; methods: { totp: boolean; passkey: boolean; oidc: boolean } }
    | null {
    const user = userRepository.findByOidcSub(sub);
    if (!user) {
      logger.warn(`OIDC login for unlinked sub: ${sub}`);
      return null;
    }
    const role = adminGroup
      ? authRoles.applyRole(user, groups.includes(adminGroup) ? 'admin' : 'user')
      : user.role;

    // Authentik の二段階は任意。二段階を済ませたログインかどうかを覚え、Authentik 連携を
    // 二段階の手段として数えるかに使う
    const strong = isStrongAmr(amr);
    userRepository.setOidcMfaAt(user.id, strong ? new Date().toISOString() : null);

    // Authentik でパスワードだけだった人は、payroll のパスキーか認証アプリでもう一段階確認する。
    // どちらも無い人はそのまま入れるが、最初の設定で二段階の登録を求められる
    if (!strong && mfaService.enforced()) {
      const methods = {
        totp: mfaService.totpEnabled(user),
        passkey: mfaRepository.countPasskeys(user.id) > 0,
        oidc: false,
      };
      if (methods.totp || methods.passkey) {
        logger.info(`OIDC login without MFA; asking for a second factor: ${user.username}`);
        return { mfaPending: authTokens.issueMfaPending(user.id), methods };
      }
    }

    const authUser: AuthUser = { id: user.id, username: user.username, role };
    logger.info(`User logged in via OIDC: ${user.username} (amr=${amr.join('+') || '-'})`);
    return { user: authUser, ...authSessions.startSession(authUser, 'oidc', ctx) };
  },

  /**
   * 大事な操作の前の本人確認を、Authentik でログインし直して済ませた。
   * 紐づけている本人の Authentik アカウントであることを確かめる
   */
  completeOidcReauth(
    userId: number | null,
    sessionId: string | null,
    sub: string,
    amr: string[],
  ): boolean {
    const user = userId ? userRepository.findById(userId) : undefined;
    if (!user || !sessionId || user.oidc_sub !== sub) return false;
    const session = sessionRepository.findById(sessionId);
    if (!session || session.user_id !== user.id || session.revoked_at) return false;
    sessionRepository.markAuthenticated(sessionId);
    if (isStrongAmr(amr)) userRepository.setOidcMfaAt(user.id, new Date().toISOString());
    recordSecurityEvent(user.id, 'reauth', {}, 'oidc');
    return true;
  },

  /**
   * ログイン中の本人に Authentik を紐づける。
   * 紐づけた瞬間はアプリ側の role を Authentik に書く（逆にすると、アプリで admin の人が
   * 連携した瞬間に admin を失う）。以後の正は Authentik。
   * Authentik への書き込みに失敗したら紐づけない。
   */
  async linkOidc(
    userId: number,
    sub: string,
    ctx: RequestContext = {},
    amr: string[] = [],
  ): Promise<'linked' | 'taken' | 'no_user'> {
    const user = userRepository.findById(userId);
    if (!user) return 'no_user';
    const owner = userRepository.findByOidcSub(sub);
    if (owner && owner.id !== userId) {
      logger.warn(`OIDC sub already linked to another user (sub=${sub}, owner=${owner.id})`);
      return 'taken';
    }
    if (authentikService.isConfigured()) {
      await authentikService.setAdmin(sub, user.role === 'admin');
    }
    userRepository.setOidcSub(userId, sub);
    userRepository.setOidcMfaAt(userId, isStrongAmr(amr) ? new Date().toISOString() : null);
    recordSecurityEvent(userId, 'oidc_linked', ctx);
    logger.info(`OIDC linked: ${user.username} (sub=${sub})`);
    return 'linked';
  },

  /** 連携を解除する。解除後はアプリ側の role が正に戻る（Authentik のグループには触らない） */

  unlinkOidc(userId: number, ctx: RequestContext = {}): void {
    mfaService.assertKeepsLoginMethod(userId, 'oidc');
    mfaService.assertKeepsSecondFactor(userId, 'oidc');
    userRepository.setOidcSub(userId, null);
    userRepository.setOidcMfaAt(userId, null);
    recordSecurityEvent(userId, 'oidc_unlinked', ctx);
    logger.info(`OIDC unlinked: user #${userId}`);
  },
};
