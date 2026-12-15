// 表示は日本時間（JST）。保存はUTC。
const TZ = "Asia/Tokyo";
const time = new Intl.DateTimeFormat("ja-JP", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });
const day = new Intl.DateTimeFormat("ja-JP", { timeZone: TZ, year: "numeric", month: "long", day: "numeric", weekday: "short" });
const dayKey = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });

export const formatTimeJst = (iso: string) => time.format(new Date(iso));
export const formatDayJst = (iso: string) => day.format(new Date(iso));
export const dayKeyJst = (iso: string) => dayKey.format(new Date(iso));

export const MAX_BODY = 2000;
/** DBのCHECKと同じ規則（空白・全角空白だけは不可、1〜2,000文字）。 */
export function validateBody(body: string): "ok" | "empty" | "too_long" {
  if (/^[\s　]*$/.test(body)) return "empty";
  return [...body].length > MAX_BODY ? "too_long" : "ok";
}
