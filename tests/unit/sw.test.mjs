// 作業票 #17・PR B: 通知用の Service Worker（public/sw.js）。ブラウザの代わりに、最小の偽物の self の上で動かす。
// 決まり: fetch は扱わない（キャッシュしない）。届いた知らせは必ず出す。押したらこのサイトの中だけを開く。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const SRC = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8");

function load({ windows = [] } = {}) {
  const listeners = {};
  const shown = [], opened = [], focused = [];
  const self = {
    location: { origin: "https://app.example.test" },
    addEventListener: (type, fn) => { (listeners[type] ??= []).push(fn); },
    skipWaiting: () => {},
    registration: { showNotification: async (title, options) => { shown.push({ title, options }); } },
    clients: {
      claim: async () => {},
      matchAll: async () => windows.map((url) => ({ url, focus: async () => { focused.push(url); } })),
      openWindow: async (u) => { opened.push(u); },
    },
  };
  vm.runInNewContext(SRC, { self, URL, console });
  const fire = async (type, ev) => {
    const waits = [];
    for (const fn of listeners[type] ?? []) fn({ ...ev, waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
  };
  return { listeners, shown, opened, focused, fire };
}
const pushEvent = (obj) => ({ data: { json: () => (typeof obj === "string" ? JSON.parse(obj) : obj) } });

test("fetch を扱わない（ページ・本文・ログイン情報をキャッシュしない）。caches も使わない", () => {
  const sw = load();
  assert.deepEqual(Object.keys(sw.listeners).sort(), ["activate", "install", "notificationclick", "push"]);
  assert.equal(/\bcaches\b|\bfetch\b\s*\(/.test(SRC), false);
});

test("届いた知らせ: 名前と本文の先頭を出す。tag で同じ投稿をまとめる。開く場所はこのサイトの中だけ", async () => {
  const sw = load();
  await sw.fire("push", pushEvent({ title: "テストA", body: "架空のこんにちは", tag: "m-1", url: "/" }));
  assert.equal(sw.shown.length, 1);
  assert.equal(sw.shown[0].title, "テストA");
  assert.equal(sw.shown[0].options.body, "架空のこんにちは");
  assert.equal(sw.shown[0].options.tag, "m-1");
  assert.equal(sw.shown[0].options.data.url, "/");
  await sw.fire("push", pushEvent({ title: "x", body: "y", url: "https://evil.example.test/phish" }));
  assert.equal(sw.shown[1].options.data.url, "/", "ほかのサイトの URL は / に置き換える");
});

test("中身が読めない知らせでも、必ず1つ出す（iPhone は出さない push を続けると通知を止める）", async () => {
  const sw = load();
  await sw.fire("push", { data: { json: () => { throw new Error("bad"); } } });
  await sw.fire("push", { data: null });
  assert.equal(sw.shown.length, 2);
  assert.deepEqual(sw.shown.map((s) => s.title), ["みんなのお部屋", "みんなのお部屋"]);
});

test("押したら: 開いている画面があれば前に出す。無ければお部屋を開く", async () => {
  const closedN = { notification: { data: { url: "/" }, close: () => {} } };
  const a = load({ windows: ["https://app.example.test/"] });
  await a.fire("notificationclick", closedN);
  assert.deepEqual([a.focused, a.opened], [["https://app.example.test/"], []]);
  const b = load({ windows: ["https://other.example.test/"] });
  await b.fire("notificationclick", { notification: { data: { url: "https://evil.example.test/" }, close: () => {} } });
  assert.deepEqual([b.focused, b.opened], [[], ["/"]]);
});
