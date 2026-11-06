import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useLocation, Link } from 'react-router';
import { Eye, EyeOff, Fingerprint, KeyRound } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { authApi, OIDC_LOGIN_URL, type LoginConfig, type SecondFactorMethod } from '../api/auth';
import AuthShell from '../components/auth/AuthShell';
import LoginSecondStep from '../components/auth/LoginSecondStep';

// Authentik から戻ってきたときの失敗理由（サーバが /login?oidc_error=... で返す）
const OIDC_ERRORS: Record<string, string> = {
  not_linked:
    'この Authentik アカウントは、まだどのアカウントとも連携されていません。パスワードでログインすると、続けて連携の画面に進みます。',
  denied: 'Authentik で、このアプリへのアクセスが許可されていません。',
  failed: 'Authentik でのログインに失敗しました。もう一度お試しください。',
};

const EXPIRED_MESSAGE = '時間が経ったため、もう一度ユーザーIDとパスワードから入力してください';

const inputClass =
  'appearance-none border rounded-lg w-full py-2.5 px-3 text-gray-700 leading-tight focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent';

// 入口の有無は前回の値を先に使い、ボタンが後から現れて画面がずれないようにする
const CONFIG_CACHE_KEY = 'payroll.loginConfig';
const NO_CONFIG: LoginConfig = { oidc: false, passkey: false, email: false };

function cachedConfig(): LoginConfig {
  try {
    const raw = localStorage.getItem(CONFIG_CACHE_KEY);
    return raw ? { ...NO_CONFIG, ...JSON.parse(raw) } : NO_CONFIG;
  } catch {
    return NO_CONFIG;
  }
}

const webauthnAvailable = () => typeof window.PublicKeyCredential === 'function';

interface PendingSecondStep {
  methods: SecondFactorMethod[];
  expiresAt: number;
  notice?: string;
}

function Login() {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  // 二つ目の手段を持つ人は、パスワードのあとに二段階目（パスキー・認証アプリのコード・Authentik）に進む
  const [pending, setPending] = useState<PendingSecondStep | null>(null);
  const [initialOidcError] = useState(() =>
    new URLSearchParams(window.location.search).get('oidc_error'),
  );
  const [error, setError] = useState(() =>
    initialOidcError ? (OIDC_ERRORS[initialOidcError] ?? OIDC_ERRORS.failed) : '',
  );
  // Authentik が未連携だった人は、ログインのあとそのまま連携に進める
  const linkAfterLogin = initialOidcError === 'not_linked';
  const [config, setConfig] = useState<LoginConfig>(cachedConfig);
  const [isLoading, setIsLoading] = useState(false);

  const { login, loginWithPasskey } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  const passkeyEnabled = config.passkey && webauthnAvailable();

  const fromPath = location.state?.from?.pathname || '/';
  const fromSearch = location.state?.from?.search || '';
  const fromHash = location.state?.from?.hash || '';
  const from = `${fromPath}${fromSearch}${fromHash}`;

  const finishLogin = useCallback(async () => {
    if (linkAfterLogin) {
      try {
        const { url } = await authApi.oidcLinkStart();
        window.location.assign(url);
        return;
      } catch {
        // 連携を始められなくてもログインはできている。設定画面から連携し直せる
      }
    }
    navigate(from, { replace: true });
  }, [linkAfterLogin, navigate, from]);

  // 失敗理由・二段階目への差し戻しの印は、読んだら URL から消す（再読み込みで同じ表示を繰り返さない）
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.has('oidc_error') || params.has('second')) {
      window.history.replaceState(null, '', '/login');
    }
    // Authentik でパスワードだけだった人は、二段階目の画面に回されて戻ってくる（/login?second=1）
    if (params.get('second') !== '1') return;
    authApi
      .loginPending()
      .then((r) => {
        if (!r.methods.length) {
          setError('もう一度ログインしてください');
          return;
        }
        setPending({
          methods: r.methods,
          expiresAt: r.expiresAt,
          notice:
            'Authentik では二段階認証が使われていませんでした。こちらでもう一段階確認してください。',
        });
      })
      .catch(() => setError('もう一度ログインしてください'));
  }, []);

  useEffect(() => {
    authApi
      .loginConfig()
      .then((c) => {
        setConfig(c);
        try {
          localStorage.setItem(CONFIG_CACHE_KEY, JSON.stringify(c));
        } catch {
          // 保存できない環境（プライベートブラウズ等）では毎回取りに行くだけ
        }
      })
      .catch(() => setConfig(NO_CONFIG));
  }, []);

  // ID 欄の入力候補にパスキーを出す（conditional UI）。選ばれたらそのままログインする。
  // ボタンでのパスキーログインが始まると、ライブラリがこの待ち受けを打ち切る（AbortError → cancelled）
  useEffect(() => {
    if (!passkeyEnabled || pending) return;
    let active = true;
    (async () => {
      try {
        if (!(await window.PublicKeyCredential.isConditionalMediationAvailable?.())) return;
      } catch {
        return;
      }
      if (!active) return;
      const result = await loginWithPasskey({ autofill: true });
      if (!active) return;
      if (result.success) await finishLogin();
      else if (!result.cancelled && result.error) setError(result.error);
    })();
    return () => {
      active = false;
    };
    // loginWithPasskey は描画ごとに作り直されるので含めない（待ち受けを張り直さないため）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [passkeyEnabled, pending, finishLogin]);

  const handlePasskeyLogin = async () => {
    setError('');
    setIsLoading(true);
    const result = await loginWithPasskey();
    if (result.success) {
      await finishLogin();
      return;
    }
    setIsLoading(false);
    if (!result.cancelled) setError(result.error ?? '');
  };

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError('');
    setIsLoading(true);
    try {
      const result = await login(username, password);
      if (result.success) {
        await finishLogin();
      } else if (result.mfaRequired) {
        setPending({
          methods: result.methods ?? ['totp'],
          // 期限を返さないサーバ（反映の途中）では、サーバ側の 5 分に合わせる
          expiresAt: result.expiresAt ?? Date.now() + 5 * 60 * 1000,
        });
      } else {
        setError(result.error ?? '');
      }
    } finally {
      setIsLoading(false);
    }
  };

  const handleExpired = useCallback(() => {
    setPending(null);
    setPassword('');
    setError(EXPIRED_MESSAGE);
  }, []);

  if (pending) {
    return (
      <AuthShell mode="login">
        <LoginSecondStep
          methods={pending.methods}
          expiresAt={pending.expiresAt}
          passkeyEnabled={passkeyEnabled}
          notice={pending.notice}
          onSuccess={finishLogin}
          onExpired={handleExpired}
          onBack={() => {
            setPending(null);
            setError('');
          }}
        />
      </AuthShell>
    );
  }

  return (
    <AuthShell mode="login">
      {error && (
        <div className="bg-red-50 border border-red-200 text-red-600 px-4 py-3 rounded-lg mb-4 text-sm font-bold">
          {error}
        </div>
      )}
      {/* パスキーを主役にする（登録時もおすすめしている）。ID とパスワードはその下の控え */}
      {passkeyEnabled && (
        <>
          <button
            type="button"
            onClick={handlePasskeyLogin}
            disabled={isLoading}
            className="w-full flex items-center justify-center gap-2 bg-blue-600 hover:bg-blue-700 text-white font-bold py-3 px-4 rounded-lg transition-colors shadow-md disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Fingerprint size={20} />
            パスキーでログイン
          </button>
          <p className="text-xs text-gray-500 text-center mt-2">
            指紋・顔認証・端末の PIN で。ユーザーID もパスワードも要りません
          </p>
          <div className="flex items-center gap-3 text-xs text-gray-400 my-5">
            <span className="flex-1 border-t" />
            またはユーザーIDとパスワードで
            <span className="flex-1 border-t" />
          </div>
        </>
      )}
      <form onSubmit={handleSubmit} className="space-y-3">
        <div>
          <label className="block text-gray-600 text-xs font-bold mb-1" htmlFor="username">
            {config.email ? 'ユーザーIDまたはメールアドレス' : 'ユーザーID'}
          </label>
          <input
            className={inputClass}
            id="username"
            type="text"
            placeholder={config.email ? 'ユーザーIDまたはメールアドレス' : 'ユーザーID'}
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete={passkeyEnabled ? 'username webauthn' : 'username'}
            autoCapitalize="none"
            spellCheck={false}
            required
          />
        </div>
        <div>
          <div className="flex items-baseline justify-between mb-1">
            <label className="block text-gray-600 text-xs font-bold" htmlFor="password">
              パスワード
            </label>
            {config.email && (
              <Link
                to="/forgot-password"
                className="text-xs text-gray-500 hover:text-blue-600 hover:underline"
              >
                パスワードを忘れた方
              </Link>
            )}
          </div>
          <div className="relative">
            <input
              className={`${inputClass} pr-11`}
              id="password"
              type={showPassword ? 'text' : 'password'}
              placeholder="••••••••"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              required
            />
            <button
              type="button"
              className="absolute inset-y-0 right-0 pr-3 flex items-center text-gray-500 hover:text-gray-700"
              onClick={() => setShowPassword(!showPassword)}
              tabIndex={-1}
              aria-label={showPassword ? 'パスワードを隠す' : 'パスワードを表示'}
            >
              {showPassword ? <EyeOff size={20} /> : <Eye size={20} />}
            </button>
          </div>
        </div>
        <button
          className={`w-full font-bold py-2.5 px-4 rounded-lg transition-colors !mt-5 disabled:opacity-50 disabled:cursor-not-allowed ${
            passkeyEnabled
              ? 'border border-gray-300 hover:bg-gray-50 text-gray-700'
              : 'bg-blue-600 hover:bg-blue-700 text-white shadow-md'
          }`}
          type="submit"
          disabled={isLoading}
        >
          {isLoading ? '処理中...' : linkAfterLogin ? 'ログインして Authentik と連携' : 'ログイン'}
        </button>
      </form>

      {config.oidc && (
        <div className="mt-5 text-center">
          <a
            href={OIDC_LOGIN_URL}
            title="Authentik と連携したアカウントで使えます"
            className="inline-flex items-center justify-center gap-2 text-sm font-bold text-gray-600 hover:text-blue-600"
          >
            <KeyRound size={16} />
            Authentik でログイン
          </a>
        </div>
      )}
    </AuthShell>
  );
}

export default Login;
