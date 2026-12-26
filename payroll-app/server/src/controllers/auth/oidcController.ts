/**
 * Authentik（OIDC）でのログイン・連携・本人確認
 */
import type { Request, Response, NextFunction } from 'express';
import { authService } from '../../services/authService.js';
import { oidcService } from '../../services/oidcService.js';
import { userRepository } from '../../repositories/userRepository.js';
import logger from '../../utils/logger.js';
import {
  setAuthCookies,
  requestContext,
  MFA_PENDING_COOKIE,
  MFA_PENDING_PATH,
  OIDC_STATE_COOKIE,
  OIDC_COOKIE_PATH,
  setOidcStateCookie,
} from './shared.js';

export const oidcController = {
  /** ログイン画面が「Authentik でログイン」ボタンを出すかどうか */
  oidcConfig(_req: Request, res: Response) {
    res.json({ enabled: oidcService.isEnabled() });
  },

  /** 設定画面用: 連携の有無 */
  oidcStatus(req: Request, res: Response) {
    const user = userRepository.findById(req.user!.id);
    res.json({ enabled: oidcService.isEnabled(), linked: Boolean(user?.oidc_sub) });
  },

  /** Authentik でのログインを始める（紐づけ済みのアカウントだけが通る） */
  async oidcLogin(_req: Request, res: Response, next: NextFunction) {
    if (!oidcService.isEnabled()) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    try {
      const { url, state } = await oidcService.start('login', null);
      setOidcStateCookie(res, state);
      res.redirect(url);
    } catch (err) {
      logger.error('OIDC login start failed', { error: (err as Error).message });
      next(err);
    }
  },

  /** ログイン中の本人が Authentik との連携を始める。遷移先の URL を返す */
  async oidcLinkStart(req: Request, res: Response, next: NextFunction) {
    if (!oidcService.isEnabled()) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    try {
      const { url, state } = await oidcService.start('link', req.user!.id);
      setOidcStateCookie(res, state);
      res.json({ url });
    } catch (err) {
      logger.error('OIDC link start failed', { error: (err as Error).message });
      next(err);
    }
  },

  oidcUnlink(req: Request, res: Response) {
    authService.unlinkOidc(req.user!.id, requestContext(req));
    res.json({ linked: false });
  },

  /**
   * Authentik からの戻り先。結果は画面へのリダイレクトとクエリで返す。
   * ここで発行するログイン Cookie は Strict だが、Set-Cookie は別サイトからの遷移でも効く。
   */
  async oidcCallback(req: Request, res: Response) {
    const browserState = req.cookies?.[OIDC_STATE_COOKIE];
    res.clearCookie(OIDC_STATE_COOKIE, { path: OIDC_COOKIE_PATH });
    if (!oidcService.isEnabled()) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const query = req.originalUrl.split('?')[1] ?? '';

    // Authentik がエラーを返した。access_denied（アプリへのアクセス権が無い）だけを「拒否」と見せ、
    // それ以外（プロバイダ設定の誤りなど）は「失敗」にする。理由はログに残す
    const oidcError = new URLSearchParams(query).get('error');
    if (oidcError) {
      logger.warn('OIDC callback returned an error', {
        error: oidcError,
        description: req.query.error_description,
      });
      res.redirect(`/login?oidc_error=${oidcError === 'access_denied' ? 'denied' : 'failed'}`);
      return;
    }

    let result;
    try {
      result = await oidcService.finish(query, browserState);
    } catch (err) {
      logger.warn('OIDC callback rejected', { error: (err as Error).message });
      res.redirect('/login?oidc_error=failed');
      return;
    }

    if (result.purpose === 'link') {
      try {
        const outcome = await authService.linkOidc(
          result.userId!,
          result.sub,
          requestContext(req),
          result.amr,
        );
        res.redirect(`/settings/security?oidc=${outcome === 'linked' ? 'linked' : 'taken'}`);
      } catch (err) {
        logger.error('OIDC link failed', { error: (err as Error).message });
        res.redirect('/settings/security?oidc=failed');
      }
      return;
    }

    // 大事な操作の前の本人確認（小さなウィンドウで開いている）。結果の画面はウィンドウを閉じる
    if (result.purpose === 'reauth') {
      const ok = authService.completeOidcReauth(
        result.userId,
        result.sessionId,
        result.sub,
        result.amr,
      );
      res.redirect(`/reauth-complete?result=${ok ? 'ok' : 'mismatch'}`);
      return;
    }

    const login = authService.loginWithOidc(
      result.sub,
      result.groups,
      oidcService.adminGroupName(),
      requestContext(req, res),
      result.amr,
    );
    if (!login) {
      res.redirect('/login?oidc_error=not_linked');
      return;
    }
    // Authentik でパスワードだけだった人は、ログイン画面の二段階目（パスキー・認証アプリ）に進める
    if ('mfaPending' in login) {
      res.cookie(MFA_PENDING_COOKIE, login.mfaPending, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        // Authentik からの遷移で付ける Cookie。次のログイン画面からの API 呼び出しで届けばよい
        sameSite: 'lax',
        path: MFA_PENDING_PATH,
        maxAge: 5 * 60 * 1000,
      });
      res.redirect('/login?second=1');
      return;
    }
    setAuthCookies(res, login.token, login.refreshToken);
    res.redirect('/');
  },

  /** 大事な操作の前の本人確認を Authentik で始める（小さなウィンドウで開く URL を返す） */
  async reauthOidcStart(req: Request, res: Response, next: NextFunction) {
    if (!oidcService.isEnabled()) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const user = userRepository.findById(req.user!.id);
    if (!user?.oidc_sub || !req.sessionId) {
      res.status(400).json({ error: 'Authentik と連携していません' });
      return;
    }
    try {
      const { url, state } = await oidcService.start('reauth', user.id, req.sessionId);
      setOidcStateCookie(res, state);
      res.json({ url });
    } catch (err) {
      logger.error('OIDC reauth start failed', { error: (err as Error).message });
      next(err);
    }
  },
};
