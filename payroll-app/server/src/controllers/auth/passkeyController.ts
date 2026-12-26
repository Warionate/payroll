/**
 * パスキーの登録・ログイン・一覧・削除
 */
import type { Request, Response, NextFunction } from 'express';
import { authService } from '../../services/authService.js';
import { passkeyService, PasskeyError } from '../../services/passkeyService.js';
import { mfaService } from '../../services/mfaService.js';
import logger from '../../utils/logger.js';
import { recordSecurityEvent } from '../../utils/securityLog.js';
import {
  setAuthCookies,
  requestContext,
  withSetup,
  setPasskeyChallengeCookie,
  takePasskeyChallengeCookie,
} from './shared.js';

export const passkeyController = {
  passkeyConfig(_req: Request, res: Response) {
    res.json({ enabled: passkeyService.isEnabled() });
  },

  async passkeyRegisterOptions(req: Request, res: Response, next: NextFunction) {
    if (!passkeyService.isEnabled()) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    try {
      const { options, challengeId } = await passkeyService.registrationOptions(req.user!);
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

  async passkeyRegisterVerify(req: Request, res: Response) {
    if (!passkeyService.isEnabled()) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const challengeId = takePasskeyChallengeCookie(req, res);
    const { response, name } = req.body ?? {};
    if (!response || typeof response !== 'object') {
      res.status(400).json({ error: 'パスキーの応答がありません' });
      return;
    }
    try {
      await passkeyService.verifyRegistration(
        req.user!.id,
        challengeId,
        response,
        typeof name === 'string' ? name : '',
      );
      recordSecurityEvent(req.user!.id, 'passkey_added', requestContext(req));
      res.json({ registered: true });
    } catch (err) {
      if (err instanceof PasskeyError) {
        res.status(400).json({ error: err.message });
        return;
      }
      logger.warn('Passkey registration failed', { error: (err as Error).message });
      res.status(400).json({ error: 'パスキーを登録できませんでした' });
    }
  },

  async passkeyLoginOptions(_req: Request, res: Response, next: NextFunction) {
    if (!passkeyService.isEnabled()) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    try {
      const { options, challengeId } = await passkeyService.authenticationOptions();
      setPasskeyChallengeCookie(res, challengeId);
      res.json(options);
    } catch (err) {
      next(err);
    }
  },

  async passkeyLoginVerify(req: Request, res: Response, next: NextFunction) {
    if (!passkeyService.isEnabled()) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const challengeId = takePasskeyChallengeCookie(req, res);
    const { response } = req.body ?? {};
    if (!response || typeof response !== 'object') {
      res.status(400).json({ error: 'パスキーの応答がありません' });
      return;
    }
    let user;
    try {
      user = await passkeyService.verifyAuthentication(challengeId, response);
    } catch (err) {
      const message =
        err instanceof PasskeyError ? err.message : 'パスキーでログインできませんでした';
      logger.warn('Passkey login failed', { error: (err as Error).message });
      res.status(401).json({ error: message });
      return;
    }
    try {
      const result = await authService.issueSession(user, requestContext(req, res));
      setAuthCookies(res, result.token, result.refreshToken);
      res.json({ user: withSetup(result.user) });
    } catch (err) {
      next(err);
    }
  },

  passkeyList(req: Request, res: Response) {
    res.json({ passkeys: passkeyService.list(req.user!.id) });
  },

  passkeyDelete(req: Request, res: Response) {
    const id = String(req.params.id);
    if (passkeyService.list(req.user!.id).some((p) => p.id === id)) {
      mfaService.assertKeepsLoginMethod(req.user!.id, 'passkey');
      mfaService.assertKeepsSecondFactor(req.user!.id, 'passkey');
    }
    const removed = passkeyService.remove(req.user!.id, String(req.params.id));
    if (!removed) {
      res.status(404).json({ error: 'パスキーが見つかりません' });
      return;
    }
    recordSecurityEvent(req.user!.id, 'passkey_removed', requestContext(req));
    res.json({ removed: true });
  },
};
