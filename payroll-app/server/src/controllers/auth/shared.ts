/**
 * 認証の controller が共有する Cookie と応答の組み立て
 */
import type { Request, Response } from 'express';
import { userRepository, hasPassword } from '../../repositories/userRepository.js';
import { mfaService } from '../../services/mfaService.js';
import type { AuthUser } from '../../types/auth.js';
import crypto from 'node:crypto';
import type { RequestContext } from '../../utils/securityLog.js';

export const cookieOptions = (isProduction: boolean) => ({
  httpOnly: true,
  secure: isProduction,
  sameSite: isProduction ? ('strict' as const) : ('lax' as const),
});

export function setAuthCookies(res: Response, token: string, refreshToken: string) {
  const isProduction = process.env.NODE_ENV === 'production';
  res.cookie('token', token, {
    ...cookieOptions(isProduction),
    maxAge: 15 * 60 * 1000,
  });
  res.cookie('refreshToken', refreshToken, {
    ...cookieOptions(isProduction),
    path: '/api/auth',
    maxAge: 30 * 24 * 60 * 60 * 1000,
  });
}

// 端末を見分ける Cookie（ランダムな値。DB にはハッシュだけを置く）。初めての端末からのログインを知らせるのに使う
export const DEVICE_COOKIE = 'device_id';
export const DEVICE_COOKIE_MAX_AGE = 400 * 24 * 60 * 60 * 1000;

export function deviceId(req: Request, res: Response): string {
  const existing = req.cookies?.[DEVICE_COOKIE];
  if (typeof existing === 'string' && /^[0-9a-f]{64}$/.test(existing)) return existing;
  const id = crypto.randomBytes(32).toString('hex');
  res.cookie(DEVICE_COOKIE, id, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    // Authentik からの戻り（別サイトからの遷移）でも届くように Lax
    sameSite: 'lax',
    path: '/api/auth',
    maxAge: DEVICE_COOKIE_MAX_AGE,
  });
  return id;
}

/** 記録用のリクエスト情報。ログインを始める経路では端末 Cookie も読む（無ければ発行する） */
export function requestContext(req: Request, res?: Response): RequestContext {
  return {
    ip: req.ip ?? null,
    userAgent: req.get('user-agent') ?? null,
    deviceId: res ? deviceId(req, res) : null,
  };
}

/** 画面に返す利用者情報に「済ませていない最初の設定」を足す（画面はこれを見て設定画面を出す） */
export function withSetup(user: AuthUser) {
  const row = userRepository.findById(user.id);
  return {
    ...user,
    // トークンの中の値は古いことがある（ユーザー ID を変えた直後）。DB の値を返す
    username: row?.username ?? user.username,
    display_name: row?.display_name ?? row?.username ?? user.username,
    setup: mfaService.setupStatus(row),
    // パスワード無しのアカウントか（設定画面・本人確認の画面が出し分ける）
    hasPassword: row ? hasPassword(row) : true,
  };
}

// パスワードが合ったあと、認証アプリのコードを待つ間の目印
export const MFA_PENDING_COOKIE = 'mfa_pending';
// 二段階目の入口（/api/auth/login/totp・/api/auth/login/passkey/*）に届くように /api/auth にする
export const MFA_PENDING_PATH = '/api/auth';

// Authentik へ送り出すときに state を入れる Cookie。コールバックで URL の state と突き合わせ、
// 「このブラウザで始めた」ことを確かめる（他人に URL を踏ませて紐づけさせる攻撃を防ぐ）。
// コールバックは Authentik からの遷移なので Strict では届かない。Lax にする。
export const OIDC_STATE_COOKIE = 'oidc_state';
export const OIDC_COOKIE_PATH = '/api/auth/oidc';

export function setOidcStateCookie(res: Response, state: string) {
  res.cookie(OIDC_STATE_COOKIE, state, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: OIDC_COOKIE_PATH,
    maxAge: 10 * 60 * 1000,
  });
}

// パスキーの登録・ログインの途中状態（challenge）の ID。本体は DB にあり、ここには ID だけを持たせる
export const PASSKEY_CHALLENGE_COOKIE = 'passkey_challenge';
// パスキーの確認は /api/auth/passkey/* のほか、二段階目（/api/auth/login/passkey/*）と
// 本人確認（/api/auth/reauth/passkey/*）でも使うので /api/auth にする
export const PASSKEY_COOKIE_PATH = '/api/auth';

export function setPasskeyChallengeCookie(res: Response, id: string) {
  const isProduction = process.env.NODE_ENV === 'production';
  res.cookie(PASSKEY_CHALLENGE_COOKIE, id, {
    ...cookieOptions(isProduction),
    path: PASSKEY_COOKIE_PATH,
    maxAge: 5 * 60 * 1000,
  });
}

export function takePasskeyChallengeCookie(req: Request, res: Response): string | undefined {
  const id = req.cookies?.[PASSKEY_CHALLENGE_COOKIE];
  res.clearCookie(PASSKEY_CHALLENGE_COOKIE, { path: PASSKEY_COOKIE_PATH });
  return id;
}

// 新規登録の途中の状態（メールの確認コード・確認済みの印・パスキーの作成）。/api/auth/register* だけに送る
export const SIGNUP_COOKIE_PATH = '/api/auth/register';
export const SIGNUP_CODE_COOKIE = 'signup_code';
export const SIGNUP_EMAIL_COOKIE = 'signup_email';
export const SIGNUP_PASSKEY_CHALLENGE_COOKIE = 'signup_passkey_challenge';
export const SIGNUP_PASSKEY_COOKIE = 'signup_passkey';

export function setSignupCookie(res: Response, name: string, value: string, maxAge: number) {
  res.cookie(name, value, {
    ...cookieOptions(process.env.NODE_ENV === 'production'),
    path: SIGNUP_COOKIE_PATH,
    maxAge,
  });
}

export function clearSignupCookies(res: Response) {
  for (const name of [
    SIGNUP_CODE_COOKIE,
    SIGNUP_EMAIL_COOKIE,
    SIGNUP_PASSKEY_CHALLENGE_COOKIE,
    SIGNUP_PASSKEY_COOKIE,
  ]) {
    res.clearCookie(name, { path: SIGNUP_COOKIE_PATH });
  }
}
