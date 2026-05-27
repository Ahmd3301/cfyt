import { VideoInfo } from "./types.js";
import { CLIENTS, callPlayerApi, fetchPageHtml, extractApiKey, extractVisitorData, extractSignatureTimestamp } from "./api.js";
import { findDecipherFunc, extractCipherSpec, CipherSpec } from "./cipher.js";
import { parseFormatEntry, buildVideoInfo, deduplicateFormats } from "./formats.js";

const YOUTUBE_RE  = /^(https?:\/\/)?(www\.|m\.)?(youtube\.com|youtu\.be)\//;
const YT_PLAYER_RE = /ytInitialPlayerResponse\s*=\s*/;

const METADATA_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";

function getVideoId(raw: string): string {
  try {
    const u = new URL(raw.trim());
    if (u.hostname === "youtu.be") return u.pathname.slice(1).split("/")[0];
    return u.searchParams.get("v") ?? "";
  } catch { return ""; }
}

function extractPlayerJson(html: string): Record<string, any> | null {
  const match = html.match(YT_PLAYER_RE);
  if (!match) return null;
  let start = match.index! + match[0].length;
  if (html[start] !== "{") return null;
  let depth = 0, inStr = false, escape = false, end = -1;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (escape)            { escape = false; continue; }
    if (ch === "\\" && inStr) { escape = true; continue; }
    if (ch === '"')        { inStr = !inStr; continue; }
    if (inStr) continue;
    if (ch === "{")        depth++;
    else if (ch === "}") { depth--; if (depth === 0) { end = i; break; } }
  }
  if (end === -1) return null;
  try { return JSON.parse(html.slice(start, end + 1)); } catch { return null; }
}

async function loadPlayerJs(ua: string): Promise<{ spec: CipherSpec | null }> {
  try {
    const html = await fetchPageHtml("https://www.youtube.com/watch?v=dQw4w9WgXcQ", ua);
    if (!html) return { spec: null };
    const ytcfgM = html.match(/ytcfg\.set\s*\(\s*({.+?})\s*\)\s*;/);
    if (!ytcfgM) return { spec: null };
    let ytcfg: Record<string, any> = {};
    try { ytcfg = JSON.parse(ytcfgM[1]); } catch { return { spec: null }; }
    const playerUrl: string | undefined = ytcfg?.PLAYER_JS_URL ?? ytcfg?.playerJsUrl;
    if (!playerUrl) return { spec: null };
    const fullUrl = playerUrl.startsWith("http") ? playerUrl : `https://www.youtube.com${playerUrl}`;
    const jsResp = await fetch(fullUrl, { headers: { "User-Agent": ua, "Accept": "*/*" } });
    const jsCode = await jsResp.text();
    const func   = findDecipherFunc(jsCode);
    if (!func) return { spec: null };
    return { spec: extractCipherSpec(func.code) };
  } catch { return { spec: null }; }
}

export async function extractInfo(rawUrl: string): Promise<VideoInfo> {
  if (!YOUTUBE_RE.test(rawUrl.trim())) throw new Error(`Invalid YouTube URL: ${rawUrl}`);
  const videoId = getVideoId(rawUrl);
  if (!videoId) throw new Error("Could not extract video ID from URL");

  const html = await fetchPageHtml(
    `https://www.youtube.com/watch?v=${videoId}&bpctr=9999999999&has_verified=1`,
    METADATA_UA
  );
  if (!html) throw new Error("Failed to fetch YouTube page");

  const apiKey      = await extractApiKey(html)      || "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8";
  const visitorData = await extractVisitorData(html)  || undefined;
  const sts         = await extractSignatureTimestamp(html) || undefined;

  let sigSpec: CipherSpec | null = null;
  try { const pi = await loadPlayerJs(METADATA_UA); sigSpec = pi.spec; } catch {}

  const initialPr  = extractPlayerJson(html);
  const metadataPr: Record<string, any> = {
    videoDetails: initialPr?.videoDetails ?? {},
    microformat:  initialPr?.microformat  ?? {},
  };

  const allFormats = new Map<string, Record<string, any>>();
  let gotApiFormats = false;

  for (const client of CLIENTS) {
    const data = await callPlayerApi({ videoId, client, visitorData, signatureTimestamp: sts, apiKey });
    if (!data) continue;

    if (data.videoDetails && !metadataPr.videoDetails?.title)
      metadataPr.videoDetails = data.videoDetails as Record<string, any>;
    if (data.microformat && !metadataPr.microformat?.playerMicroformatRenderer?.publishDate)
      metadataPr.microformat = data.microformat as Record<string, any>;

    const rawFormats = [
      ...((data.streamingData as Record<string, any>)?.formats         ?? []),
      ...((data.streamingData as Record<string, any>)?.adaptiveFormats ?? []),
    ];

    if (rawFormats.length > 0) {
      for (const f of rawFormats) {
        const fmt = f as Record<string, any>;
        if (!fmt.url && !fmt.signatureCipher && !fmt.cipher) continue;
        const key = `${fmt.itag}-${fmt.mimeType}`;
        const existing = allFormats.get(key);
        if (!existing || (!existing.url && fmt.url) || (existing.signatureCipher && fmt.url))
          allFormats.set(key, fmt);
      }
      gotApiFormats = true;
    }
  }

  if (!gotApiFormats && initialPr?.streamingData) {
    const htmlFormats = [
      ...((initialPr.streamingData as Record<string, any>)?.formats         ?? []),
      ...((initialPr.streamingData as Record<string, any>)?.adaptiveFormats ?? []),
    ];
    for (const f of htmlFormats) {
      const key = `${(f as Record<string, any>).itag}-${(f as Record<string, any>).mimeType}`;
      if (!allFormats.has(key)) allFormats.set(key, f as Record<string, any>);
    }
  }

  if (allFormats.size === 0)
    throw new Error("Could not extract video data. YouTube may be blocking this request.");

  const formats = [...allFormats.values()]
    .map(f => parseFormatEntry(f, "api", sigSpec))
    .filter((f): f is NonNullable<typeof f> => f !== null);

  return buildVideoInfo(metadataPr, videoId, deduplicateFormats(formats));
}

export function isYouTubeUrl(url: string): boolean {
  return YOUTUBE_RE.test(url.trim());
}
