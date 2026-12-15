// アプリ内蔵のスタンプ（絵文字ベース。外部の画像素材は使わない）。docs/design.md §13.5
// ここの名前（key）は、DBの制約 messages_content_valid の一覧と同じでなければならない（tests/db/phase3.test.mjs が一致を検査する）。
export const STAMPS = [
  { key: "ok", emoji: "👍", label: "OK" },
  { key: "thanks", emoji: "🙏", label: "ありがとう" },
  { key: "love", emoji: "❤️", label: "大好き" },
  { key: "laugh", emoji: "😆", label: "笑った" },
  { key: "sorry", emoji: "🙇", label: "ごめんね" },
  { key: "tired", emoji: "😪", label: "つかれた" },
  { key: "cheer", emoji: "💪", label: "がんばれ" },
  { key: "sleep", emoji: "😴", label: "ねむい" },
  { key: "think", emoji: "🤔", label: "うーん" },
  { key: "party", emoji: "🎉", label: "やったー" },
  { key: "cry", emoji: "😭", label: "泣いた" },
  { key: "goodnight", emoji: "🌙", label: "おやすみ" },
] as const;

export const STAMP_KEYS: readonly string[] = STAMPS.map((s) => s.key);

export function stampOf(key: string) {
  return STAMPS.find((s) => s.key === key);
}
