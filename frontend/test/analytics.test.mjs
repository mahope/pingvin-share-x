// Tests for the visitor statistics (self-hosted Umami). Run with `npm test`.
// Node 22.18 or newer imports the TypeScript util directly; the Docker image uses Node 24.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import {
  installLinkEvents,
  track,
  UMAMI_BEFORE_SEND,
  UMAMI_BEFORE_SEND_NAME,
  UMAMI_DOMAINS,
  UMAMI_SCRIPT,
  UMAMI_WEBSITE_ID,
} from "../src/utils/analytics.util.ts";

const ORIGIN = "https://filer.mahoje.dk";

test("the script, website id and domains are this site's", () => {
  assert.equal(UMAMI_SCRIPT, "https://stats.mahoje.dk/s.js");
  assert.equal(UMAMI_WEBSITE_ID, "3e44bd81-252b-477e-923f-a58a435ea971");
  assert.equal(UMAMI_DOMAINS, "filer.mahoje.dk");
});

test("_document loads that script with the website id, the domains and the scrubbing hook", () => {
  const source = readFileSync(new URL("../src/pages/_document.tsx", import.meta.url), "utf8");
  const tag = source.match(/<script\s+defer[^>]*src=\{UMAMI_SCRIPT\}[^>]*\/>/s)?.[0] ?? "";
  assert.match(tag, /data-website-id=\{UMAMI_WEBSITE_ID\}/);
  assert.match(tag, /data-domains=\{UMAMI_DOMAINS\}/);
  assert.match(tag, /data-before-send=\{UMAMI_BEFORE_SEND_NAME\}/);
  // The hook is defined by an inline script that comes before the tracker.
  assert.ok(source.indexOf("UMAMI_BEFORE_SEND }") < source.indexOf("src={UMAMI_SCRIPT}"));
});

// Run the real inline script in a sandbox and call the hook the way Umami does.
function hook() {
  const sandbox = { location: { origin: ORIGIN }, URL, URLSearchParams };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(UMAMI_BEFORE_SEND, sandbox);
  return sandbox[UMAMI_BEFORE_SEND_NAME];
}

const send = (payload) => hook()("event", payload);

test("share ids and upload tokens never leave the browser in the page URL, and the query is cut to utm_* and ref", () => {
  const cases = {
    "/s/abc123": "/share",
    "/share/abc123": "/share",
    "/s/abc123/edit?x=1#y": "/share/edit",
    "/upload/tok-en_9": "/upload-link",
    "/auth/resetPassword/secret": "/auth/resetPassword",
    "/auth/totp/secret": "/auth/totp",
    "/auth/verify/secret": "/auth/verify",
    "/account/shares?page=2": "/account/shares",
    "/": "/",
    "/s/abc?utm_source=news&token=secret&REF=x": "/share?utm_source=news&REF=x",
    "/auth/signIn?code=oauth-code&state=s": "/auth/signIn",
  };
  for (const [path, clean] of Object.entries(cases)) {
    assert.equal(send({ url: ORIGIN + path }).url, clean, path);
  }
});

test("the referrer is a path on this site and origin + path elsewhere, with the secrets gone", () => {
  assert.equal(send({ url: ORIGIN + "/", referrer: "/s/abc123?token=1" }).referrer, "/share");
  assert.equal(send({ url: ORIGIN + "/", referrer: ORIGIN + "/upload/tok" }).referrer, "/upload-link");
  assert.equal(send({ url: ORIGIN + "/", referrer: "https://example.org/s/abc?x=1#h" }).referrer, "https://example.org/s/abc");
  assert.equal(send({ url: ORIGIN + "/", referrer: "" }).referrer, "");
});

test("the page title is blanked, because share titles carry the share id", () => {
  assert.equal(send({ url: ORIGIN + "/s/abc123", title: "Share abc123" }).title, "");
});

test("the url prop of link events is scrubbed on this site and left alone elsewhere", () => {
  assert.equal(send({ url: ORIGIN + "/", name: "File Download", data: { url: ORIGIN + "/s/abc/x.zip" } }).data.url, ORIGIN + "/share/x.zip");
  assert.equal(send({ url: ORIGIN + "/", name: "Outbound Link: Click", data: { url: "https://github.com/a?b=1" } }).data.url, "https://github.com/a?b=1");
});

test("an unparseable URL drops the payload", () => {
  assert.equal(send({ url: "http://[bad" }), false);
});

test("a repeated pageview of the same path is dropped, events are not", () => {
  const run = hook();
  assert.equal(run("event", { url: ORIGIN + "/account/shares?page=1" }).url, "/account/shares");
  // replaceState with a new query on the same path.
  assert.equal(run("event", { url: ORIGIN + "/account/shares?page=2" }), false);
  assert.equal(run("event", { url: ORIGIN + "/account/shares", name: "Upload" }).name, "Upload");
  assert.equal(run("event", { url: ORIGIN + "/account/shares", name: "Upload" }).name, "Upload");
  assert.equal(run("event", { url: ORIGIN + "/" }).url, "/");
  // Two different share ids are the same scrubbed path.
  assert.equal(run("event", { url: ORIGIN + "/s/aaa" }).url, "/share");
  assert.equal(run("event", { url: ORIGIN + "/s/bbb" }), false);
});

// A small world with a clock and timers that can be wound forward.
function world({ withUmami = true, throws = false } = {}) {
  const calls = [];
  const timers = [];
  const listeners = {};
  let now = 0;
  const win = withUmami
    ? { umami: { track: (...a) => { if (throws) throw new Error("boom"); calls.push(a); } } }
    : {};
  const realDate = Date.now;
  const realSetTimeout = globalThis.setTimeout;
  globalThis.window = win;
  globalThis.location = { host: "filer.mahoje.dk" };
  globalThis.document = {
    addEventListener: (type, fn, capture) => { (listeners[type] ||= []).push({ fn, capture }); },
    removeEventListener: (type, fn) => { listeners[type] = (listeners[type] || []).filter((l) => l.fn !== fn); },
  };
  Date.now = () => now;
  globalThis.setTimeout = (fn) => timers.push(fn);
  return {
    calls, listeners, win,
    wind: (ms) => { now += ms; return timers.splice(0).map((t) => t()).length; },
    fire: (type, event) => (listeners[type] || []).forEach((l) => l.fn({ type, button: 0, ...event })),
    restore: () => {
      Date.now = realDate;
      globalThis.setTimeout = realSetTimeout;
      delete globalThis.window;
      delete globalThis.location;
      delete globalThis.document;
    },
  };
}

test("track() sends to umami.track with the event name and props", () => {
  const w = world();
  try {
    track("Upload", { type: "deling" });
    track("Download");
    assert.deepEqual(w.calls, [["Upload", { type: "deling" }], ["Download", undefined]]);
  } finally { w.restore(); }
});

test("track() waits for umami to load and then sends exactly once", () => {
  const w = world({ withUmami: false });
  try {
    track("Upload");
    assert.equal(w.wind(500), 1);
    w.win.umami = { track: (...a) => w.calls.push(a) };
    w.wind(500);
    w.wind(5000);
    assert.deepEqual(w.calls, [["Upload", undefined]]);
  } finally { w.restore(); }
});

test("track() gives up after 15 s if umami never loads", () => {
  const w = world({ withUmami: false });
  try {
    track("Download");
    let rounds = 0;
    while (w.wind(500) > 0 && rounds < 100) rounds++;
    assert.ok(rounds >= 28 && rounds <= 32, "rounds: " + rounds);
    w.win.umami = { track: (...a) => w.calls.push(a) };
    w.wind(20000);
    assert.deepEqual(w.calls, []);
  } finally { w.restore(); }
});

test("track() never throws, not even when umami.track does", () => {
  const w = world({ throws: true });
  try {
    assert.doesNotThrow(() => track("Upload"));
  } finally { w.restore(); }
});

test("link events: outbound and file download, same names and url prop as before", () => {
  const w = world();
  try {
    const off = installLinkEvents();
    assert.ok(["click", "auxclick"].every((t) => w.listeners[t].length === 1 && w.listeners[t][0].capture === true));
    const a = (href, host) => ({ tagName: "A", href, host, parentNode: null });
    w.fire("click", { target: a("https://github.com/x?y=1", "github.com") });
    w.fire("click", { target: a("https://filer.mahoje.dk/files/a.zip?v=2", "filer.mahoje.dk") });
    w.fire("click", { target: a("https://filer.mahoje.dk/account", "filer.mahoje.dk") });
    w.fire("click", { target: { tagName: "A", href: "mailto:a@b.dk", host: "", parentNode: null } });
    w.fire("auxclick", { button: 2, target: a("https://github.com/x", "github.com") });
    w.fire("click", { target: { tagName: "SPAN", parentNode: a("https://github.com/child", "github.com") } });
    assert.deepEqual(w.calls, [
      ["Outbound Link: Click", { url: "https://github.com/x?y=1" }],
      ["File Download", { url: "https://filer.mahoje.dk/files/a.zip" }],
      ["Outbound Link: Click", { url: "https://github.com/child" }],
    ]);
    off();
    assert.equal(w.listeners.click.length, 0);
  } finally { w.restore(); }
});
