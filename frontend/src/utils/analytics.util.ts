// Umami (self-hosted at stats.mahoje.dk). Cookieless, and every URL is stripped
// of share ids and upload tokens before it is sent (see UMAMI_BEFORE_SEND).
export const UMAMI_SCRIPT = "https://stats.mahoje.dk/s.js";
// The website id is public, not a secret.
export const UMAMI_WEBSITE_ID = "3e44bd81-252b-477e-923f-a58a435ea971";
export const UMAMI_DOMAINS = "filer.mahoje.dk";
export const UMAMI_BEFORE_SEND_NAME = "umamiBeforeSend";

// Umami calls window[data-before-send](type, payload) before every send and sends
// what it returns (false drops it). This is the agreed umamiBeforeSend, with the share
// token scrubbing added where the path is taken:
//   - the query string is cut to utm_* and ref (Umami would store all of it),
//   - secret path segments (share ids, upload tokens, reset links) get fixed names,
//   - the referrer is reduced to a path (own site) or origin + path,
//   - the page title is blanked: Umami sends document.title, and share titles carry the
//     share id ("Share <id>", "Edit <id>"),
//   - the url prop of file-download events on this site is scrubbed the same way,
//   - a pageview of the same path again is dropped (Umami also counts replaceState).
export const UMAMI_BEFORE_SEND = `
(function () {
  var last = null;
  function scrub(path) {
    return path
      .replace(/^\\/upload\\/[^/]+/, "/upload-link")
      .replace(/^\\/(s|share)\\/[^/]+(\\/edit)?/, "/share$2")
      .replace(/^\\/auth\\/(resetPassword|totp|verify)\\/[^/]+/, "/auth/$1");
  }
  window.${UMAMI_BEFORE_SEND_NAME} = function (type, payload) {
    try {
      var u = new URL(payload.url, location.origin), keep = new URLSearchParams();
      u.searchParams.forEach(function (v, k) { if (/^utm_/i.test(k) || k.toLowerCase() === 'ref') keep.set(k, v); });
      var q = keep.toString();
      payload.url = scrub(u.pathname) + (q ? '?' + q : '');
    } catch (e) { return false; }
    if (payload.referrer) {
      try {
        var r = new URL(payload.referrer, location.origin);
        payload.referrer = r.origin === location.origin ? scrub(r.pathname) : r.origin + r.pathname;
      } catch (e) { delete payload.referrer; }
    }
    if (typeof payload.title === 'string') payload.title = '';
    if (payload.data && typeof payload.data.url === 'string' && payload.data.url.indexOf(location.origin) === 0) {
      try { var d = new URL(payload.data.url); payload.data.url = d.origin + scrub(d.pathname); } catch (e) {}
    }
    if (!payload.name) { if (payload.url === last) return false; last = payload.url; }
    return payload;
  };
})();
`;

type UmamiWindow = Window & {
  umami?: {
    track: (event: string, data?: Record<string, string>) => void;
  };
};

// Umami has no queue before its script has loaded, so a call is retried every half
// second for up to 15 s. Never throws.
// Never send ids, file names or tokens as props.
export const track = (event: string, props?: Record<string, string>) => {
  if (typeof window === "undefined") return;
  const started = Date.now();
  const attempt = () => {
    try {
      const umami = (window as UmamiWindow).umami;
      if (typeof umami?.track === "function") {
        umami.track(event, props);
        return;
      }
      if (Date.now() - started < 15000) setTimeout(attempt, 500);
    } catch {
      // Statistics must never break the app.
    }
  };
  attempt();
};

// The file types the old script counted as downloads.
const FILE_EXTENSIONS = [
  "pdf", "xlsx", "docx", "txt", "rtf", "csv", "exe", "key", "pps", "ppt", "pptx",
  "7z", "pkg", "rar", "gz", "zip", "avi", "mov", "mp4", "mpeg", "wmv", "midi",
  "mp3", "wav", "wma", "dmg",
];

const enclosingLink = (target: EventTarget | null): HTMLAnchorElement | null => {
  let node = target as (Node & Partial<HTMLAnchorElement>) | null;
  while (node && !(node.tagName?.toLowerCase() === "a" && node.href)) {
    node = node.parentNode as typeof node;
  }
  return node as HTMLAnchorElement | null;
};

const onLinkClick = (event: MouseEvent) => {
  try {
    if (event.type === "auxclick" && event.button !== 1) return;
    const a = enclosingLink(event.target);
    if (!a || typeof a.href !== "string") return;
    if (a.host && a.host !== location.host) {
      track("Outbound Link: Click", { url: a.href });
      return;
    }
    const url = a.href.split("?")[0];
    if (FILE_EXTENSIONS.includes(url.split(".").pop() ?? "")) {
      track("File Download", { url });
    }
  } catch {
    // Statistics must never break the app.
  }
};

// "Outbound Link: Click" and "File Download" with the url prop, under the names the
// imported history uses. Returns a function that removes the listeners.
export const installLinkEvents = () => {
  document.addEventListener("click", onLinkClick, true);
  document.addEventListener("auxclick", onLinkClick, true);
  return () => {
    document.removeEventListener("click", onLinkClick, true);
    document.removeEventListener("auxclick", onLinkClick, true);
  };
};
