/**
 * ログイン・ログアウト・トークン更新・パスワードのあとの二段階目
 */
import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { authService, MFA_PENDING_MS } from '../../services/authService.js';
import { oidcService } from '../../services/oidcService.js';
import { passkeyService, PasskeyError } from '../../services/passkeyService.js';
import { emailService } from '../../services/emailService.js';
import logger from '../../utils/logger.js';
import { recordSecurityEvent } from '../../utils/securityLog.js';
import {
  cookieOptions,
  setAuthCookies,
  requestContext,
  withSetup,
  MFA_PENDING_COOKIE,
  MFA_PENDING_PATH,
  setPasskeyChallengeCookie,
  takePasskeyChallengeCookie,
} from './shared.js';

export const sessionController = {
  async login(req: Request, res: Response, next: NextFunction) {
    const { username, password } = req.body;
    try {
      const result = await authService.login(username, password, requestContext(req, res));
      if (!result) {
        logger.warn(`Failed login attempt for username: ${username}`);
        res.status(401).json({ error: 'ユーザー名またはパスワードが間違っています' });
        return;
      }
      if ('mfaPending' in result) {
        res.cookie(MFA_PENDING_COOKIE, result.mfaPending, {
          ...cookieOptions(process.env.NODE_ENV === 'production'),
          path: MFA_PENDING_PATH,
          maxAge: 5 * 60 * 1000,
        });
        // 使える二段階目の手段（サーバ側で無効な手段は出さない）
        const methods = [
          result.methods.totp && 'totp',
          result.methods.passkey && passkeyService.isEnabled() && 'passkey',
          result.methods.oidc && oidcService.isEnabled() && 'oidc',
        ].filter(Boolean) as string[];
        // 目印の期限。画面は残り時間を出し、切れたら最初の入力に戻す
        res.json({
          mfaRequired: methods[0] ?? 'totp',
          methods,
          expiresAt: Date.now() + MFA_PENDING_MS,
        });
        return;
      }

      setAuthCookies(res, result.token, result.refreshToken);
      res.json({ user: withSetup(result.user) });
    } catch (err) {
      next(err);
    }
  },

  /** ログインの二段階目（認証アプリのコード・回復コード） */
  async loginTotp(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await authService.completeMfaLogin(
        req.cookies?.[MFA_PENDING_COOKIE],
        String(req.body?.code ?? ''),
        requestContext(req, res),
        req.body?.remember === true,
      );
      if (!result) {
        res.status(401).json({ error: 'コードが違います' });
        return;
      }
      res.clearCookie(MFA_PENDING_COOKIE, { path: MFA_PENDING_PATH });
      setAuthCookies(res, result.token, result.refreshToken);
      res.json({ user: withSetup(result.user) });
    } catch (err) {
      next(err);
    }
  },

  logout(req: Request, res: Response) {
    const refreshToken = req.cookies?.refreshToken || req.body?.refreshToken;
    authService.logout(refreshToken);
    res.clearCookie('token');
    res.clearCookie('refreshToken', { path: '/api/auth' });
    res.json({ message: 'Logged out' });
  },

  refresh(req: Request, res: Response) {
    const oldRefreshToken = req.cookies?.refreshToken || req.body?.refreshToken;

    if (!oldRefreshToken) {
      res.status(401).json({ error: 'リフレッシュトークンが必要です' });
      return;
    }

    const result = authService.refresh(oldRefreshToken, requestContext(req));
    if (!result) {
      res.clearCookie('token');
      res.clearCookie('refreshToken', { path: '/api/auth' });
      res.status(401).json({ error: 'リフレッシュトークンが無効または期限切れです' });
      return;
    }

    setAuthCookies(res, result.token, result.refreshToken);
    // Include the user so a cold PWA start can skip the extra /me round-trip
    // after a refresh (B-1). Older clients simply ignore the added field.
    res.json({ message: 'Token refreshed', user: withSetup(result.user) });
  },

  me(req: Request, res: Response) {
    const { id, username, role } = req.user!;
    res.json(withSetup({ id, username, role }));
  },

  /** ログイン画面が出す入口（Authentik・パスキー・メール）をまとめて返す。1 往復で画面を組めるように */
  loginConfig(_req: Request, res: Response) {
    res.json({
      oidc: oidcService.isEnabled(),
      passkey: passkeyService.isEnabled(),
      email: emailService.isEnabled(),
    });
  },

  async loginPasskeyOptions(req: Request, res: Response, next: NextFunction) {
    if (!passkeyService.isEnabled()) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    try {
      const uid = authService.pendingUserId(req.cookies?.[MFA_PENDING_COOKIE]);
      const { options, challengeId } = await passkeyService.authenticationOptions(uid, 'login');
      setPasskeyChallengeCookie(res, challengeId);
      res.json(options);
    } catch (err) {
      if (err instanceof PasskeyError) {
        res.status(400).json({ error: err.message });
        return;
      }
      next(err);
    }
  },

  async loginPasskeyVerify(req: Request, res: Response, next: NextFunction) {
    if (!passkeyService.isEnabled()) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const challengeId = takePasskeyChallengeCookie(req, res);
    try {
      const uid = authService.pendingUserId(req.cookies?.[MFA_PENDING_COOKIE]);
      let user;
      try {
        user = await passkeyService.verifyAuthentication(challengeId, req.body?.response, {
          purpose: 'login',
          userId: uid,
        });
      } catch (err) {
        recordSecurityEvent(uid, 'login_failed', requestContext(req), 'passkey');
        const message =
          err instanceof PasskeyError ? err.message : 'パスキーを確認できませんでした';
        res.status(401).json({ error: message });
        return;
      }
      const result = await authService.completeMfaPasskeyLogin(
        user,
        requestContext(req, res),
        req.body?.remember === true,
      );
      res.clearCookie(MFA_PENDING_COOKIE, { path: MFA_PENDING_PATH });
      setAuthCookies(res, result.token, result.refreshToken);
      res.json({ user: withSetup(result.user) });
    } catch (err) {
      next(err);
    }
  },

  /** 二段階目の画面を開き直したとき（Authentik から戻ってきた等）に、使える手段を返す */
  loginPending(req: Request, res: Response, next: NextFunction) {
    try {
      const pending = req.cookies?.[MFA_PENDING_COOKIE];
      const uid = authService.pendingUserId(pending);
      const m = authService.pendingMethods(uid);
      const methods = [
        m.totp && 'totp',
        m.passkey && passkeyService.isEnabled() && 'passkey',
      ].filter(Boolean) as string[];
      const exp = (jwt.decode(pending) as { exp?: number } | null)?.exp;
      res.json({ methods, expiresAt: exp ? exp * 1000 : Date.now() + MFA_PENDING_MS });
    } catch (err) {
      next(err);
    }
  },
};
