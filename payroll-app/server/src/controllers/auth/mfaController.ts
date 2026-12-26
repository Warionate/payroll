/**
 * 認証アプリ（TOTP）・回復コード・記憶した端末
 */
import type { Request, Response } from 'express';
import { mfaService, MfaError } from '../../services/mfaService.js';
import { sessionRepository } from '../../repositories/sessionRepository.js';
import { recordSecurityEvent } from '../../utils/securityLog.js';
import { requestContext } from './shared.js';

export const mfaController = {
  mfaStatus(req: Request, res: Response) {
    res.json({
      ...mfaService.status(req.user!.id),
      setup: mfaService.setupStatusById(req.user!.id),
    });
  },

  totpSetup(req: Request, res: Response) {
    try {
      res.json(mfaService.beginTotp(req.user!.id));
    } catch (err) {
      if (err instanceof MfaError) {
        res.status(400).json({ error: err.message });
        return;
      }
      throw err;
    }
  },

  totpConfirm(req: Request, res: Response) {
    try {
      const recoveryCodes = mfaService.confirmTotp(
        req.user!.id,
        String(req.body?.code ?? ''),
        requestContext(req),
      );
      res.json({ recoveryCodes });
    } catch (err) {
      if (err instanceof MfaError) {
        res.status(400).json({ error: err.message });
        return;
      }
      throw err;
    }
  },

  totpDisable(req: Request, res: Response) {
    mfaService.disableTotp(req.user!.id, requestContext(req));
    res.json({ totp: false });
  },

  /** 「コードを求めない」と記憶した端末をすべて解除する */
  trustedDevicesClear(req: Request, res: Response) {
    sessionRepository.clearTrustedDevices(req.user!.id);
    recordSecurityEvent(req.user!.id, 'trusted_devices_cleared', requestContext(req));
    res.json({ trustedDevices: 0 });
  },

  recoveryCodesRegenerate(req: Request, res: Response) {
    if (!mfaService.status(req.user!.id).totp) {
      res.status(400).json({ error: '先に認証アプリを登録してください' });
      return;
    }
    res.json({
      recoveryCodes: mfaService.regenerateRecoveryCodes(req.user!.id, requestContext(req)),
    });
  },
};
