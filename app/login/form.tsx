"use client";
import { useActionState } from "react";
import { signIn, type LoginState } from "./actions";

export function LoginForm({ configured }: { configured: boolean }) {
  const [state, action, pending] = useActionState<LoginState, FormData>(signIn, {});
  return (
    <form action={action}>
      <h1>みんなのお部屋</h1>
      <p className="notice plain">招待された人だけが入れます。</p>
      <label>
        メールアドレス
        <input name="email" type="email" autoComplete="username" inputMode="email" required />
      </label>
      <label>
        パスワード
        <input name="password" type="password" autoComplete="current-password" required />
      </label>
      <button type="submit" disabled={pending}>{pending ? "確認中…" : "ログイン"}</button>
      {!configured && <p className="err">接続先が未設定です。</p>}
      {state.error && <p className="err" role="alert">{state.error}</p>}
    </form>
  );
}
