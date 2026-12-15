import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { signOut } from "./login/actions";
import { Chat, type Person, type Msg } from "./chat";

export const dynamic = "force-dynamic";
const INITIAL = 100;
const MSG_COLS = "id, seq, sender_id, body, created_at, client_message_id";

export default async function Home() {
  const supabase = await createClient();
  if (!supabase) redirect("/login");
  const { data: auth } = await supabase.auth.getUser();
  if (!auth.user) redirect("/login");

  // 以降はすべてログイン中ユーザーの権限（RLS付き）。非メンバーなら何も返らない。
  const { data: meId } = await supabase.rpc("whoami");
  const { data: rooms } = await supabase.from("rooms").select("id, name").limit(1);
  const room = rooms?.[0];
  if (!meId || !room) {
    return (
      <main className="login">
        <form action={signOut}>
          <h1>みんなのお部屋</h1>
          <p className="notice">このアカウントは、現在お部屋を利用できません（招待前・有効化前・無効化済みのいずれかです）。</p>
          <button type="submit">ログアウト</button>
        </form>
      </main>
    );
  }

  const [{ data: people }, { data: latest }] = await Promise.all([
    supabase.from("participants").select("id, kind, display_name, avatar_key, status").order("display_name"),
    supabase.from("messages").select(MSG_COLS).eq("room_id", room.id).order("seq", { ascending: false }).limit(INITIAL),
  ]);

  return (
    <Chat
      room={room}
      meId={meId as string}
      people={(people ?? []) as Person[]}
      initial={((latest ?? []) as Msg[]).reverse()}
      signOutAction={signOut}
    />
  );
}
