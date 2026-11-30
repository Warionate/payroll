/**
 * トークン（アクセス・リフレッシュ・二段階目の目印）の発行と検証
 */
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import logger from '../../utils/logger.js';
import {
  refreshTokenRepository,
  type RefreshTokenRow,
} from '../../repositories/refreshTokenRepository.js';
import { AuthenticationError, ErrorCodes } from '../../utils/errors.js';

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET.length < 32) {
  logger.error('FATAL: JWT_SECRET must be set in .env and be at least 32 characters');
  process.exit(1);
}

// パスワードが合ったあと、認証アプリのコードを待つ間の目印（Cookie に入れる署名付きトークン）
const MFA_PENDING_AUDIENCE = 'mfa-pending';
const MFA_PENDING_TTL = '5m';
export const MFA_PENDING_MS = 5 * 60 * 1000;

/**
 * Refresh tokens are stored as SHA-256 hashes so a DB leak does not expose
 * usable session tokens. Lookups fall back to the raw value for rows written
 * before this change (those rotate to hashed rows on first refresh).
 */
function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function findStoredToken(token: string): RefreshTokenRow | undefined {
  return (
    refreshTokenRepository.findByToken(hashToken(token)) ??
    refreshTokenRepository.findByToken(token)
  );
}

export const authTokens = {
  /** パスワードが合ったあとの目印（mfa_pending）から利用者を取り出す。期限切れ・偽物なら 401 */
  pendingUserId(pendingToken: string | undefined): number {
    try {
      const payload = jwt.verify(pendingToken ?? '', JWT_SECRET!, {
        algorithms: ['HS256'],
        audience: MFA_PENDING_AUDIENCE,
      }) as { uid: number };
      return payload.uid;
    } catch {
      throw new AuthenticationError(
        'もう一度ユーザー名とパスワードから入力してください',
        ErrorCodes.AUTH_MFA_PENDING_EXPIRED,
      );
    }
  },

  /** パスワード（または二段階なしの Authentik）のあとの目印を作る。5 分だけ有効 */
  issueMfaPending(userId: number): string {
    return jwt.sign({ uid: userId }, JWT_SECRET!, {
      algorithm: 'HS256',
      audience: MFA_PENDING_AUDIENCE,
      expiresIn: MFA_PENDING_TTL,
    });
  },

  /**
   * Generate JWT access token (15 min)
   */
  generateToken(user: { id: number; username: string; role: string }, sessionId: string): string {
    return jwt.sign(
      { id: user.id, username: user.username, role: user.role, sid: sessionId },
      JWT_SECRET!,
      {
        algorithm: 'HS256',
        expiresIn: '15m',
      },
    );
  },

  /**
   * Generate refresh token. 期限はログイン（sessions）の期限と同じ
   */
  generateRefreshToken(userId: number, sessionId: string, expiresAt: string): string {
    const token = crypto.randomBytes(64).toString('hex');
    // Only the hash is persisted; the raw token goes to the client cookie.
    refreshTokenRepository.create(hashToken(token), userId, expiresAt, sessionId);
    return token;
  },
};
