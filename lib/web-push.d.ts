// web-push 4.0.0 には型が付いていないので、このリポジトリで使う分だけを書く（lib/push.ts・scripts/push-keys.mjs・テスト）。
declare module "web-push" {
  export type PushSubscription = { endpoint: string; keys: { p256dh: string; auth: string } };
  export type RequestOptions = {
    vapidDetails?: { subject: string; publicKey: string; privateKey: string };
    TTL?: number;
    urgency?: "very-low" | "low" | "normal" | "high";
    topic?: string;
    contentEncoding?: "aes128gcm" | "aesgcm";
  };
  export type RequestDetails = { method: string; headers: Record<string, string | number>; body: Buffer | null; endpoint: string };
  export function generateRequestDetails(subscription: PushSubscription, payload?: string | Buffer | null, options?: RequestOptions): RequestDetails;
  export function generateVAPIDKeys(): { publicKey: string; privateKey: string };
}
