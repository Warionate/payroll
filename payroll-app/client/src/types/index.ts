/**
 * Client type definitions.
 *
 * Shared types are re-exported from @payroll/shared so that existing
 * consumer imports (`from '../types'`) continue to work unchanged.
 * Client-only types are defined below.
 */

// Re-export all shared types
export type {
  User,
  UserRole,
  Rate,
  RateInput,
  RateWageFields,
  WorkLog,
  WorkLogWithAmount,
  AllowanceLog,
  LogWithAmount,
  CreateWorkLogInput,
  WorkType,
  WorkLogStatus,
  SchedulePattern,
  ScheduleSlot,
  PatternAssignment,
  FixedShift,
  ChatRoom,
  ChatMember,
  ChatMessage,
  Broadcast,
  BroadcastCategory,
  ScheduleEvent,
  CreateScheduleEventInput,
  ScheduleEventType,
  SalaryAdjustment,
  SalaryResult,
  AdjustmentType,
  CalendarToken,
  PushSubscriptionData,
  ApiResponse,
  ApiError,
} from '@payroll/shared';

// Import shared types for use in client-only definitions
import type { User, RateInput } from '@payroll/shared';

// --- Client-only types ---

// --- User & Auth ---
export interface AuthContextType {
  user: User | null;
  loading: boolean;
  maintenance: boolean;
  /** 認証アプリを登録している人は mfaRequired: true が返る。続けて loginTotp を呼ぶ */
  login: (
    username: string,
    password: string,
  ) => Promise<{
    success: boolean;
    error?: string;
    mfaRequired?: boolean;
    /** 二段階目に使える手段（totp・passkey・oidc） */
    methods?: ('totp' | 'passkey' | 'oidc')[];
    /** 二段階目の期限（ミリ秒の時刻） */
    expiresAt?: number;
  }>;
  /**
   * ログインの二段階目をパスキーで。取り消されたときは cancelled: true。
   * 二段階目の期限が切れていたときは expired: true（最初の入力からやり直す）
   */
  loginSecondPasskey: (
    remember?: boolean,
  ) => Promise<{ success: boolean; error?: string; cancelled?: boolean; expired?: boolean }>;
  /** ログインの二段階目（認証アプリのコード・回復コード）。期限切れは expired: true */
  loginTotp: (
    code: string,
    remember?: boolean,
  ) => Promise<{ success: boolean; error?: string; expired?: boolean }>;
  /** /me を取り直す（最初の設定を進めたあとなど） */
  refreshUser: () => Promise<void>;
  /**
   * パスキーでログインする（ユーザー名は不要）。取り消されたときは cancelled: true。
   * autofill: true は ID 欄の入力候補にパスキーを出す待ち受け（conditional UI）
   */
  loginWithPasskey: (opts?: {
    autofill?: boolean;
  }) => Promise<{ success: boolean; error?: string; cancelled?: boolean }>;
  logout: () => Promise<void>;
  register: (
    username: string,
    /** 省くとパスワード無しのアカウント（続けてパスキーを作る） */
    password: string | undefined,
    rates: RateInput,
    email?: string,
    displayName?: string,
    passkeyName?: string,
  ) => Promise<{
    success: boolean;
    error?: string;
    details?: string;
  }>;
  updateUser: (updates: Partial<User>) => void;
}

// --- Push Notifications (client-specific alias) ---
export type { PushSubscriptionData as PushSubscription } from '@payroll/shared';

// --- Confirm Modal ---
export interface ConfirmOptions {
  title?: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  isDestructive?: boolean;
  showCancel?: boolean;
}

export type ConfirmFunction = (options: ConfirmOptions) => Promise<boolean>;

// --- Link Parse ---
export interface LinkPart {
  type: 'text' | 'link' | 'image' | 'file';
  content: string;
  filename?: string;
  expiresAt?: Date | null;
  isExpired?: boolean;
}
