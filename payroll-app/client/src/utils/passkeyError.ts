/**
 * パスキー作成（navigator.credentials.create / startRegistration）の失敗を、画面に出す言葉にする。
 *
 * WebAuthn は理由を細かく教えない（キャンセル・タイムアウト・端末が対応していない、が
 * どれも NotAllowedError になる）ので、「何が起き得たか」と「次に何をすればよいか」を返す。
 * 端末側の失敗でなければ null（呼び出し側で API エラーとして扱う）。
 */
export function passkeyErrorMessage(err: unknown): string | null {
  const name = (err as { name?: string } | null)?.name;
  switch (name) {
    case 'NotAllowedError':
      return 'パスキーを作れませんでした。キャンセルしたか、時間切れになったか、この端末やブラウザでは確認を終えられなかった可能性があります。もう一度試すか、認証アプリを使ってください';
    case 'AbortError':
      return 'パスキーの作成が中断されました。もう一度お試しください';
    case 'InvalidStateError':
      return 'この端末のパスキーは既に登録されています';
    case 'NotSupportedError':
    case 'SecurityError':
      return 'この端末やブラウザではパスキーを使えません。認証アプリを使ってください';
    case 'ConstraintError':
      return 'この端末では条件に合うパスキーを作れません（画面ロックが未設定など）。認証アプリを使ってください';
    default:
      return null;
  }
}

/** この環境で WebAuthn がそもそも動かないときの言葉。動くなら null */
export function passkeyUnsupportedMessage(): string | null {
  if (typeof window === 'undefined' || !window.PublicKeyCredential || !navigator.credentials) {
    return 'この端末やブラウザではパスキーを使えません。認証アプリを使ってください';
  }
  return null;
}
