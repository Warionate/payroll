/**
 * メールアドレスの確認・パスワード再設定
 */
import type { Request, Response, NextFunction } from 'express';
import { emailService, EmailError } from '../../services/emailService.js';
import logger from '../../utils/logger.js';
import { recordSecurityEvent } from '../../utils/securityLog.js';
import { requestContext } from './shared.js';

export const emailController = {
  emailConfig(_req: Request, res: Response) {
    res.json({ enabled: emailService.isEnabled() });
  },

  emailStatus(req: Request, res: Response) {
    res.json({ enabled: emailService.isEnabled(), ...emailService.status(req.user!.id) });
  },

  async emailRequestVerification(req: Request, res: Response) {
    if (!emailService.isEnabled()) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    try {
      await emailService.requestVerification(req.user!.id, String(req.body?.email ?? ''));
      res.json({ sent: true });
    } catch (err) {
      if (err instanceof EmailError) {
        res.status(400).json({ error: err.message });
        return;
      }
      logger.error('Verification mail failed', { error: (err as Error).message });
      res
        .status(502)
        .json({ error: '確認メールを送れませんでした。しばらくしてからお試しください' });
    }
  },

  emailConfirm(req: Request, res: Response) {
    if (!emailService.isEnabled()) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    try {
      const email = emailService.confirmVerification(String(req.body?.token ?? ''));
      res.json({ email });
    } catch (err) {
      const message =
        err instanceof EmailError ? err.message : 'メールアドレスを確認できませんでした';
      res.status(400).json({ error: message });
    }
  },

  emailRemove(req: Request, res: Response) {
    emailService.removeEmail(req.user!.id);
    recordSecurityEvent(req.user!.id, 'email_removed', requestContext(req));
    res.json({ email: null });
  },

  /** 登録の有無にかかわらず同じ応答を返す（アドレスが登録されているかを探られないようにする） */
  async passwordForgot(req: Request, res: Response) {
    if (!emailService.isEnabled()) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    try {
      await emailService.requestPasswordReset(String(req.body?.email ?? ''));
    } catch (err) {
      logger.error('Password reset mail failed', { error: (err as Error).message });
    }
    res.json({
      message: '登録されているアドレスであれば、再設定のメールを送りました',
    });
  },

  async passwordReset(req: Request, res: Response, next: NextFunction) {
    if (!emailService.isEnabled()) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    try {
      await emailService.resetPassword(String(req.body?.token ?? ''), String(req.body?.password));
      res.json({ reset: true });
    } catch (err) {
      if (err instanceof EmailError) {
        res.status(400).json({ error: err.message });
        return;
      }
      next(err);
    }
  },
};
