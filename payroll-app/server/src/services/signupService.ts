/**
 * Signup Service - 新規登録の途中で済ませる確認（メールアドレスのコード・パスキーの作成）
 *
 * アカウントを作る前に、メールアドレスの確認とパスキーの作成を済ませる。途中の状態は DB に持たず、
 * 署名つきのトークン（httpOnly Cookie）でブラウザに持たせる。アカウントは最後の「アカウントを作成」で、
 * 確認済みのメールアドレスとパスキーと一緒にまとめて保存する（中途半端なアカウントを作らない）。
 */
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import logger from '../utils/logger.js';
import { userRepository } from '../repositories/userRepository.js';
import { mailService } from './mailService.js';
import type { SignupPasskey } from './passkeyService.js';

const JWT_SECRET = process.env.JWT_SECRET;
const AUDIENCE = {
  code: 'signup-email-code',
  email: 'signup-email',
  passkeyChallenge: 'signup-passkey-challenge',
  passkey: 'signup-passkey',
} as const;

/** コードの有効期限 */
export const SIGNUP_CODE_TTL_MS = 10 * 60 * 1000;
/** 確認済み・作成済みの印の有効期限（登録を終えるまでの時間） */
export const SIGNUP_PROOF_TTL_MS = 60 * 60 * 1000;
/** パスキーの作成の途中（challenge の期限に合わせる） */
export const SIGNUP_CHALLENGE_TTL_MS = 5 * 60 * 1000;

const emailSchema = z.string().trim().toLowerCase().email().max(254);

export class SignupError extends Error {}

function sign(payload: object, audience: string, ttlMs: number): string {
  return jwt.sign(payload, JWT_SECRET!, {
    algorithm: 'HS256',
    audience,
    expiresIn: Math.floor(ttlMs / 1000),
  });
}

function read<T>(token: string | undefined, audience: string): T | null {
  if (!token) return null;
  try {
    return jwt.verify(token, JWT_SECRET!, { algorithms: ['HS256'], audience }) as T;
  } catch {
    return null;
  }
}

/** コードはトークンに平文で入れず、メールアドレスと結びつけたハッシュにする */
function codeHash(email: string, code: string): string {
  return crypto.createHmac('sha256', JWT_SECRET!).update(`${email}:${code}`).digest('hex');
}

export const signupService = {
  normalizeEmail(raw: string): string {
    const parsed = emailSchema.safeParse(raw);
    if (!parsed.success) throw new SignupError('メールアドレスの形式が正しくありません');
    return parsed.data;
  },

  /**
   * 確認コードをメールで送り、照合用のトークンを返す。
   * 既に使われているアドレスでも同じ応答にする（使われているかを探られないように）。
   * その場合はコードの代わりに「登録済みです」のお知らせを送る
   */
  async sendEmailCode(rawEmail: string): Promise<{ token: string; email: string }> {
    const email = signupService.normalizeEmail(rawEmail);
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    const token = sign({ email, h: codeHash(email, code) }, AUDIENCE.code, SIGNUP_CODE_TTL_MS);

    if (userRepository.findByEmail(email) || userRepository.usernameTakenAsEmail(email)) {
      logger.warn('Signup email code requested for an address in use');
      await mailService.send(
        email,
        '【Payroll】このメールアドレスは登録済みです',
        [
          'Payroll の新規登録で、このメールアドレスが入力されました。',
          'このアドレスは既にアカウントに登録されているため、新しいアカウントには使えません。',
          '',
          'ご自身のアカウントにログインするか、ログイン画面の「パスワードを忘れた方」をお使いください。',
          '心当たりがない場合は、このメールを破棄してください。',
        ].join('\n'),
      );
      return { token, email };
    }

    await mailService.send(
      email,
      '【Payroll】確認コード',
      [
        `確認コード: ${code}`,
        '',
        'Payroll の新規登録の画面に、10 分以内にこのコードを入力してください。',
        '心当たりがない場合は、このメールを破棄してください。',
      ].join('\n'),
    );
    return { token, email };
  },

  /** コードを確かめ、「確認済み」の印を返す。合わなければ SignupError */
  verifyEmailCode(
    codeToken: string | undefined,
    rawCode: string,
  ): { token: string; email: string } {
    const pending = read<{ email: string; h: string }>(codeToken, AUDIENCE.code);
    if (!pending) {
      throw new SignupError('コードの有効期限が切れました。もう一度コードを送ってください');
    }
    const code = rawCode.replace(/\s/g, '');
    const expected = Buffer.from(pending.h, 'hex');
    const actual = Buffer.from(codeHash(pending.email, code), 'hex');
    if (!/^\d{6}$/.test(code) || !crypto.timingSafeEqual(expected, actual)) {
      throw new SignupError('コードが違います');
    }
    return {
      token: sign({ email: pending.email }, AUDIENCE.email, SIGNUP_PROOF_TTL_MS),
      email: pending.email,
    };
  },

  /** 確認済みの印から、確認したメールアドレスを取り出す。無ければ null */
  verifiedEmail(token: string | undefined): string | null {
    return read<{ email: string }>(token, AUDIENCE.email)?.email ?? null;
  },

  /** パスキーの作成の途中（challenge の ID・利用者 ID・ユーザー ID）を持たせるトークン */
  passkeyChallengeToken(challengeId: string, handle: string, username: string): string {
    return sign(
      { cid: challengeId, handle, username },
      AUDIENCE.passkeyChallenge,
      SIGNUP_CHALLENGE_TTL_MS,
    );
  },

  readPasskeyChallenge(
    token: string | undefined,
  ): { cid: string; handle: string; username: string } | null {
    return read(token, AUDIENCE.passkeyChallenge);
  },

  /** 確かめたパスキーを、アカウントを作るまで持たせるトークン */
  passkeyToken(passkey: SignupPasskey): string {
    return sign({ p: passkey }, AUDIENCE.passkey, SIGNUP_PROOF_TTL_MS);
  },

  readPasskey(token: string | undefined): SignupPasskey | null {
    return read<{ p: SignupPasskey }>(token, AUDIENCE.passkey)?.p ?? null;
  },
};
