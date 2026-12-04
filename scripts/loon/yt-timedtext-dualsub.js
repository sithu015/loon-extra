/**
 * YouTube TimedText Dual Subtitle & Burmese Translator for Loon 3.5.1+
 * - Supports srv3/asr XML, json3, and WebVTT subtitles
 * - Combines Original + Myanmar (dual_orig_top / dual_my_top / my_only)
 * - Uses YouTube native tlang=my when available with batched Google Translate fallback
 * - Preserves signed timedtext query parameters verbatim and guards against recursion loops
 */

(function (root) {
  "use strict";

  const MY_CODE = "my";
  const CACHE_KEY = "@sithu015.loon_extra.yt_sub_cache";
  const TRANS_CACHE_KEY = "@sithu015.loon_extra.yt_trans_cache";
  const COOKIE_CACHE_KEY = "@sithu015.loon_extra.yt_web_cookies";
  const MAX_CACHE_ENTRIES = 50;
  const MAX_TRANS_VIDEOS = 8;
  const MAX_TRANS_CUES_PER_VIDEO = 600;
  const MAX_BATCH_ENCODED_LEN = 2600;
  const MAX_BATCH_LINES = 60;
  const TRANSLATE_CONCURRENCY = 4;
  const HTTP_TIMEOUT_MS = 8000;
  const SCRIPT_DEADLINE_MS = 26000;
  const ALIGN_TOLERANCE_MS = 350;
  const INTERNAL_HEADER = "X-YTMy-Raw";
  const DESKTOP_UA =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
  const TRANSLATE_IOS_UA = "GoogleTranslate/6.29.59279 (iPhone; iOS 15.4; en; iPhone14,2)";

  // --- Query String Helpers (Preserve Signed Tokens Verbatim) ---

  function getQueryParam(urlStr, key) {
    const qIdx = String(urlStr || "").indexOf("?");
    if (qIdx === -1) return null;
    const hashIdx = urlStr.indexOf("#", qIdx);
    const query = hashIdx === -1 ? urlStr.slice(qIdx + 1) : urlStr.slice(qIdx + 1, hashIdx);
    const pairs = query.split("&");
    for (let i = 0; i < pairs.length; i++) {
      const part = pairs[i];
      if (!part) continue;
      const eq = part.indexOf("=");
      const k = eq === -1 ? part : part.slice(0, eq);
      if (k === key) {
        const val = eq === -1 ? "" : part.slice(eq + 1);
        try {
          return decodeURIComponent(val.replace(/\+/g, " "));
        } catch (_e) {
          return val;
        }
      }
    }
    return null;
  }

  function removeQueryParam(urlStr, key) {
    const qIdx = String(urlStr || "").indexOf("?");
    if (qIdx === -1) return urlStr;
    const base = urlStr.slice(0, qIdx);
    const hashIdx = urlStr.indexOf("#", qIdx);
    const query = hashIdx === -1 ? urlStr.slice(qIdx + 1) : urlStr.slice(qIdx + 1, hashIdx);
    const hash = hashIdx === -1 ? "" : urlStr.slice(hashIdx);
    const kept = [];
    const pairs = query.split("&");
    for (let i = 0; i < pairs.length; i++) {
      const part = pairs[i];
      if (!part) continue;
      const eq = part.indexOf("=");
      const k = eq === -1 ? part : part.slice(0, eq);
      if (k !== key) kept.push(part);
    }
    return kept.length ? base + "?" + kept.join("&") + hash : base + hash;
  }

  function setQueryParam(urlStr, key, value) {
    const cleaned = removeQueryParam(urlStr, key);
    const hashIdx = cleaned.indexOf("#");
    const pre = hashIdx === -1 ? cleaned : cleaned.slice(0, hashIdx);
    const hash = hashIdx === -1 ? "" : cleaned.slice(hashIdx);
    const sep = pre.includes("?") ? "&" : "?";
    return pre + sep + encodeURIComponent(key) + "=" + encodeURIComponent(value) + hash;
  }

  function isBurmeseCode(code) {
    if (!code) return false;
    return String(code).trim().toLowerCase().split(/[-_]/)[0] === MY_CODE;
  }

  // --- Bounded Store Helpers ---

  function makeStore(rawStore) {
    if (rawStore && typeof rawStore.read === "function" && typeof rawStore.write === "function") {
      return rawStore;
    }
    if (typeof $persistentStore !== "undefined") {
      return {
        read: (k) => $persistentStore.read(k),
        write: (v, k) => $persistentStore.write(v, k),
      };
    }
    return { read: () => null, write: () => false };
  }

  function loadCache(store) {
    try {
      const raw = store.read(CACHE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch (_e) {
      return {};
    }
  }

  function saveVideoMeta(store, videoId, patch) {
    if (!videoId) return;
    const cache = loadCache(store);
    const prev = cache[videoId] && typeof cache[videoId] === "object" ? cache[videoId] : {};
    delete cache[videoId];
    cache[videoId] = Object.assign({}, prev, patch, { ts: Date.now() });
    const keys = Object.keys(cache);
    if (keys.length > MAX_CACHE_ENTRIES) {
      for (let i = 0; i < keys.length - MAX_CACHE_ENTRIES; i++) {
        delete cache[keys[i]];
      }
    }
    try {
      store.write(JSON.stringify(cache), CACHE_KEY);
    } catch (_e) {
      // Ignore storage write quota errors cleanly
    }
  }

  function getVideoMeta(store, videoId) {
    if (!videoId) return null;
    const cache = loadCache(store);
    return cache[videoId] || null;
  }

  function loadTransCache(store, videoId) {
    if (!videoId) return {};
    try {
      const raw = store.read(TRANS_CACHE_KEY);
      if (!raw) return {};
      const all = JSON.parse(raw);
      const entry = all && typeof all === "object" && !Array.isArray(all) ? all[videoId] : null;
      return entry && typeof entry === "object" && !Array.isArray(entry) ? entry : {};
    } catch (_e) {
      return {};
    }
  }

  function saveTransCache(store, videoId, mapEntries) {
    if (!videoId || !mapEntries || mapEntries.size === 0) return;
    try {
      const raw = store.read(TRANS_CACHE_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      const all = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
      const existing = all[videoId] && typeof all[videoId] === "object" ? all[videoId] : {};
      const merged = Object.assign({}, existing);
      let count = Object.keys(merged).length;
      for (const [k, v] of mapEntries.entries()) {
        if (k && v && v !== k) {
          if (!Object.prototype.hasOwnProperty.call(merged, k)) {
            if (count >= MAX_TRANS_CUES_PER_VIDEO) continue;
            count++;
          }
          merged[k] = v;
        }
      }
      delete all[videoId];
      all[videoId] = merged;
      const keys = Object.keys(all);
      if (keys.length > MAX_TRANS_VIDEOS) {
        for (let i = 0; i < keys.length - MAX_TRANS_VIDEOS; i++) delete all[keys[i]];
      }
      store.write(JSON.stringify(all), TRANS_CACHE_KEY);
    } catch (_e) {
      // Ignore storage write quota errors cleanly
    }
  }

  function readCachedWebCookies(store) {
    try {
      const raw = store.read(COOKIE_CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && parsed.cookie && (!parsed.expires || parsed.expires > Date.now())) {
        return String(parsed.cookie);
      }
    } catch (_e) {
      // Ignore invalid cookie cache
    }
    return null;
  }

  // --- XML / Entity Helpers ---

  function decodeXmlEntities(str) {
    if (!str) return "";
    return String(str)
      .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
      .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(parseInt(dec, 10)))
      .replace(/&apos;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&gt;/g, ">")
      .replace(/&lt;/g, "<")
      .replace(/&amp;/g, "&");
  }

  function escapeXmlText(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function getAttr(attrStr, name) {
    const re = new RegExp("(?:^|\\s)" + name + "\\s*=\\s*([\"'])([\\s\\S]*?)\\1");
    const m = re.exec(attrStr || "");
    return m ? decodeXmlEntities(m[2]) : null;
  }

  function detectFormat(urlStr, headers, body) {
    const trimmed = String(body || "").trimStart();
    if (/^(?:<!doctype\s+html|<html\b)/i.test(trimmed)) return "html";

    const fmt = (getQueryParam(urlStr, "fmt") || getQueryParam(urlStr, "format") || "").toLowerCase();
    if (fmt === "json3" || fmt === "srv3" || fmt === "vtt" || fmt === "srv1") return fmt;

    const ct = getHeaderCI(headers, "content-type") || "";
    const lowerCt = ct.toLowerCase();
    if (lowerCt.includes("html")) return "html";
    if (lowerCt.includes("json")) return "json3";
    if (lowerCt.includes("vtt")) return "vtt";
    if (lowerCt.includes("xml")) {
      return String(body || "").includes("<transcript") ? "srv1" : "srv3";
    }

    if (trimmed.startsWith("{")) return "json3";
    if (trimmed.startsWith("WEBVTT")) return "vtt";
    if (trimmed.includes("<transcript")) return "srv1";
    if (trimmed.startsWith("<")) return "srv3";
    return "unknown";
  }

  const STRIP_CLIENT_HEADERS = new Set([
    "accept-encoding",
    "host",
    "content-length",
    "connection",
    "proxy-connection",
    INTERNAL_HEADER.toLowerCase(),
  ]);

  function sanitizeRequestHeaders(headers) {
    const out = {};
    if (!headers || typeof headers !== "object") return out;
    for (const k of Object.keys(headers)) {
      const lower = k.toLowerCase();
      if (lower.startsWith(":") || STRIP_CLIENT_HEADERS.has(lower)) continue;
      out[k] = headers[k];
    }
    return out;
  }

  function buildSubtitleResponse(origHeaders, format, body) {
    const headers = {};
    if (origHeaders && typeof origHeaders === "object") {
      for (const k of Object.keys(origHeaders)) {
        const lower = k.toLowerCase();
        if (
          lower === "content-encoding" ||
          lower === "content-length" ||
          lower === "transfer-encoding" ||
          lower === "content-type"
        ) {
          continue;
        }
        headers[k] = origHeaders[k];
      }
    }
    const ctMap = {
      srv3: "text/xml; charset=utf-8",
      srv1: "text/xml; charset=utf-8",
      json3: "application/json; charset=utf-8",
      vtt: "text/vtt; charset=utf-8",
    };
    headers["Content-Type"] = ctMap[format] || "text/xml; charset=utf-8";
    return { status: 200, headers, body };
  }

  function getHeaderCI(headers, name) {
    if (!headers || typeof headers !== "object") return undefined;
    const target = name.toLowerCase();
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === target) return headers[k];
    }
    return undefined;
  }

  function stripHeaderCI(headers, name) {
    const out = {};
    if (!headers || typeof headers !== "object") return out;
    const target = name.toLowerCase();
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() !== target) out[k] = headers[k];
    }
    return out;
  }

  // --- Format Parsers & Serializers ---

  function normalizeInlineText(text) {
    return String(text || "")
      .replace(/<[^>]+>/g, "")
      .replace(/\u200b/g, "")
      .trim();
  }

  function stripSrv3Attr(attrStr, name) {
    const re = new RegExp("(^|\\s)" + name + "\\s*=\\s*([\"'])[\\s\\S]*?\\2", "gi");
    return String(attrStr || "").replace(re, "").trim();
  }

  function parseSrv3Xml(xmlStr) {
    const trimmed = String(xmlStr || "").trimStart();
    if (/^(?:<!doctype\s+html|<html\b)/i.test(trimmed)) {
      return { format: "srv3", head: "", cues: [] };
    }

    const headMatch = /<head\b[^>]*>([\s\S]*?)<\/head>/i.exec(xmlStr);
    let head = headMatch ? headMatch[0] : "";
    if (head) {
      // Prevent 2-row rolling window overlap with tall Myanmar stacked diacritics
      head = head.replace(/(<wp\b[^>]*\brc=)(["'])[^"']*\2/gi, '$1"1"');
    }

    const cues = [];
    const pRe = /<p\b([^>]*?)(?:\/>|>([\s\S]*?)<\/p>)/gi;
    let m;
    while ((m = pRe.exec(xmlStr)) !== null) {
      const attrs = m[1] || "";
      const inner = m[2] || "";
      if (getAttr(attrs, "a") === "1") continue; // drop empty rolling scroll spacer

      const tStr = getAttr(attrs, "t");
      const dStr = getAttr(attrs, "d");
      const startMs = tStr !== null ? parseInt(tStr, 10) : 0;
      const durMs = dStr !== null ? parseInt(dStr, 10) : 0;

      // Preserve spacing both inside <s> segments and between <s> elements
      const stripped = inner.replace(/<br\s*\/?>/gi, "\n").replace(/<\/?[^>]+>/g, "");
      const text = decodeXmlEntities(stripped).replace(/\r\n/g, "\n").trim();
      if (!text) continue;

      const extraAttrs = stripSrv3Attr(stripSrv3Attr(attrs, "t"), "d");
      cues.push({
        startMs: Number.isFinite(startMs) ? startMs : 0,
        endMs: (Number.isFinite(startMs) ? startMs : 0) + (Number.isFinite(durMs) ? durMs : 0),
        durMs: Number.isFinite(durMs) ? durMs : 0,
        w: getAttr(attrs, "w"),
        extraAttrs,
        text,
      });
    }

    return { format: "srv3", head, cues };
  }

  function serializeSrv3Xml(parsed, cues) {
    const lines = ['<?xml version="1.0" encoding="utf-8" ?>', '<timedtext format="3">'];
    if (parsed.head) lines.push("  " + parsed.head.trim());
    lines.push("  <body>");
    for (let i = 0; i < cues.length; i++) {
      const c = cues[i];
      let attrStr = `t="${c.startMs}" d="${Math.max(0, c.durMs)}"`;
      if (c.extraAttrs) {
        attrStr += " " + c.extraAttrs;
      } else if (c.w !== null && c.w !== undefined && c.w !== "") {
        attrStr += ` w="${escapeXmlText(c.w)}"`;
      }
      lines.push(`    <p ${attrStr}>${escapeXmlText(c.text)}</p>`);
    }
    lines.push("  </body>");
    lines.push("</timedtext>");
    return lines.join("\n");
  }

  function parseSrv1Xml(xmlStr) {
    const cues = [];
    const tRe = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
    let m;
    while ((m = tRe.exec(xmlStr)) !== null) {
      const attrs = m[1] || "";
      const startSec = parseFloat(getAttr(attrs, "start") || "0");
      const durSec = parseFloat(getAttr(attrs, "dur") || "0");
      const text = decodeXmlEntities(m[2] || "").replace(/\r\n/g, "\n").trim();
      if (!text) continue;
      const startMs = Math.round((Number.isFinite(startSec) ? startSec : 0) * 1000);
      const durMs = Math.round((Number.isFinite(durSec) ? durSec : 0) * 1000);
      cues.push({ startMs, durMs, endMs: startMs + durMs, text });
    }
    return { format: "srv1", cues };
  }

  function serializeSrv1Xml(cues) {
    const lines = ['<?xml version="1.0" encoding="utf-8" ?>', "<transcript>"];
    for (let i = 0; i < cues.length; i++) {
      const c = cues[i];
      const start = (c.startMs / 1000).toFixed(3).replace(/\.?0+$/, "");
      const dur = (c.durMs / 1000).toFixed(3).replace(/\.?0+$/, "");
      lines.push(`  <text start="${start}" dur="${dur}">${escapeXmlText(c.text)}</text>`);
    }
    lines.push("</transcript>");
    return lines.join("\n");
  }

  function parseJson3(jsonStr) {
    const doc = JSON.parse(jsonStr);
    if (Array.isArray(doc.wpWinPositions)) {
      for (let i = 0; i < doc.wpWinPositions.length; i++) {
        const wp = doc.wpWinPositions[i];
        if (wp && typeof wp === "object" && wp.rc !== undefined) wp.rc = 1;
      }
    }
    const cues = [];
    const events = Array.isArray(doc.events) ? doc.events : [];
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (!ev || ev.aAppend === 1 || !Array.isArray(ev.segs)) continue;
      const text = ev.segs.map((s) => (s && typeof s.utf8 === "string" ? s.utf8 : "")).join("").replace(/\r\n/g, "\n").trim();
      if (!text) continue;
      const startMs = Number(ev.tStartMs) || 0;
      const durMs = Number(ev.dDurationMs) || 0;
      const cleanedEvent = Object.assign({}, ev);
      delete cleanedEvent.wWinId;
      cleanedEvent.segs = [{ utf8: text }];
      cues.push({
        startMs,
        durMs,
        endMs: startMs + durMs,
        text,
        rawEvent: cleanedEvent,
      });
    }
    return { format: "json3", doc, cues };
  }

  function serializeJson3(parsed, cues) {
    const outDoc = Object.assign({}, parsed.doc);
    outDoc.events = cues.map((c) => {
      const ev = c.rawEvent ? Object.assign({}, c.rawEvent) : { tStartMs: c.startMs, dDurationMs: c.durMs };
      delete ev.wWinId;
      ev.segs = [{ utf8: c.text }];
      return ev;
    });
    return JSON.stringify(outDoc);
  }

  function parseVttTimeMs(ts) {
    const m = /^(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{3})$/.exec(String(ts || "").trim());
    if (!m) return 0;
    const h = parseInt(m[1] || "0", 10);
    const min = parseInt(m[2], 10);
    const sec = parseInt(m[3], 10);
    const ms = parseInt(m[4], 10);
    return ((h * 60 + min) * 60 + sec) * 1000 + ms;
  }

  function parseVtt(vttStr) {
    const blocks = String(vttStr || "").replace(/\r\n/g, "\n").split(/\n{2,}/);
    const header = blocks.length > 0 && blocks[0].startsWith("WEBVTT") ? blocks[0] : "WEBVTT";
    const cues = [];
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i].trim();
      if (!block || block.startsWith("WEBVTT") || block.startsWith("NOTE") || block.startsWith("STYLE") || block.startsWith("REGION")) {
        continue;
      }
      const lines = block.split("\n");
      let timeIdx = -1;
      for (let k = 0; k < lines.length; k++) {
        if (lines[k].includes("-->")) {
          timeIdx = k;
          break;
        }
      }
      if (timeIdx === -1) continue;
      const cueId = timeIdx > 0 ? lines.slice(0, timeIdx).join("\n") : null;
      const timingLine = lines[timeIdx];
      const tm = /^(\S+)\s+-->\s+(\S+)(.*)$/.exec(timingLine);
      if (!tm) continue;
      const startMs = parseVttTimeMs(tm[1]);
      const endMs = parseVttTimeMs(tm[2]);
      const text = normalizeInlineText(lines.slice(timeIdx + 1).join("\n"));
      if (!text) continue;
      cues.push({
        startMs,
        endMs,
        durMs: Math.max(0, endMs - startMs),
        cueId,
        timingLine,
        text,
      });
    }
    return { format: "vtt", header, cues };
  }

  function serializeVtt(parsed, cues) {
    const out = [parsed.header];
    for (let i = 0; i < cues.length; i++) {
      const c = cues[i];
      const part = [];
      if (c.cueId) part.push(c.cueId);
      part.push(c.timingLine);
      part.push(c.text);
      out.push(part.join("\n"));
    }
    return out.join("\n\n") + "\n";
  }

  function parseSubtitle(format, body) {
    if (format === "json3") return parseJson3(body);
    if (format === "vtt") return parseVtt(body);
    if (format === "srv1") return parseSrv1Xml(body);
    if (format === "srv3") return parseSrv3Xml(body);
    return { format: "unknown", cues: [] };
  }

  function serializeSubtitle(parsed, cues) {
    if (parsed.format === "json3") return serializeJson3(parsed, cues);
    if (parsed.format === "vtt") return serializeVtt(parsed, cues);
    if (parsed.format === "srv1") return serializeSrv1Xml(cues);
    if (parsed.format === "srv3") return serializeSrv3Xml(parsed, cues);
    return null;
  }

  // --- Cue Alignment & Dual Combining ---

  function overlapDuration(a, b) {
    const start = Math.max(a.startMs, b.startMs);
    const end = Math.min(a.endMs || a.startMs, b.endMs || b.startMs);
    return Math.max(0, end - start);
  }

  function findMatchingCueIndex(targetCue, candidates, hintIdx, toleranceMs) {
    if (!candidates || candidates.length === 0) return -1;
    let bestIdx = -1;
    let bestScore = -1;
    let bestDiff = Infinity;

    const startSearch = Math.max(0, hintIdx - 1);
    const endSearch = Math.min(candidates.length - 1, hintIdx + 4);
    for (let j = startSearch; j <= endSearch; j++) {
      const cand = candidates[j];
      const diff = Math.abs(targetCue.startMs - cand.startMs);
      const ov = overlapDuration(targetCue, cand);
      if (diff <= toleranceMs || ov > 0) {
        const score = ov > 0 ? 100000 + ov - diff : 1000 - diff;
        if (score > bestScore || (score === bestScore && diff < bestDiff)) {
          bestScore = score;
          bestDiff = diff;
          bestIdx = j;
        }
      }
    }
    return bestIdx;
  }

  function formatDualText(origText, myText, subtitleMode) {
    const origNorm = String(origText || "").trim().normalize("NFC");
    const myNorm = String(myText || "").trim().normalize("NFC");
    if (!myNorm) return origNorm;
    if (!origNorm || subtitleMode === "my_only") return myNorm;
    if (origNorm === myNorm) return myNorm;
    if (subtitleMode === "dual_my_top") return myNorm + "\n" + origNorm;
    return origNorm + "\n" + myNorm;
  }

  function alignAndMergeCues(baseCues, secondaryCues, opts) {
    const mode = opts.subtitleMode || "dual_orig_top";
    const isSecondaryMyanmar = Boolean(opts.secondaryIsMyanmar);
    let hint = 0;

    return baseCues.map((baseCue, idx) => {
      const matchIdx = secondaryCues
        ? findMatchingCueIndex(baseCue, secondaryCues, hint, ALIGN_TOLERANCE_MS)
        : -1;
      if (matchIdx !== -1) hint = matchIdx;
      const otherText = matchIdx !== -1 ? secondaryCues[matchIdx].text : "";
      const origText = isSecondaryMyanmar ? baseCue.text : otherText;
      const myText = isSecondaryMyanmar ? (otherText || baseCue.text) : baseCue.text;
      return Object.assign({}, baseCue, {
        text: formatDualText(origText, myText, mode),
      });
    });
  }

  // --- Google Translate (Myanmar Unicode NFC) ---

  function parseGoogleTranslateResponse(bodyStr) {
    const data = JSON.parse(bodyStr);
    if (Array.isArray(data)) {
      if (Array.isArray(data[0])) {
        if (typeof data[0][0] === "string") {
          return data[0][0];
        }
        return data[0].map((seg) => (Array.isArray(seg) && typeof seg[0] === "string" ? seg[0] : "")).join("");
      }
      if (typeof data[0] === "string") {
        return data[0];
      }
    }
    if (data && Array.isArray(data.sentences)) {
      return data.sentences.map((s) => (s && typeof s.trans === "string" ? s.trans : "")).join("");
    }
    throw new Error("Unexpected Google Translate payload");
  }

  function buildTranslateRequests(q, sl) {
    const encSl = encodeURIComponent(sl);
    const encQ = encodeURIComponent(q);
    return [
      {
        url:
          "https://translate.google.com/translate_a/single?client=it&dt=t&dj=1&hl=en&ie=UTF-8&oe=UTF-8&sl=" +
          encSl +
          "&tl=" +
          MY_CODE +
          "&q=" +
          encQ,
        timeout: HTTP_TIMEOUT_MS,
        headers: {
          Accept: "*/*",
          "User-Agent": TRANSLATE_IOS_UA,
        },
      },
      {
        url:
          "https://translate.googleapis.com/translate_a/single?client=gtx&dt=t&sl=" +
          encSl +
          "&tl=" +
          MY_CODE +
          "&q=" +
          encQ,
        timeout: HTTP_TIMEOUT_MS,
        headers: {
          Accept: "*/*",
          Referer: "https://translate.google.com/",
          "User-Agent": DESKTOP_UA,
        },
      },
      {
        url:
          "https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=" +
          encSl +
          "&tl=" +
          MY_CODE +
          "&q=" +
          encQ,
        timeout: HTTP_TIMEOUT_MS,
        headers: {
          Accept: "*/*",
          "User-Agent": DESKTOP_UA,
        },
      },
    ];
  }

  async function requestTranslateWithFallback(q, sl, httpGet) {
    const candidates = buildTranslateRequests(q, sl);
    let lastErr = null;
    for (let i = 0; i < candidates.length; i++) {
      try {
        const res = await httpGet(candidates[i]);
        if (!res || (res.status && res.status >= 400) || !res.body) {
          lastErr = new Error("Translate HTTP error: " + (res ? res.status : "empty"));
          continue;
        }
        return parseGoogleTranslateResponse(res.body);
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error("All translate endpoints failed");
  }

  async function translateBatchExact(lines, sourceLang, httpGet) {
    if (lines.length === 0) return [];
    const sl = sourceLang && !isBurmeseCode(sourceLang) ? String(sourceLang).split(/[-_]/)[0] : "auto";
    const q = lines.join("\n");
    const translated = await requestTranslateWithFallback(q, sl, httpGet);

    if (lines.length === 1) {
      return [translated.replace(/[\r\n]+/g, " ").trim().normalize("NFC")];
    }

    const splitLines = translated.split(/\r?\n/);
    if (splitLines.length === lines.length) {
      return splitLines.map((s) => s.trim().normalize("NFC"));
    }

    // Binary split recovery ensures 1:1 cue mapping if Google collapsed/split a delimiter
    const mid = Math.ceil(lines.length / 2);
    const left = await translateBatchExact(lines.slice(0, mid), sourceLang, httpGet);
    const right = await translateBatchExact(lines.slice(mid), sourceLang, httpGet);
    return left.concat(right);
  }

  async function translateCueTextsToMyanmar(rawTexts, sourceLang, httpGet, cacheCtx) {
    const store = cacheCtx && cacheCtx.store ? cacheCtx.store : null;
    const videoId = cacheCtx && cacheCtx.videoId ? cacheCtx.videoId : null;
    const diskCached = store && videoId ? loadTransCache(store, videoId) : {};

    const uniqueMap = new Map();
    const uncachedOrder = [];
    for (let i = 0; i < rawTexts.length; i++) {
      const normalized = String(rawTexts[i] || "").replace(/[\r\n]+/g, " ").trim();
      if (!normalized || uniqueMap.has(normalized)) continue;
      if (Object.prototype.hasOwnProperty.call(diskCached, normalized) && diskCached[normalized]) {
        uniqueMap.set(normalized, diskCached[normalized]);
      } else {
        uniqueMap.set(normalized, "");
        uncachedOrder.push(normalized);
      }
    }

    if (uncachedOrder.length > 0) {
      const batches = [];
      let current = [];
      let currentLen = 0;
      for (let i = 0; i < uncachedOrder.length; i++) {
        const item = uncachedOrder[i];
        const encLen = encodeURIComponent(item + "\n").length;
        if (current.length > 0 && (currentLen + encLen > MAX_BATCH_ENCODED_LEN || current.length >= MAX_BATCH_LINES)) {
          batches.push(current);
          current = [];
          currentLen = 0;
        }
        current.push(item);
        currentLen += encLen;
      }
      if (current.length > 0) batches.push(current);

      const newlyTranslated = new Map();
      const deadlineMs = Date.now() + SCRIPT_DEADLINE_MS;
      let cursor = 0;
      const workerCount = Math.min(TRANSLATE_CONCURRENCY, batches.length);

      async function worker() {
        while (cursor < batches.length) {
          const idx = cursor++;
          const batch = batches[idx];
          if (Date.now() > deadlineMs) {
            for (let k = 0; k < batch.length; k++) uniqueMap.set(batch[k], batch[k]);
            continue;
          }
          try {
            const out = await translateBatchExact(batch, sourceLang, httpGet);
            for (let k = 0; k < batch.length; k++) {
              const val = out[k] || batch[k];
              uniqueMap.set(batch[k], val);
              if (val !== batch[k]) newlyTranslated.set(batch[k], val);
            }
          } catch (_err) {
            for (let k = 0; k < batch.length; k++) uniqueMap.set(batch[k], batch[k]);
          }
        }
      }

      const workers = [];
      for (let w = 0; w < workerCount; w++) workers.push(worker());
      await Promise.all(workers);

      if (store && videoId && newlyTranslated.size > 0) {
        saveTransCache(store, videoId, newlyTranslated);
      }
    }

    return rawTexts.map((raw) => {
      const normalized = String(raw || "").replace(/[\r\n]+/g, " ").trim();
      if (!normalized) return "";
      return uniqueMap.get(normalized) || raw;
    });
  }

  // --- Request & Response Handlers ---

  function normalizeOpts(rawOpts) {
    let parsed = rawOpts;
    if (typeof parsed === "string") {
      try {
        parsed = JSON.parse(parsed);
      } catch (_e) {
        parsed = {};
      }
    }
    const obj = parsed && typeof parsed === "object" ? parsed : {};
    const subMode = ["dual_orig_top", "dual_my_top", "my_only"].includes(obj.subtitleMode)
      ? obj.subtitleMode
      : "dual_orig_top";
    const transMode = ["hybrid", "google_only", "youtube_only"].includes(obj.translationMode)
      ? obj.translationMode
      : "hybrid";
    const autoMyanmar =
      typeof obj.autoMyanmar === "boolean"
        ? obj.autoMyanmar
        : String(obj.autoMyanmar || "true").toLowerCase() !== "false";
    return {
      subtitleMode: subMode,
      translationMode: transMode,
      autoMyanmar,
    };
  }

  function handleRequest(req, rawOpts, rawStore) {
    if (!req || !req.url) return {};
    const opts = normalizeOpts(rawOpts);
    const store = makeStore(rawStore);

    if (getHeaderCI(req.headers, INTERNAL_HEADER)) {
      return { headers: stripHeaderCI(req.headers, INTERNAL_HEADER) };
    }

    const videoId = getQueryParam(req.url, "v");
    const lang = getQueryParam(req.url, "lang");
    const tlang = getQueryParam(req.url, "tlang");

    if (videoId && lang && !isBurmeseCode(lang)) {
      saveVideoMeta(store, videoId, { lang });
    }

    if (isBurmeseCode(lang)) return {};

    let nextUrl = null;
    if (opts.translationMode === "google_only") {
      if (tlang && isBurmeseCode(tlang)) {
        if (videoId) saveVideoMeta(store, videoId, { lang: lang || "", forceGoogle: true });
        nextUrl = removeQueryParam(req.url, "tlang");
      } else if (!tlang && opts.autoMyanmar && lang && videoId) {
        saveVideoMeta(store, videoId, { lang, forceGoogle: true });
      }
    } else if (!tlang && opts.autoMyanmar && lang) {
      nextUrl = setQueryParam(req.url, "tlang", MY_CODE);
    }

    const effectiveUrl = nextUrl || req.url;
    const out = {};
    if (nextUrl && nextUrl !== req.url) out.url = nextUrl;

    if (getQueryParam(effectiveUrl, "tlang") && !getHeaderCI(req.headers, "cookie")) {
      const cachedCookie = readCachedWebCookies(store);
      if (cachedCookie) {
        const hdrs = Object.assign({}, sanitizeRequestHeaders(req.headers), {
          Cookie: cachedCookie,
          "User-Agent": DESKTOP_UA,
        });
        out.headers = hdrs;
      }
    }

    return out;
  }

  function defaultHttpGet(req) {
    return new Promise((resolve, reject) => {
      if (typeof $httpClient === "undefined") {
        reject(new Error("$httpClient unavailable"));
        return;
      }
      $httpClient.get(req, (err, resp, data) => {
        if (err) {
          reject(err);
          return;
        }
        resolve({
          status: resp ? resp.status ?? resp.statusCode ?? 200 : 200,
          headers: (resp && resp.headers) || {},
          body: data,
        });
      });
    });
  }

  const REQUIRED_WEB_COOKIES = ["YSC", "VISITOR_INFO1_LIVE", "VISITOR_PRIVACY_METADATA", "__Secure-ROLLOUT_TOKEN"];

  function extractWebCookieHeader(headers) {
    const rawSetCookie = getHeaderCI(headers, "set-cookie");
    if (!rawSetCookie) return null;
    const rawStr = Array.isArray(rawSetCookie) ? rawSetCookie.join(", ") : String(rawSetCookie);
    const items = rawStr.split(/,(?=\s*[^=;,\s]+=)/);
    const picked = new Map();
    let minExpires = Infinity;
    for (let i = 0; i < items.length; i++) {
      const pair = items[i].trim().split(";", 1)[0];
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const val = pair.slice(eq + 1).trim();
      if (REQUIRED_WEB_COOKIES.includes(name) && val) {
        picked.set(name, pair);
        const expMatch = /;\s*expires=([^;]+)/i.exec(items[i]);
        if (expMatch) {
          const ts = Date.parse(expMatch[1].trim());
          if (Number.isFinite(ts)) minExpires = Math.min(minExpires, ts);
        }
      }
    }
    if (picked.size === 0) return null;
    return {
      cookie: Array.from(picked.values()).join("; "),
      expires: Number.isFinite(minExpires) ? minExpires : Date.now() + 6 * 3600 * 1000,
    };
  }

  async function fetchWebCookies(store, httpGet) {
    const cached = readCachedWebCookies(store);
    if (cached) return cached;
    try {
      const swResp = await httpGet({
        url: "https://www.youtube.com/sw.js",
        timeout: HTTP_TIMEOUT_MS,
        headers: {
          "User-Agent": DESKTOP_UA,
          Referer: "https://www.youtube.com/",
          Accept: "*/*",
          "Accept-Language": "en-US,en;q=0.9",
        },
      });
      if (!swResp || (swResp.status && swResp.status >= 400)) return null;
      const extracted = extractWebCookieHeader(swResp.headers);
      if (!extracted) return null;
      try {
        store.write(JSON.stringify(extracted), COOKIE_CACHE_KEY);
      } catch (_e) {
        // Ignore storage write failure
      }
      return extracted.cookie;
    } catch (_err) {
      return null;
    }
  }

  function isValidTimedTextResponse(url, resp) {
    if (!resp || (resp.status && resp.status >= 400) || !resp.body) return false;
    return detectFormat(url, resp.headers, resp.body) !== "html";
  }

  async function fetchTimedTextSafe(targetUrl, reqHeaders, httpGet, store) {
    const cleanHeaders = Object.assign(sanitizeRequestHeaders(reqHeaders), {
      [INTERNAL_HEADER]: "1",
    });
    let resp = null;
    try {
      resp = await httpGet({ url: targetUrl, timeout: HTTP_TIMEOUT_MS, headers: cleanHeaders });
    } catch (_err) {
      resp = null;
    }
    if (isValidTimedTextResponse(targetUrl, resp)) return resp;

    const webCookie = await fetchWebCookies(store, httpGet);
    if (!webCookie) return null;
    const retryHeaders = Object.assign({}, cleanHeaders, {
      Cookie: webCookie,
      "User-Agent": DESKTOP_UA,
    });
    try {
      const retryResp = await httpGet({ url: targetUrl, timeout: HTTP_TIMEOUT_MS, headers: retryHeaders });
      return isValidTimedTextResponse(targetUrl, retryResp) ? retryResp : null;
    } catch (_err) {
      return null;
    }
  }

  async function fetchOriginalTimedText(reqUrl, reqHeaders, httpGet, store) {
    const origUrl = removeQueryParam(reqUrl, "tlang");
    return fetchTimedTextSafe(origUrl, reqHeaders, httpGet, store);
  }

  function buildCandidateOrigUrlFromMy(reqUrl, cachedMeta) {
    if (cachedMeta && cachedMeta.origUrl) {
      const fmt = getQueryParam(reqUrl, "fmt") || getQueryParam(reqUrl, "format");
      let url = cachedMeta.origUrl;
      if (fmt && !getQueryParam(url, "fmt") && !getQueryParam(url, "format")) {
        const key = getQueryParam(reqUrl, "format") ? "format" : "fmt";
        url = setQueryParam(url, key, fmt);
      }
      return url;
    }
    const sparams = (getQueryParam(reqUrl, "sparams") || "").split(",");
    if (sparams.includes("lang")) return null;
    const fallbackLang = (cachedMeta && cachedMeta.origLang && !isBurmeseCode(cachedMeta.origLang)) ? cachedMeta.origLang : "en";
    return setQueryParam(removeQueryParam(reqUrl, "tlang"), "lang", fallbackLang);
  }

  async function translateAndBuildResponse(parsedOrig, sourceLang, opts, httpGet, store, videoId, origHeaders) {
    const translated = await translateCueTextsToMyanmar(
      parsedOrig.cues.map((c) => c.text),
      sourceLang,
      httpGet,
      { store, videoId }
    );
    const merged = parsedOrig.cues.map((c, idx) =>
      Object.assign({}, c, {
        text: formatDualText(c.text, translated[idx], opts.subtitleMode),
      })
    );
    const serialized = serializeSubtitle(parsedOrig, merged);
    return serialized ? buildSubtitleResponse(origHeaders, parsedOrig.format, serialized) : {};
  }

  async function handleResponse(req, res, rawOpts, deps) {
    if (!req || !req.url || !res) return {};
    const opts = normalizeOpts(rawOpts);
    const store = makeStore(deps && deps.store);
    const httpGet = (deps && deps.httpGet) || defaultHttpGet;

    if (getHeaderCI(req.headers, INTERNAL_HEADER)) return {};

    const videoId = getQueryParam(req.url, "v");
    const lang = getQueryParam(req.url, "lang");
    const tlang = getQueryParam(req.url, "tlang");
    const cachedMeta = getVideoMeta(store, videoId);
    const sourceLang = (!isBurmeseCode(lang) ? lang : null) || (cachedMeta && !isBurmeseCode(cachedMeta.origLang || cachedMeta.lang) ? (cachedMeta.origLang || cachedMeta.lang) : null) || "auto";

    // Native Burmese track: fetch original track to compose DualSub if not my_only
    if (isBurmeseCode(lang) && !tlang) {
      if (!isValidTimedTextResponse(req.url, res)) return {};
      const myParsed = parseSubtitle(detectFormat(req.url, res.headers, res.body), res.body);
      if (myParsed.cues.length === 0) return {};
      if (opts.subtitleMode !== "my_only") {
        const origCandidateUrl = buildCandidateOrigUrlFromMy(req.url, cachedMeta);
        if (origCandidateUrl) {
          const origResp = await fetchTimedTextSafe(origCandidateUrl, req.headers, httpGet, store);
          if (origResp) {
            const origParsed = parseSubtitle(detectFormat(origCandidateUrl, origResp.headers, origResp.body), origResp.body);
            if (origParsed.cues.length > 0) {
              const merged = alignAndMergeCues(origParsed.cues, myParsed.cues, {
                subtitleMode: opts.subtitleMode,
                secondaryIsMyanmar: true,
              });
              const serialized = serializeSubtitle(origParsed, merged);
              if (serialized) return buildSubtitleResponse(res.headers, origParsed.format, serialized);
            }
          }
        }
      }
      const out = serializeSubtitle(myParsed, myParsed.cues);
      return out ? buildSubtitleResponse(res.headers, myParsed.format, out) : {};
    }

    const requestedMyanmar = isBurmeseCode(tlang);
    const wantsGoogleForOrig =
      !tlang &&
      !isBurmeseCode(lang) &&
      ((opts.translationMode === "google_only" && (opts.autoMyanmar || (cachedMeta && cachedMeta.forceGoogle))) ||
        false);

    if (!requestedMyanmar && !wantsGoogleForOrig) {
      return {};
    }

    // Direct translation path when response is already the original track (google_only mode)
    if (!requestedMyanmar && wantsGoogleForOrig) {
      let origResp = isValidTimedTextResponse(req.url, res) ? res : null;
      if (!origResp) {
        origResp = await fetchOriginalTimedText(req.url, req.headers, httpGet, store);
        if (!origResp) return {};
      }
      const parsedOrig = parseSubtitle(detectFormat(req.url, origResp.headers, origResp.body), origResp.body);
      if (parsedOrig.cues.length === 0) return {};
      return translateAndBuildResponse(parsedOrig, sourceLang, opts, httpGet, store, videoId, res.headers);
    }

    // Requested tlang=my path
    let myParsed = isValidTimedTextResponse(req.url, res)
      ? parseSubtitle(detectFormat(req.url, res.headers, res.body), res.body)
      : { format: "unknown", cues: [] };

    if (opts.translationMode !== "google_only" && myParsed.cues.length > 0) {
      if (opts.subtitleMode === "my_only") {
        const cleaned = myParsed.cues.map((c) =>
          Object.assign({}, c, { text: String(c.text || "").trim().normalize("NFC") })
        );
        const serialized = serializeSubtitle(myParsed, cleaned);
        return serialized ? buildSubtitleResponse(res.headers, myParsed.format, serialized) : {};
      }
      const origResp = await fetchOriginalTimedText(req.url, req.headers, httpGet, store);
      if (!origResp) {
        const serialized = serializeSubtitle(myParsed, myParsed.cues);
        return serialized ? buildSubtitleResponse(res.headers, myParsed.format, serialized) : {};
      }
      const origParsed = parseSubtitle(
        detectFormat(removeQueryParam(req.url, "tlang"), origResp.headers, origResp.body),
        origResp.body
      );
      if (origParsed.cues.length === 0) {
        const serialized = serializeSubtitle(myParsed, myParsed.cues);
        return serialized ? buildSubtitleResponse(res.headers, myParsed.format, serialized) : {};
      }
      const merged = alignAndMergeCues(origParsed.cues, myParsed.cues, {
        subtitleMode: opts.subtitleMode,
        secondaryIsMyanmar: true,
      });
      const serialized = serializeSubtitle(origParsed, merged);
      return serialized ? buildSubtitleResponse(res.headers, origParsed.format, serialized) : {};
    }

    // Fallback to Google Translate (when YouTube tlang=my returns 429/empty or google_only)
    if (opts.translationMode === "youtube_only") return {};

    const origResp = await fetchOriginalTimedText(req.url, req.headers, httpGet, store);
    if (!origResp) return {};
    const origParsed = parseSubtitle(
      detectFormat(removeQueryParam(req.url, "tlang"), origResp.headers, origResp.body),
      origResp.body
    );
    if (origParsed.cues.length === 0) return {};

    return translateAndBuildResponse(origParsed, sourceLang, opts, httpGet, store, videoId, res.headers);
  }

  function runLoon() {
    if (typeof $request === "undefined" || typeof $done !== "function") return;
    const arg = typeof $argument !== "undefined" ? $argument : {};
    if (typeof $response === "undefined") {
      try {
        $done(handleRequest($request, arg));
      } catch (err) {
        if (typeof console !== "undefined") console.log("[YT-Myanmar] timedtext req error: " + err);
        $done({});
      }
      return;
    }

    handleResponse($request, $response, arg)
      .then((result) => $done(result || {}))
      .catch((err) => {
        if (typeof console !== "undefined") console.log("[YT-Myanmar] timedtext res error: " + err);
        $done({});
      });
  }

  const exported = {
    getQueryParam,
    removeQueryParam,
    setQueryParam,
    parseSubtitle,
    serializeSubtitle,
    alignAndMergeCues,
    translateCueTextsToMyanmar,
    handleRequest,
    handleResponse,
    normalizeOpts,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = exported;
  }
  if (typeof $request !== "undefined") {
    runLoon();
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
