/**
 * Auth Service - 認証まわりの処理をまとめて出す。
 * 中身は役割ごとに services/auth/ に分けてある（呼び出し側はこの 1 つの名前で使う）
 */
import { authTokens } from './auth/tokens.js';
import { authSessions } from './auth/sessions.js';
import { sessionManagement } from './auth/sessionManagement.js';
import { authRoles } from './auth/roles.js';
import { loginFlow } from './auth/login.js';
import { oidcAuth } from './auth/oidcAuth.js';
import { authAccount } from './auth/account.js';

export { MFA_PENDING_MS } from './auth/tokens.js';
export { MFA_TRUST_MS, type SessionMethod } from './auth/sessions.js';
export { SETUP_DEADLINE_MS } from './auth/account.js';

export const authService = {
  ...authTokens,
  ...authSessions,
  ...sessionManagement,
  ...authRoles,
  ...loginFlow,
  ...oidcAuth,
  ...authAccount,
};
