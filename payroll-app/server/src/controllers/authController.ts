/**
 * Auth Controller - 認証まわりの HTTP の入口をまとめて出す。
 * 中身は方式ごとに controllers/auth/ に分けてある（ルートはこの 1 つの名前で参照する）
 */
import { sessionController } from './auth/sessionController.js';
import { signupController } from './auth/signupController.js';
import { oidcController } from './auth/oidcController.js';
import { passkeyController } from './auth/passkeyController.js';
import { emailController } from './auth/emailController.js';
import { accountController } from './auth/accountController.js';
import { mfaController } from './auth/mfaController.js';

export const authController = {
  ...sessionController,
  ...signupController,
  ...oidcController,
  ...passkeyController,
  ...emailController,
  ...accountController,
  ...mfaController,
};
