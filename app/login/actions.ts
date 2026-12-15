"use server";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";

export type LoginState = { error?: string };

// メール＋パスワードのみ。新規登録・マジックリンク・OTP・SMSは使わない。
export async function signIn(_prev: LoginState, form: FormData): Promise<LoginState> {
  const email = String(form.get("email") ?? "").trim();
  const password = String(form.get("password") ?? "");
  const supabase = await createClient();
  if (!supabase) return { error: "接続先が未設定です（管理者向け: 環境変数を確認してください）。" };
  if (!email || !password) return { error: "メールアドレスとパスワードを入力してください。" };
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  // 理由は細かく出さない（登録の有無を推測させない）。
  if (error) return { error: "ログインできませんでした。" };
  redirect("/");
}

export async function signOut() {
  const supabase = await createClient();
  await supabase?.auth.signOut();
  redirect("/login");
}
