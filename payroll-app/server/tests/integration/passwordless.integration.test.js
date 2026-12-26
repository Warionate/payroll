/**
 * パスワード無しのアカウント（パスキー・Authentik だけで入る）の結合テスト
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import express from 'express';
import cookieParser from 'cookie-parser';
import db from '../../src/db';
import authRouter from '../../src/routes/auth';
import usersRouter from '../../src/routes/users';
import { errorHandler } from '../../src/utils/errors';
import { hashPassword } from '../../src/utils/password';

const app = express();
app.use(express.json());
app.use(cookieParser());
app.use('/api/auth', authRouter);
app.use('/api/users', usersRouter);
app.use(errorHandler);

const cookieHeader = (res, prev = '') => {
  const jar = new Map(
    prev
      .split('; ')
      .filter(Boolean)
      .map((c) => c.split('=')),
  );
  for (const c of res.headers['set-cookie'] ?? []) {
    const [kv] = c.split(';');
    const [k, ...v] = kv.split('=');
    jar.set(k, v.join('='));
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
};

// パスキーを1本持っていることにする（WebAuthn の手順は passkey のテストで見ている）
const addPasskey = (userId) =>
  db
    .prepare(
      `INSERT INTO webauthn_credentials (id, user_id, public_key, counter, name, created_at)
       VALUES (?, ?, 'pk', 0, 'test', datetime('now'))`,
    )
    .run(`cred-${userId}-${Math.random()}`, userId);

const stale = (userId) =>
  db
    .prepare('UPDATE sessions SET authenticated_at = ? WHERE user_id = ?')
    .run(new Date(Date.now() - 60 * 60 * 1000).toISOString(), userId);

describe('Passwordless accounts', () => {
  const password = 'violet-Harbor-58-quill';
  const ids = [];
  let prevRp;
  let prevOrigin;

  beforeAll(() => {
    // パスワード無しで始められるのはパスキーが使える環境だけ
    prevRp = process.env.WEBAUTHN_RP_ID;
    prevOrigin = process.env.WEBAUTHN_ORIGIN;
    process.env.WEBAUTHN_RP_ID = 'localhost';
    process.env.WEBAUTHN_ORIGIN = 'http://localhost';
  });

  afterAll(() => {
    if (prevRp === undefined) delete process.env.WEBAUTHN_RP_ID;
    else process.env.WEBAUTHN_RP_ID = prevRp;
    if (prevOrigin === undefined) delete process.env.WEBAUTHN_ORIGIN;
    else process.env.WEBAUTHN_ORIGIN = prevOrigin;
    for (const id of ids) db.prepare('DELETE FROM users WHERE id = ?').run(id);
  });

  // パスワードでアカウントを作ってログインし、パスキーを持たせてパスワードを外す（パスワード無しの人を作る）
  const passwordlessUser = async (prefix, ip) => {
    const username = `${prefix}.${Date.now()}`;
    const uid = Number(
      db
        .prepare('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)')
        .run(username, await hashPassword(password), 'user').lastInsertRowid,
    );
    ids.push(uid);
    const login = await request(app)
      .post('/api/auth/login')
      .set('X-Forwarded-For', ip)
      .send({ username, password });
    const cookies = cookieHeader(login);
    addPasskey(uid);
    expect((await request(app).delete('/api/auth/password').set('Cookie', cookies)).status).toBe(
      200,
    );
    return { uid, username, cookies };
  };

  it('refuses to create a passwordless account without a passkey made during signup', async () => {
    const res = await request(app)
      .post('/api/auth/register')
      .set('X-Forwarded-For', '203.0.113.90')
      .send({ username: `nopk.${Date.now()}`, display_name: 'パスキーなし' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/パスキー/);
  });

  it('never lets a password in for a passwordless account', async () => {
    const { username, cookies } = await passwordlessUser('nopw', '203.0.113.91');
    const login = await request(app)
      .post('/api/auth/login')
      .set('X-Forwarded-For', '203.0.113.95')
      .send({ username, password });
    expect(login.status).toBe(401);
    const reauth = await request(app)
      .post('/api/auth/reauth')
      .set('Cookie', cookies)
      .send({ password });
    expect(reauth.status).toBe(400);
  });

  it('does not let a passwordless account register an authenticator app', async () => {
    const { cookies } = await passwordlessUser('nototp', '203.0.113.96');
    const res = await request(app).post('/api/auth/totp/setup').set('Cookie', cookies);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/パスワード/);
  });

  it('does not count an authenticator app as a way in for a passwordless account', async () => {
    process.env.ACCOUNT_SETUP_REQUIRED = 'on';
    try {
      const { uid, cookies } = await passwordlessUser('totponly', '203.0.113.94');
      // パスキーを外して、認証アプリだけにする（認証アプリはパスワードのあとでしか使わない）
      db.prepare('DELETE FROM webauthn_credentials WHERE user_id = ?').run(uid);
      db.prepare(
        "UPDATE users SET totp_secret = 'JBSWY3DPEHPK3PXP', totp_enabled_at = datetime('now') WHERE id = ?",
      ).run(uid);
      const me = await request(app).get('/api/auth/me').set('Cookie', cookies);
      expect(me.body.setup.mfa).toBe(true);
      addPasskey(uid);
      const after = await request(app).get('/api/auth/me').set('Cookie', cookies);
      expect(after.body.setup.mfa).toBe(false);
    } finally {
      delete process.env.ACCOUNT_SETUP_REQUIRED;
    }
  });

  it('removes a password only when a passkey is left, and keeps the last passkey', async () => {
    const username = `rm.${Date.now()}`;
    const uid = Number(
      db
        .prepare('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)')
        .run(username, await hashPassword(password), 'user').lastInsertRowid,
    );
    ids.push(uid);
    const login = await request(app)
      .post('/api/auth/login')
      .set('X-Forwarded-For', '203.0.113.92')
      .send({ username, password });
    expect(login.status).toBe(200);
    expect(login.body.user.hasPassword).toBe(true);
    const cookies = cookieHeader(login);

    // ほかに入る手段が無いうちは外せない
    const refused = await request(app).delete('/api/auth/password').set('Cookie', cookies);
    expect(refused.status).toBe(400);

    addPasskey(uid);
    const removed = await request(app).delete('/api/auth/password').set('Cookie', cookies);
    expect(removed.status).toBe(200);
    const me = await request(app).get('/api/auth/me').set('Cookie', cookies);
    expect(me.body.hasPassword).toBe(false);

    // 最後のパスキーは消せない（締め出されるため）
    const cred = db.prepare('SELECT id FROM webauthn_credentials WHERE user_id = ?').get(uid);
    const del = await request(app)
      .delete(`/api/auth/passkeys/${encodeURIComponent(cred.id)}`)
      .set('Cookie', cookies);
    expect(del.status).toBe(400);

    // 管理者の二段階リセットも、パスワードを付け直すまでは断る（全部外すと入れなくなる）
    const { userService } = await import('../../src/services/userService');
    expect(() => userService.resetMfa(uid, { id: -1, username: 'root', role: 'admin' })).toThrow(
      /パスワードの無いアカウント/,
    );

    // パスワードを付け直す。今のパスワードは無いので、直近の本人確認で代える
    stale(uid);
    const needsReauth = await request(app)
      .put(`/api/users/${uid}/password`)
      .set('Cookie', cookies)
      .send({ password: 'amber-Lantern-73-otter' });
    expect(needsReauth.status).toBe(403);
    expect(needsReauth.body.reauth).toBe(true);

    db.prepare('UPDATE sessions SET authenticated_at = ? WHERE user_id = ?').run(
      new Date().toISOString(),
      uid,
    );
    const set = await request(app)
      .put(`/api/users/${uid}/password`)
      .set('Cookie', cookies)
      .send({ password: 'amber-Lantern-73-otter' });
    expect(set.status).toBe(200);
    // 自分で設定したときは、今のログインは切れない
    const stillIn = await request(app).get('/api/auth/me').set('Cookie', cookies);
    expect(stillIn.status).toBe(200);
    expect(stillIn.body.hasPassword).toBe(true);
    const again = await request(app)
      .post('/api/auth/login')
      .set('X-Forwarded-For', '203.0.113.93')
      .send({ username, password: 'amber-Lantern-73-otter' });
    expect(again.status).toBe(200);
    expect(again.body.user.hasPassword).toBe(true);
  });
});
