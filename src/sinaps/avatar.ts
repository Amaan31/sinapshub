// Sinaps Hub — avatar akun: dari akun, upload + crop, pilih galeri, bikinan AI, bisa bergerak.
import { invoke } from "@tauri-apps/api/core";
import { escapeHtml, t } from "../i18n";
import type { AccountRecord } from "../types";
import { deleteBlob, getBlob, loadJson, putBlob, saveJson, uid } from "./store";

export type AvatarSource = "account" | "upload" | "gallery" | "ai";

export interface AvatarOverride {
  source: AvatarSource;
  /** Gambar diam (data URL) — untuk video ini adalah frame pertama (poster). */
  dataUrl?: string;
  /** Kunci blob video/GIF di IndexedDB bila avatar bergerak dari upload. */
  videoKey?: string;
  videoMime?: string;
  /** Gerak halus otomatis (napas/goyang pelan) untuk gambar diam. */
  motion: boolean;
}

const KEY = "avatars";
let overrides: Record<string, AvatarOverride> = loadJson(KEY, {});

export function accKey(acc: { providerId: string; uuid: string }): string {
  return `${acc.providerId}:${acc.uuid}`;
}

export function getAvatarOverride(acc: { providerId: string; uuid: string }): AvatarOverride | null {
  return overrides[accKey(acc)] ?? null;
}

/** Dipakai resolveAccountAvatarUrl() di main.ts. null = pakai avatar dari akun (bawaan). */
export function avatarOverrideUrl(acc: { providerId?: string; uuid?: string } | null | undefined): string | null {
  if (!acc?.providerId || !acc.uuid) return null;
  const o = overrides[`${acc.providerId}:${acc.uuid}`];
  if (!o || o.source === "account") return null;
  return o.dataUrl ?? null;
}

export async function setAvatarOverride(acc: { providerId: string; uuid: string }, next: AvatarOverride | null): Promise<void> {
  const k = accKey(acc);
  const prev = overrides[k];
  if (prev?.videoKey && prev.videoKey !== next?.videoKey) {
    await deleteBlob(prev.videoKey).catch(() => undefined);
  }
  if (next) overrides[k] = next;
  else delete overrides[k];
  saveJson(KEY, overrides);
  rebuildIndex();
}

// ---------- Indeks src -> perilaku, untuk menghidupkan avatar setelah main.ts merender ----------
const motionSrcs = new Set<string>();
const videoBySrc = new Map<string, { key: string; mime: string }>();

function rebuildIndex(): void {
  motionSrcs.clear();
  videoBySrc.clear();
  for (const o of Object.values(overrides)) {
    if (!o.dataUrl) continue;
    if (o.motion) motionSrcs.add(o.dataUrl);
    if (o.videoKey) videoBySrc.set(o.dataUrl, { key: o.videoKey, mime: o.videoMime ?? "video/mp4" });
  }
}
rebuildIndex();

const blobUrlCache = new Map<string, string>();
async function blobUrl(key: string): Promise<string | null> {
  const cached = blobUrlCache.get(key);
  if (cached) return cached;
  const blob = await getBlob(key);
  if (!blob) return null;
  const url = URL.createObjectURL(blob);
  blobUrlCache.set(key, url);
  return url;
}

// Video hanya diputar saat kelihatan di layar (hemat RAM/baterai).
const visibility = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      const v = e.target as HTMLVideoElement;
      if (e.isIntersecting) void v.play().catch(() => undefined);
      else v.pause();
    }
  },
  { threshold: 0.1 }
);

function reducedMotion(): boolean {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

// Video avatar asli dari akun (mis. avatar Muse yang bergerak). URL dibaca WebView akun di HP dan
// disimpan di sisi Kotlin; diputar hanya di kartu yang kelihatan. Gagal dimuat → kembali ke gambar.
function hydrateRemoteVideos(root: ParentNode): void {
  root.querySelectorAll<HTMLImageElement>("img[data-av-video]").forEach((img) => {
    const url = img.dataset.avVideo ?? "";
    if (!/^https:\/\//i.test(url) || img.dataset.sinapsVideo === "1") return;
    img.dataset.sinapsVideo = "1";
    const v = document.createElement("video");
    v.muted = true;
    v.loop = true;
    v.playsInline = true;
    v.setAttribute("playsinline", "");
    v.preload = "metadata";
    v.poster = img.getAttribute("src") ?? "";
    v.className = `${img.className} sinaps-av-video`;
    v.onerror = () => {
      visibility.unobserve(v);
      if (v.isConnected) v.replaceWith(img);
    };
    v.src = url;
    img.replaceWith(v);
    if (!reducedMotion()) visibility.observe(v);
  });
}

export function hydrateAvatars(root: ParentNode): void {
  hydrateRemoteVideos(root);
  if (motionSrcs.size === 0 && videoBySrc.size === 0) return;
  const imgs = root.querySelectorAll<HTMLImageElement>("img.wx-avatar-img, img.avatar-photo, img.sinaps-av-img");
  imgs.forEach((img) => {
    const src = img.getAttribute("src") ?? "";
    if (!src.startsWith("data:")) return;
    if (motionSrcs.has(src) && !reducedMotion()) img.classList.add("sinaps-av-motion");
    const vid = videoBySrc.get(src);
    if (!vid || img.dataset.sinapsVideo === "1") return;
    img.dataset.sinapsVideo = "1";
    void blobUrl(vid.key).then((url) => {
      if (!url || !img.isConnected) return;
      if (vid.mime === "image/gif" || vid.mime === "image/webp") {
        img.src = url; // GIF/WebP animasi cukup di <img>
        return;
      }
      const v = document.createElement("video");
      v.src = url;
      v.muted = true;
      v.loop = true;
      v.playsInline = true;
      v.setAttribute("playsinline", "");
      v.poster = src;
      v.className = `${img.className} sinaps-av-video`;
      img.replaceWith(v);
      if (!reducedMotion()) visibility.observe(v);
    });
  });
}

let observerStarted = false;
export function startAvatarObserver(): void {
  if (observerStarted) return;
  observerStarted = true;
  const app = document.querySelector("#app");
  if (!app) return;
  const mo = new MutationObserver(() => hydrateAvatars(document));
  mo.observe(app, { childList: true, subtree: true });
}

// ---------- Galeri 12 tokoh ilustrasi buatan sendiri (SVG) ----------
const SKIN = ["#f1c7a3", "#d9a47c", "#b57b52", "#8d5a3b", "#f4d6c1", "#c68e63"];
const HAIR = ["#1d1a19", "#3b2a20", "#6b4428", "#111827", "#a0522d", "#2f2a44"];
const BG = [
  ["#0ea5e9", "#7c3aed"],
  ["#22d3ee", "#0f172a"],
  ["#f472b6", "#7c3aed"],
  ["#34d399", "#0e7490"],
  ["#f59e0b", "#b91c1c"],
  ["#818cf8", "#1e1b4b"],
];

export function galleryAvatar(i: number): string {
  const skin = SKIN[i % SKIN.length];
  const hair = HAIR[(i * 5) % HAIR.length];
  const [b1, b2] = BG[(i * 7) % BG.length];
  const shirt = ["#0f172a", "#1e3a8a", "#065f46", "#7c2d12", "#4c1d95", "#334155"][(i * 3) % 6];
  const style = i % 4;
  const hairPath =
    style === 0
      ? `<path d="M30 46c0-16 9-24 20-24s20 8 20 24c-4-8-10-11-20-11s-16 3-20 11z" fill="${hair}"/>`
      : style === 1
        ? `<path d="M28 50c-2-20 8-29 22-29s24 9 22 29c-3-3-4-12-8-14-6 4-20 4-28 0-4 2-5 11-8 14z" fill="${hair}"/>`
        : style === 2
          ? `<path d="M27 70c-4-30 4-49 23-49s27 19 23 49l-6-2c2-12 0-25-17-25s-19 13-17 25z" fill="${hair}"/>`
          : `<path d="M31 44c2-14 10-21 19-21 11 0 19 7 19 19l-5-3-5 4-5-5-5 5-5-4-5 5z" fill="${hair}"/>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${b1}"/><stop offset="1" stop-color="${b2}"/></linearGradient></defs><rect width="100" height="100" fill="url(#g)"/><path d="M18 100c3-18 15-27 32-27s29 9 32 27z" fill="${shirt}"/><rect x="44" y="60" width="12" height="14" rx="5" fill="${skin}"/><ellipse cx="50" cy="47" rx="18" ry="21" fill="${skin}"/>${hairPath}<circle cx="43" cy="49" r="2" fill="#1f2937"/><circle cx="57" cy="49" r="2" fill="#1f2937"/><path d="M44 58q6 4 12 0" stroke="#7f1d1d" stroke-width="2" fill="none" stroke-linecap="round"/></svg>`;
  return `data:image/svg+xml;base64,${btoa(svg)}`;
}

export const GALLERY_COUNT = 12;

// ---------- Crop gambar ke 256x256 ----------
export async function cropToDataUrl(
  source: CanvasImageSource,
  srcW: number,
  srcH: number,
  zoom: number,
  offX: number,
  offY: number
): Promise<string> {
  const size = 256;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas");
  const base = Math.max(size / srcW, size / srcH) * zoom;
  const w = srcW * base;
  const h = srcH * base;
  ctx.drawImage(source, (size - w) / 2 + offX, (size - h) / 2 + offY, w, h);
  const webp = canvas.toDataURL("image/webp", 0.86);
  return webp.startsWith("data:image/webp") ? webp : canvas.toDataURL("image/png");
}

export function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("image"));
    img.src = url;
  });
}

export function loadVideo(url: string): Promise<HTMLVideoElement> {
  return new Promise((resolve, reject) => {
    const v = document.createElement("video");
    v.muted = true;
    v.playsInline = true;
    v.preload = "auto";
    v.onloadeddata = () => resolve(v);
    v.onerror = () => reject(new Error("video"));
    v.src = url;
  });
}

export async function storeVideoBlob(blob: Blob): Promise<string> {
  const key = uid("av-");
  await putBlob(key, blob);
  return key;
}

// ---------- Avatar bikinan AI (key API gambar milik pengguna) ----------
export async function generateAiAvatar(
  provider: "openai" | "xai",
  apiKey: string,
  prompt: string
): Promise<string> {
  const isOpenAi = provider === "openai";
  const body = isOpenAi
    ? { model: "gpt-image-1", prompt, size: "1024x1024", n: 1 }
    : { model: "grok-2-image", prompt, n: 1, response_format: "b64_json" };
  const res = await invoke<{ status: number; body: string }>("sinaps_http_request", {
    request: {
      method: "POST",
      url: isOpenAi ? "https://api.openai.com/v1/images/generations" : "https://api.x.ai/v1/images/generations",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
  });
  if (res.status < 200 || res.status >= 300) {
    let msg = `HTTP ${res.status}`;
    try {
      msg = (JSON.parse(res.body) as { error?: { message?: string } }).error?.message ?? msg;
    } catch {}
    throw new Error(msg);
  }
  const parsed = JSON.parse(res.body) as { data?: Array<{ b64_json?: string }> };
  const b64 = parsed.data?.[0]?.b64_json;
  if (!b64) throw new Error(t("The service did not return an image"));
  const img = await loadImage(`data:image/png;base64,${b64}`);
  return cropToDataUrl(img, img.naturalWidth, img.naturalHeight, 1, 0, 0);
}

export function renderAvatarPreview(acc: AccountRecord, fallbackUrl: string | null, initial: string): string {
  const o = getAvatarOverride(acc);
  const url = o && o.source !== "account" ? o.dataUrl : fallbackUrl;
  return url
    ? `<img class="sinaps-av-img" src="${escapeHtml(url)}" alt="" />`
    : `<span class="sinaps-av-initial">${escapeHtml(initial)}</span>`;
}
