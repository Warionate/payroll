/**
 * ログイン中の端末・大事な操作の前の本人確認・セキュリティの記録・アカウントの設定
 */
import type { Request, Response, NextFunction } from 'express';
import { authService } from '../../services/authService.js';
import { passkeyService, PasskeyError } from '../../services/passkeyService.js';
import { securityEventRepository } from '../../repositories/securityEventRepository.js';
import { recordSecurityEvent } from '../../utils/securityLog.js';
import { requestContext, setPasskeyChallengeCookie, takePasskeyChallengeCookie } from './shared.js';

export const accountController = {
  getCalendarToken(req: Request, res: Response, next: NextFunction) {
    try {
      const token = authService.getOrCreateCalendarToken(req.user!.id);
      if (!token) {
        res.status(404).json({ error: 'ユーザーが見つかりません' });
        return;
      }
      res.json({ token });
    } catch (err) {
      next(err);
    }
  },

  resetCalendarToken(req: Request, res: Response, next: NextFunction) {
    try {
      const token = authService.resetCalendarToken(req.user!.id);
      res.json({ token });
    } catch (err) {
      next(err);
    }
  },

  /** パスワードを外す（パスキー・Authentik だけで入るようにする） */
  removePassword(req: Request, res: Response) {
    authService.removePassword(req.user!.id, requestContext(req));
    res.json({ hasPassword: false });
  },

  sessionList(req: Request, res: Response) {
    res.json({ sessions: authService.listSessions(req.user!.id, req.sessionId) });
  },

  sessionRevoke(req: Request, res: Response) {
    const ok = authService.revokeSession(req.user!.id, String(req.params.id), requestContext(req));
    if (!ok) {
      res.status(404).json({ error: 'ログインが見つかりません' });
      return;
    }
    res.json({ revoked: true });
  },

  sessionRevokeOthers(req: Request, res: Response) {
    if (!req.sessionId) {
      res.status(400).json({ error: 'ログインし直してから操作してください' });
      return;
    }
    authService.revokeOtherSessions(req.user!.id, req.sessionId, requestContext(req));
    res.json({ revoked: true });
  },

  async reauth(req: Request, res: Response, next: NextFunction) {
    try {
      await authService.reauthenticate(
        req.user!.id,
        req.sessionId,
        String(req.body?.password ?? ''),
        requestContext(req),
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  },

  securityEvents(req: Request, res: Response) {
    const events = securityEventRepository.listByUser(req.user!.id, 100).map((e) => ({
      id: e.id,
      type: e.type,
      ip: e.ip,
      user_agent: e.user_agent,
      detail: e.detail,
      created_at: e.created_at,
    }));
    res.json({ events });
  },

  async reauthPasskeyOptions(req: Request, res: Response, next: NextFunction) {
    if (!passkeyService.isEnabled()) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    try {
      const { options, challengeId } = await passkeyService.authenticationOptions(
        req.user!.id,
        'reauth',
      );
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

  async reauthPasskeyVerify(req: Request, res: Response, next: NextFunction) {
    if (!passkeyService.isEnabled()) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const challengeId = takePasskeyChallengeCookie(req, res);
    try {
      await passkeyService.verifyAuthentication(challengeId, req.body?.response, {
        purpose: 'reauth',
        userId: req.user!.id,
      });
    } catch (err) {
      recordSecurityEvent(req.user!.id, 'reauth_failed', requestContext(req), 'passkey');
      const message = err instanceof PasskeyError ? err.message : 'パスキーを確認できませんでした';
      res.status(401).json({ error: message });
      return;
    }
    try {
      authService.markReauthenticated(req.user!.id, req.sessionId, requestContext(req));
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  },

  /** 本人確認が済んでいるか（Authentik のウィンドウを開いている間、画面が数秒ごとに見る） */
  reauthStatus(req: Request, res: Response) {
    res.json({ fresh: authService.isRecentlyAuthenticated(req.sessionId) });
  },
};
