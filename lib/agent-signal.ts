// 「AI に届ける」合図（フェーズ4B・docs/design.md §15）。
// 先頭が「@AI」（半角/全角の @・A・I。大文字小文字どちらも）＋空白（全角含む）＋本文。
// DB 側の public.agent_signal（supabase/migrations/20261217000004_phase4b_agent_replies.sql）と同じ規則。
// 判定の本体は DB（ジョブを作るのは DB のトリガー）。画面はこれを「届ける処理を起こすか」の判断にだけ使う。
export const AGENT_SIGNAL = /^[@＠][AaＡａ][IiＩｉ][ \t\n\r\f\v　]+[^ \t\n\r\f\v　]/;

export const hasAgentSignal = (body: string): boolean => AGENT_SIGNAL.test(body);
