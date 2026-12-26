/**
 * 新規登録・パスワードを外す・カレンダーのトークン
 */
import crypto from 'node:crypto';
import logger from '../../utils/logger.js';
import db from '../../db.js';
import { encrypt } from '../../utils/crypto.js';
import { notifyNewUserRegistration } from '../../utils/discord.js';
import { userRepository, hasPassword, NO_PASSWORD } from '../../repositories/userRepository.js';
import { rateRepository } from '../../repositories/rateRepository.js';
import { hashPassword } from '../../utils/password.js';
import { recordSecurityEvent, type RequestContext } from '../../utils/securityLog.js';
import { isPwnedPassword, PWNED_PASSWORD_MESSAGE } from '../../utils/pwnedPasswords.js';
import { AuthenticationError, ValidationError } from '../../utils/errors.js';
import { mfaService } from '../mfaService.js';
import { passkeyService, type SignupPasskey } from '../passkeyService.js';
import { mfaRepository } from '../../repositories/mfaRepository.js';
import type { AuthUser } from '../../types/auth.js';
import { authSessions } from './sessions.js';

// 新規登録した人が最初の設定（メールの確認・二段階認証）を済ませる期限。過ぎたらアカウントごと消す
export const SETUP_DEADLINE_MS = 7 * 24 * 60 * 60 * 1000;

export const authAccount = {
  /** 新しいパスワードが漏洩済みなら ValidationError */
  async assertNotPwned(password: string): Promise<void> {
    if (await isPwnedPassword(password)) {
      throw new ValidationError(PWNED_PASSWORD_MESSAGE, { field: 'password' });
    }
  },

  /**
   * パスワードを外す（パスキーか Authentik だけで入るようにする）。ほかのログイン手段が無ければ断る。
   * 失くしたときは「パスワードを忘れた方」（メール）か管理者がパスワードを付け直す。
   * 付け直しても二段階目は残るので、メールだけでは入れない
   */
  removePassword(userId: number, ctx: RequestContext = {}): void {
    const user = userRepository.findById(userId);
    if (!user) throw new AuthenticationError('ログインし直してください');
    if (!hasPassword(user)) return;
    if (!user.oidc_sub && mfaRepository.countPasskeys(userId) === 0) {
      throw new ValidationError(
        'パスワードを外すには、先にパスキーを登録するか Authentik と連携してください',
      );
    }
    userRepository.updatePassword(userId, NO_PASSWORD);
    recordSecurityEvent(userId, 'password_removed', ctx);
    logger.info(`Password removed: user #${userId}`);
  },

  /**
   * Register a new user with optional initial rates
   */
  async register(
    username: string,
    // 省くとパスワード無しのアカウントになる（登録の途中で作ったパスキー extras.passkey が要る）
    password: string | undefined,
    rates?: {
      start_date: string;
      wage_1_student: string | number;
      wage_2_students: string | number;
      wage_3_students: string | number;
      wage_4_students: string | number;
      hourly_wage: string | number;
      allowance_day: string | number;
      allowance_gap: string | number;
    },
    ctx: RequestContext = {},
    displayName?: string,
    // 登録の途中で済ませたもの。アカウントと一緒にまとめて保存する
    extras: {
      verifiedEmail?: string | null;
      passkey?: SignupPasskey | null;
      passkeyName?: string;
    } = {},
  ): Promise<{ user: AuthUser; token: string; refreshToken: string }> {
    let hash = NO_PASSWORD;
    if (password) {
      await authAccount.assertNotPwned(password);
      hash = await hashPassword(password);
    }
    const calendarToken = crypto.randomBytes(32).toString('hex');

    const registerTransaction = db.transaction(() => {
      const userId = userRepository.create(username, hash, calendarToken, displayName || username);
      if (extras.verifiedEmail) userRepository.setEmail(Number(userId), extras.verifiedEmail);
      if (extras.passkey) {
        passkeyService.saveSignupPasskey(Number(userId), extras.passkey, extras.passkeyName ?? '');
      }

      if (rates) {
        const {
          start_date,
          wage_1_student,
          wage_2_students,
          wage_3_students,
          wage_4_students,
          hourly_wage,
          allowance_day,
          allowance_gap,
        } = rates;

        const requiredFields = [
          start_date,
          wage_1_student,
          wage_2_students,
          wage_3_students,
          wage_4_students,
          hourly_wage,
          allowance_day,
          allowance_gap,
        ];
        if (
          requiredFields.some(
            (value: unknown) => value === undefined || value === null || value === '',
          )
        ) {
          throw new Error('Incomplete rate data provided.');
        }

        rateRepository.create(
          userId,
          start_date,
          encrypt(wage_1_student),
          encrypt(wage_2_students),
          encrypt(wage_3_students),
          encrypt(wage_4_students),
          encrypt(hourly_wage),
          encrypt(allowance_day),
          encrypt(allowance_gap),
        );
      }

      return userId;
    });

    const userId = registerTransaction();
    // 強制しない環境（テスト等）では期限を付けない
    if (mfaService.enforced()) {
      userRepository.setSetupDeadline(
        Number(userId),
        new Date(Date.now() + SETUP_DEADLINE_MS).toISOString(),
      );
    }
    logger.info(`New user registered: ${username}`);
    notifyNewUserRegistration(username, userId);

    const numericId = typeof userId === 'bigint' ? Number(userId) : userId;
    const authUser: AuthUser = { id: numericId, username, role: 'user' };
    return { user: authUser, ...authSessions.startSession(authUser, 'register', ctx) };
  },

  /**
   * Get or create calendar token for user
   */
  getOrCreateCalendarToken(userId: number): string {
    const existing = userRepository.getCalendarToken(userId);
    if (existing) return existing;

    const token = crypto.randomBytes(32).toString('hex');
    userRepository.updateCalendarToken(userId, token);
    return token;
  },

  /**
   * Reset calendar token
   */
  resetCalendarToken(userId: number): string {
    const token = crypto.randomBytes(32).toString('hex');
    userRepository.updateCalendarToken(userId, token);
    return token;
  },
};
