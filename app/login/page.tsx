import { supabaseEnv } from "@/lib/supabase/env";
import { LoginForm } from "./form";

export default function LoginPage() {
  return (
    <main className="login">
      <LoginForm configured={supabaseEnv() !== null} />
    </main>
  );
}
