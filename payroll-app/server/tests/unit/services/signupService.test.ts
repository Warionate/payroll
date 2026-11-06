import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockSend, mockUserRepository } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  mockUserRepository: {
    findByEmail: vi.fn(),
    usernameTakenAsEmail: vi.fn(),
  },
}));

vi.mock('../../../src/utils/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../../src/services/mailService.js', () => ({
  mailService: { send: mockSend },
}));
vi.mock('../../../src/repositories/userRepository.js', () => ({
  userRepository: mockUserRepository,
}));

import { signupService, SignupError } from '../../../src/services/signupService.js';

/** 送ったメールの本文から確認コードを取り出す */
const sentCode = () => {
  const body = mockSend.mock.calls.at(-1)![2] as string;
  return body.match(/確認コード: (\d{6})/)?.[1];
};

describe('signupService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUserRepository.findByEmail.mockReturnValue(undefined);
    mockUserRepository.usernameTakenAsEmail.mockReturnValue(false);
  });

  it('sends a 6-digit code and marks the address as verified when it matches', async () => {
    const { token, email } = await signupService.sendEmailCode('  New@Example.com ');
    expect(email).toBe('new@example.com');
    const code = sentCode();
    expect(code).toMatch(/^\d{6}$/);
    // トークンにコードを平文で入れない
    expect(Buffer.from(token.split('.')[1], 'base64url').toString()).not.toContain(code);

    const proof = signupService.verifyEmailCode(token, code!);
    expect(proof.email).toBe('new@example.com');
    expect(signupService.verifiedEmail(proof.token)).toBe('new@example.com');
  });

  it('refuses a wrong code, a malformed code and a missing token', async () => {
    const { token } = await signupService.sendEmailCode('a@example.com');
    const code = sentCode()!;
    const wrong = code === '000000' ? '111111' : '000000';
    expect(() => signupService.verifyEmailCode(token, wrong)).toThrow(SignupError);
    expect(() => signupService.verifyEmailCode(token, 'abcdef')).toThrow(SignupError);
    expect(() => signupService.verifyEmailCode(undefined, code)).toThrow(/有効期限/);
  });

  it('does not reveal that an address is in use, and sends no code to it', async () => {
    mockUserRepository.findByEmail.mockReturnValue({ id: 1 });
    const res = await signupService.sendEmailCode('taken@example.com');
    expect(res.email).toBe('taken@example.com');
    expect(mockSend).toHaveBeenCalledOnce();
    expect(mockSend.mock.calls[0][1]).toMatch(/登録済み/);
    expect(sentCode()).toBeUndefined();
  });

  it('does not accept one proof as another kind of proof', async () => {
    const { token } = await signupService.sendEmailCode('b@example.com');
    // コードのトークンは確認済みの印として使えない
    expect(signupService.verifiedEmail(token)).toBeNull();
    expect(signupService.readPasskey(token)).toBeNull();
  });
});
