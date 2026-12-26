/**
 * 新規登録（メールの確認コード・登録の途中のパスキー）
 */
import type { Request, Response, NextFunction } from 'express';
import { authService } from '../../services/authService.js';
import {
  signupService,
  SignupError,
  SIGNUP_CODE_TTL_MS,
  SIGNUP_PROOF_TTL_MS,
  SIGNUP_CHALLENGE_TTL_MS,
} from '../../services/signupService.js';
import { isValidLoginId } from '@payroll/shared';
import { passkeyService, PasskeyError } from '../../services/passkeyService.js';
import { emailService } from '../../services/emailService.js';
import { userRepository } from '../../repositories/userRepository.js';
import logger from '../../utils/logger.js';
import {
  setAuthCookies,
  requestContext,
  withSetup,
  SIGNUP_COOKIE_PATH,
  SIGNUP_CODE_COOKIE,
  SIGNUP_EMAIL_COOKIE,
  SIGNUP_PASSKEY_CHALLENGE_COOKIE,
  SIGNUP_PASSKEY_COOKIE,
  setSignupCookie,
  clearSignupCookies,
} from './shared.js';

export const signupController = {
  async register(req: Request, res: Response, next: NextFunction) {
    const { username, password, rates, email, display_name } = req.body;
    // メール送信が有効な環境では、登録の途中でコードを確かめたメールアドレスが要る
    let verifiedEmail: string | null = null;
    if (emailService.isEnabled()) {
      if (!email) {
        res.status(400).json({ error: 'メールアドレスは必須です' });
        return;
      }
      verifiedEmail = signupService.verifiedEmail(req.cookies?.[SIGNUP_EMAIL_COOKIE]);
      if (!verifiedEmail || verifiedEmail !== String(email).trim().toLowerCase()) {
        res.status(400).json({ error: 'メールアドレスの確認コードを入力してください' });
        return;
      }
    }
    // パスワード無しのアカウントは、登録の途中で作ったパスキーが要る（同じユーザー ID で作ったもの）
    let passkey = null;
    if (!password) {
      passkey = signupService.readPasskey(req.cookies?.[SIGNUP_PASSKEY_COOKIE]);
      if (!passkeyService.isEnabled() || !passkey || passkey.username !== username) {
        res.status(400).json({
          error: passkeyService.isEnabled()
            ? 'パスキーを作ってください'
            : 'パスワードを入力してください',
        });
        return;
      }
    }
    try {
      const result = await authService.register(
        username,
        password,
        rates,
        requestContext(req, res),
        display_name,
        { verifiedEmail, passkey, passkeyName: String(req.body?.passkey_name ?? '') },
      );
      clearSignupCookies(res);
      setAuthCookies(res, result.token, result.refreshToken);
      res.json({ user: withSetup(result.user) });
    } catch (err) {
      const error = err as Error;
      if (
        error.message.includes('UNIQUE constraint failed') ||
        error.message.includes('already exists')
      ) {
        logger.warn(`Registration failed: Username ${username} already exists`);
        res.status(400).json({ error: 'このユーザーIDは既に使われています' });
        return;
      }
      if (error.message === 'Incomplete rate data provided.') {
        res.status(400).json({ error: error.message });
        return;
      }
      next(err);
    }
  },

  /** 新規登録の途中: メールアドレスに確認コードを送る */
  async signupEmailStart(req: Request, res: Response) {
    if (!emailService.isEnabled()) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    try {
      const { token, email } = await signupService.sendEmailCode(String(req.body?.email ?? ''));
      setSignupCookie(res, SIGNUP_CODE_COOKIE, token, SIGNUP_CODE_TTL_MS);
      res.clearCookie(SIGNUP_EMAIL_COOKIE, { path: SIGNUP_COOKIE_PATH });
      res.json({ sent: true, email });
    } catch (err) {
      if (err instanceof SignupError) {
        res.status(400).json({ error: err.message });
        return;
      }
      // メールサーバに届かない等。画面には理由の分かる言葉で返し、詳細はログに残す
      logger.error('Signup email code could not be sent', { error: (err as Error).message });
      res
        .status(502)
        .json({ error: 'メールを送れませんでした。時間をおいてもう一度お試しください' });
    }
  },

  /** 新規登録の途中: 確認コードを確かめる */
  signupEmailVerify(req: Request, res: Response) {
    try {
      const { token, email } = signupService.verifyEmailCode(
        req.cookies?.[SIGNUP_CODE_COOKIE],
        String(req.body?.code ?? ''),
      );
      res.clearCookie(SIGNUP_CODE_COOKIE, { path: SIGNUP_COOKIE_PATH });
      setSignupCookie(res, SIGNUP_EMAIL_COOKIE, token, SIGNUP_PROOF_TTL_MS);
      res.json({ verified: true, email });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  },

  /** 新規登録の途中: パスキーを作り始める（ユーザー ID が空いているかもここで見る） */
  async signupPasskeyOptions(req: Request, res: Response, next: NextFunction) {
    if (!passkeyService.isEnabled()) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const username = String(req.body?.username ?? '')
      .trim()
      .toLowerCase();
    if (!isValidLoginId(username)) {
      res.status(400).json({ error: 'ユーザーIDの形式が正しくありません' });
      return;
    }
    if (userRepository.findByUsername(username)) {
      res.status(400).json({ error: 'このユーザーIDは既に使われています' });
      return;
    }
    try {
      const { options, challengeId, handle } = await passkeyService.signupOptions(
        username,
        String(req.body?.display_name ?? '').trim(),
      );
      setSignupCookie(
        res,
        SIGNUP_PASSKEY_CHALLENGE_COOKIE,
        signupService.passkeyChallengeToken(challengeId, handle, username),
        SIGNUP_CHALLENGE_TTL_MS,
      );
      res.json(options);
    } catch (err) {
      next(err);
    }
  },

  /** 新規登録の途中: 作ったパスキーを確かめ、アカウントを作るまで持たせる */
  async signupPasskeyVerify(req: Request, res: Response) {
    if (!passkeyService.isEnabled()) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const pending = signupService.readPasskeyChallenge(
      req.cookies?.[SIGNUP_PASSKEY_CHALLENGE_COOKIE],
    );
    res.clearCookie(SIGNUP_PASSKEY_CHALLENGE_COOKIE, { path: SIGNUP_COOKIE_PATH });
    if (!pending) {
      res
        .status(400)
        .json({ error: 'パスキーの作成の有効期限が切れました。もう一度お試しください' });
      return;
    }
    try {
      const passkey = await passkeyService.verifySignup(pending.cid, req.body?.response, {
        username: pending.username,
        handle: pending.handle,
      });
      setSignupCookie(
        res,
        SIGNUP_PASSKEY_COOKIE,
        signupService.passkeyToken(passkey),
        SIGNUP_PROOF_TTL_MS,
      );
      res.json({ created: true, username: pending.username });
    } catch (err) {
      if (err instanceof PasskeyError) {
        res.status(400).json({ error: err.message });
        return;
      }
      logger.warn('Signup passkey verification failed', { error: (err as Error).message });
      res.status(400).json({ error: 'パスキーを確認できませんでした' });
    }
  },
};
