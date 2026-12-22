import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { signOut } from "./login/actions";
import { MSG_COLS } from "@/lib/columns";
import { Chat, type Person, type Msg, type ReadRow, type AgentRow, type AvatarRow } from "./chat";
import type { BoardNote } from "@/lib/board";
import { byActivity, pickRoom, type RoomRow } from "@/lib/rooms";

export const dynamic = "force-dynamic";
const INITIAL = 100;

export default async function Home({ searchParams }: { searchParams: Promise<{ room?: string | string[] }> }) {
  const sp = await searchParams;
  const wanted = typeof sp.room === "string" ? sp.room : null;
  const supabase = await createClient();
  if (!supabase) redirect("/login");
  const { data: auth } = await supabase.auth.getUser();
  if (!auth.user) redirect("/login");

  // 以降はすべてログイン中ユーザーの権限（RLS付き）。非メンバーなら何も返らない。
  const { data: meId } = await supabase.rpc("whoami");
  // 自分の部屋の一覧（§20。最後に話した順・未読つき）。古い DB で関数が無ければ、今までどおり最初の1部屋だけ（一覧は出さない）
  const listed = await supabase.rpc("my_rooms");
  const roomList: RoomRow[] | null = !listed.error && Array.isArray(listed.data) ? (listed.data as RoomRow[]) : null;
  const room = roomList
    ? pickRoom(byActivity(roomList), wanted) // 指定が無ければ、いちばん動きのある部屋を開く
    : ((await supabase.from("rooms").select("id, name").limit(1)).data ?? [])[0];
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

  const [{ data: people }, { data: authors }, { data: latest }, { data: reads }, { data: agents }, avatars, board] = await Promise.all([
    supabase.from("participants").select("id, kind, display_name, avatar_key, status").order("display_name"),
    // 無効化・退会した人の過去の投稿にも名前とアイコンを出すため（名前とアイコンだけ。状態などは見えない）
    supabase.from("room_author_profiles").select("id, display_name, avatar_key"),
    supabase.from("messages").select(MSG_COLS).eq("room_id", room.id).order("seq", { ascending: false }).limit(INITIAL),
    // 既読の位置（自分の「ここから未読」の基準と、相手の「既読」表示の元）。見えるのは今の有効メンバーだけ（RLS）
    supabase.from("room_read_state").select("participant_id, last_read_seq").eq("room_id", room.id),
    // どの参加者がどの AI か（既読の色。作業票 #17）。古い DB で関数が無ければ空（AI の既読も黒で出る）
    supabase.rpc("room_agents", { p_room_id: room.id }),
    // アイコンの写真（§18.2）。古い DB で関数が無ければ null（頭文字だけ・変える操作も出さない）
    supabase.rpc("room_avatars", { p_room_id: room.id }),
    // 黒板（§19）。古い DB で関数が無ければ null（黒板を出さない）
    supabase.rpc("room_board", { p_room_id: room.id }),
  ]);

  return (
    <Chat
      key={room.id}
      room={{ id: room.id, name: room.name }}
      initialRooms={roomList}
      meId={meId as string}
      people={mergeAuthors((people ?? []) as Person[], (authors ?? []) as Pick<Person, "id" | "display_name" | "avatar_key">[])}
      initial={((latest ?? []) as Msg[]).reverse()}
      initialReads={(reads ?? []) as ReadRow[]}
      initialAgents={Array.isArray(agents) ? (agents as AgentRow[]) : []}
      initialAvatars={!avatars.error && Array.isArray(avatars.data) ? (avatars.data as AvatarRow[]) : null}
      initialBoard={!board.error && Array.isArray(board.data) ? (board.data as BoardNote[]) : null}
      signOutAction={signOut}
    />
  );
}

// 今のメンバーに加えて、過去の投稿者（既にいない人）を former として足す。メンバー一覧には出さない。
function mergeAuthors(people: Person[], authors: Pick<Person, "id" | "display_name" | "avatar_key">[]): Person[] {
  const known = new Set(people.map((p) => p.id));
  const former = authors.filter((a) => !known.has(a.id)).map((a) => ({ ...a, kind: "human" as const, status: "former", former: true }));
  return [...people, ...former];
}
