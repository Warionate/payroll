import { useEffect, useState } from 'react';
import { Fingerprint, KeyRound } from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import { OIDC_LOGIN_URL, type SecondFactorMethod } from '../../api/auth';
import LostFactorHelp from './LostFactorHelp';

const inputClass =
  'appearance-none border rounded-lg w-full py-2.5 px-3 text-gray-700 leading-tight focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent';

// 残りがこれを切ったら、残り時間を目立たせる
const WARN_MS = 60 * 1000;

function formatRemaining(ms: number) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * ログインの二段階目（パスワードのあと、または二段階なしの Authentik のあと）。
 * 目印（mfa_pending）は 5 分で切れるので、残り時間を出し、切れたら onExpired で最初の入力に戻す
 */
export default function LoginSecondStep({
  methods,
  expiresAt,
  passkeyEnabled,
  notice,
  onSuccess,
  onExpired,
  onBack,
}: {
  methods: SecondFactorMethod[];
  expiresAt: number;
  passkeyEnabled: boolean;
  /** 画面の上に出す案内（Authentik で二段階認証が使われていなかった等） */
  notice?: string;
  onSuccess: () => void;
  onExpired: () => void;
  onBack: () => void;
}) {
  const { loginTotp, loginSecondPasskey } = useAuth();
  const [totpCode, setTotpCode] = useState('');
  // 共用 PC で使われることもあるので、最初はオフ
  const [rememberDevice, setRememberDevice] = useState(false);
  const [error, setError] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const remaining = expiresAt - now;
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  useEffect(() => {
    if (remaining <= 0) onExpired();
  }, [remaining, onExpired]);

  const hasPasskey = methods.includes('passkey') && passkeyEnabled;
  const hasTotp = methods.includes('totp');
  const hasOidc = methods.includes('oidc');

  const handleResult = (result: {
    success: boolean;
    error?: string;
    cancelled?: boolean;
    expired?: boolean;
  }) => {
    if (result.success) {
      onSuccess();
      return;
    }
    if (result.expired) {
      onExpired();
      return;
    }
    if (!result.cancelled) setError(result.error ?? '');
  };

  const handleTotpSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError('');
    setIsLoading(true);
    try {
      handleResult(await loginTotp(totpCode, rememberDevice));
    } finally {
      setIsLoading(false);
    }
  };

  const handlePasskey = async () => {
    setError('');
    setIsLoading(true);
    try {
      handleResult(await loginSecondPasskey(rememberDevice));
    } finally {
      setIsLoading(false);
    }
  };

  const secondaryButton = 'border border-gray-300 hover:bg-gray-50 text-gray-700';
  const primaryButton = 'bg-blue-600 hover:bg-blue-700 text-white';

  return (
    <>
      <div className="flex items-baseline justify-between mb-2">
        <h2 className="text-lg font-bold text-gray-800">本人確認</h2>
        <span
          className={`text-xs tabular-nums ${remaining <= WARN_MS ? 'text-red-600 font-bold' : 'text-gray-400'}`}
          aria-live={remaining <= WARN_MS ? 'polite' : 'off'}
        >
          残り {formatRemaining(remaining)}
        </span>
      </div>
      <p className="text-sm text-gray-600 mb-4">
        {notice ?? 'パスワードを確認しました。登録している方法で、もう一段階確認してください。'}
      </p>
      {error && (
        <div className="bg-red-50 border border-red-200 text-red-600 px-4 py-3 rounded-lg mb-4 text-sm font-bold">
          {error}
        </div>
      )}
      <div className="space-y-4">
        {hasPasskey && (
          <button
            type="button"
            onClick={handlePasskey}
            disabled={isLoading}
            className={`w-full flex items-center justify-center gap-2 font-bold py-3 rounded-lg disabled:opacity-50 ${primaryButton}`}
          >
            <Fingerprint size={20} />
            パスキーで確認
          </button>
        )}
        {hasOidc && (
          <a
            href={OIDC_LOGIN_URL}
            className={`w-full flex items-center justify-center gap-2 font-bold py-3 rounded-lg transition-colors ${
              hasPasskey ? secondaryButton : primaryButton
            }`}
          >
            <KeyRound size={20} />
            Authentik で続ける
          </a>
        )}
        {hasTotp && (
          <>
            {(hasPasskey || hasOidc) && (
              <div className="flex items-center gap-3 text-xs text-gray-400">
                <span className="flex-1 border-t" />
                または認証アプリのコード
                <span className="flex-1 border-t" />
              </div>
            )}
            <form onSubmit={handleTotpSubmit} className="space-y-4">
              <input
                className={`${inputClass} text-center text-2xl font-mono tracking-[0.3em]`}
                id="totp-code"
                aria-label="認証コード"
                inputMode="text"
                autoComplete="one-time-code"
                autoCapitalize="none"
                autoFocus={!hasPasskey}
                maxLength={9}
                placeholder="123456"
                value={totpCode}
                onChange={(e) => setTotpCode(e.target.value.trim())}
                required
              />
              <p className="text-xs text-gray-500">
                スマートフォンが手元にないときは、回復コード（xxxx-xxxx）も使えます。
              </p>
              <button
                type="submit"
                disabled={isLoading || totpCode.length < 6}
                className={`w-full font-bold py-2.5 rounded-lg disabled:opacity-50 ${
                  hasPasskey || hasOidc ? secondaryButton : primaryButton
                }`}
              >
                コードでログイン
              </button>
            </form>
          </>
        )}
        {/* パスキーでもコードでも効く。Authentik は向こうの画面に移るので対象外 */}
        {(hasPasskey || hasTotp) && (
          <label className="flex items-start gap-2 text-sm text-gray-600 cursor-pointer">
            <input
              type="checkbox"
              checked={rememberDevice}
              onChange={(e) => setRememberDevice(e.target.checked)}
              className="mt-0.5 w-4 h-4"
            />
            <span>
              この端末では 30 日間、二段階目を求めない
              <span className="block text-xs text-gray-400">
                共用の端末ではチェックしないでください
              </span>
            </span>
          </label>
        )}
        <button
          type="button"
          onClick={onBack}
          className="w-full text-sm text-gray-500 hover:text-gray-700"
        >
          戻る
        </button>
      </div>
      <div className="mt-4">
        <LostFactorHelp variant={hasTotp ? 'totp' : 'passkey'} />
      </div>
    </>
  );
}
