/**
 * Authentik の管理者グループと role の同期
 */
import logger from '../../utils/logger.js';
import { userRepository } from '../../repositories/userRepository.js';
import { authentikService } from '../authentikService.js';
import { recordSecurityEvent } from '../../utils/securityLog.js';
import { alertAdminGranted } from '../../utils/securityAlerts.js';

export const authRoles = {
  /**
   * Authentik の管理者グループを見て DB の role を合わせる。返り値は合わせた後の role。
   */
  async syncRoleFromAuthentik(user: {
    id: number;
    username: string;
    role: 'user' | 'admin';
    oidc_sub: string | null;
  }): Promise<'user' | 'admin'> {
    if (!user.oidc_sub) return user.role;
    const admin = await authentikService.isAdmin(user.oidc_sub);
    if (admin === null) return user.role;
    return authRoles.applyRole(user, admin ? 'admin' : 'user');
  },

  /** Authentik 側の判定を DB に反映する。メイン管理者（admin）の role は変えない */
  applyRole(
    user: { id: number; username: string; role: 'user' | 'admin' },
    role: 'user' | 'admin',
  ): 'user' | 'admin' {
    if (user.role === role) return role;
    if (user.username === 'admin') {
      logger.warn('Authentik says role differs for main admin; not changing', { role });
      return user.role;
    }
    userRepository.updateRole(user.id, role);
    recordSecurityEvent(user.id, 'role_changed', {}, `${user.role} -> ${role} (Authentik)`);
    if (role === 'admin') alertAdminGranted(user, 'Authentik の管理者グループ');
    logger.info(`Role synced from Authentik: ${user.username} ${user.role} -> ${role}`);
    return role;
  },
};
