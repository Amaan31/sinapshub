// Sinaps Hub — penyimpanan lokal tab Hub.
// - Data biasa (label, tugas, stok konten, riwayat) disimpan di localStorage WebView app.
// - Media avatar besar (video/GIF) disimpan di IndexedDB.
// - PIN disimpan sebagai hash PBKDF2 (bukan teks asli).
// - Brankas kunci API (InstaBox, Kaggle, dll.) dienkripsi AES-GCM dengan kunci turunan PIN;
//   tanpa PIN brankas tidak bisa dibuka.

import { invoke } from "./invoke-i18n";

const PREFIX = "sinaps.";

export function loadJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as T;
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

export function saveJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch (err) {
    console.warn("[sinaps] save failed", key, err);
  }
}

export function uid(prefix = ""): string {
  const rnd = crypto.getRandomValues(new Uint8Array(8));
  return prefix + Array.from(rnd, (b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- IndexedDB untuk blob avatar ----------
const DB_NAME = "sinaps-media";
const STORE = "blobs";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function putBlob(key: string, blob: Blob): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(blob, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

export async function getBlob(key: string): Promise<Blob | null> {
  const db = await openDb();
  const out = await new Promise<Blob | null>((resolve, reject) => {
    const tx = db.transaction(STORE, "readonly");
    const req = tx.objectStore(STORE).get(key);
    req.onsuccess = () => resolve((req.result as Blob | undefined) ?? null);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return out;
}

export async function deleteBlob(key: string): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
  db.close();
}

// ---------- PIN & brankas terenkripsi ----------
const enc = new TextEncoder();
const dec = new TextDecoder();

function b64(bytes: Uint8Array): string {
  let s = "";
  bytes.forEach((b) => (s += String.fromCharCode(b)));
  return btoa(s);
}

function unb64(text: string): Uint8Array {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

async function deriveBits(pin: string, salt: Uint8Array, usage: "hash" | "key"): Promise<ArrayBuffer> {
  const base = await crypto.subtle.importKey("raw", enc.encode(`${usage}:${pin}`), "PBKDF2", false, [
    "deriveBits",
  ]);
  return crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations: 150_000 },
    base,
    256
  );
}

interface PinRecord {
  salt: string;
  hash: string;
}

export function hasPin(): boolean {
  return Boolean(loadJson<PinRecord | null>("pin", null));
}

export function isValidPinFormat(pin: string): boolean {
  if (!/^\d{6}$/.test(pin)) return false;
  if (/^(\d)\1{5}$/.test(pin)) return false;
  if ("0123456789".includes(pin) || "9876543210".includes(pin)) return false;
  return true;
}

export async function setPin(pin: string): Promise<void> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = new Uint8Array(await deriveBits(pin, salt, "hash"));
  saveJson("pin", { salt: b64(salt), hash: b64(hash) } satisfies PinRecord);
}

export async function verifyPin(pin: string): Promise<boolean> {
  const rec = loadJson<PinRecord | null>("pin", null);
  if (!rec) return false;
  const hash = new Uint8Array(await deriveBits(pin, unb64(rec.salt), "hash"));
  return b64(hash) === rec.hash;
}

interface VaultRecord {
  salt: string;
  iv: string;
  data: string;
}

let vaultCache: Record<string, string> | null = null;
let vaultPin: string | null = null;

export function vaultUnlocked(): boolean {
  return vaultCache !== null;
}

/** PIN sesi yang membuka brankas, hanya selama brankas terbuka. Dipakai membuka kunci ADB
 *  backend tanpa meminta PIN kedua kali dalam sesi yang sama; tidak pernah disimpan ke disk. */
export function vaultSessionPin(): string | null {
  return vaultCache !== null ? vaultPin : null;
}

export function lockVault(): void {
  vaultCache = null;
  vaultPin = null;
}

async function vaultKey(pin: string, salt: Uint8Array): Promise<CryptoKey> {
  const bits = await deriveBits(pin, salt, "key");
  return crypto.subtle.importKey("raw", bits, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function unlockVault(pin: string): Promise<boolean> {
  if (!(await verifyPin(pin))) return false;
  const rec = loadJson<VaultRecord | null>("vault", null);
  if (!rec) {
    vaultCache = {};
    vaultPin = pin;
    return true;
  }
  try {
    const key = await vaultKey(pin, unb64(rec.salt));
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: unb64(rec.iv) as BufferSource },
      key,
      unb64(rec.data) as BufferSource
    );
    vaultCache = JSON.parse(dec.decode(plain)) as Record<string, string>;
    vaultPin = pin;
    return true;
  } catch {
    return false;
  }
}

async function persistVault(): Promise<void> {
  if (!vaultCache || !vaultPin) return;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await vaultKey(vaultPin, salt);
  const data = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(JSON.stringify(vaultCache)))
  );
  saveJson("vault", { salt: b64(salt), iv: b64(iv), data: b64(data) } satisfies VaultRecord);
}

export function vaultGet(name: string): string | null {
  return vaultCache?.[name] ?? null;
}

export function vaultNames(): string[] {
  return vaultCache ? Object.keys(vaultCache) : [];
}

export async function vaultSet(name: string, value: string | null): Promise<void> {
  if (!vaultCache) throw new Error("vault locked");
  if (value === null || value === "") delete vaultCache[name];
  else vaultCache[name] = value;
  await persistVault();
}

/** Ganti PIN: data brankas dienkripsi ulang dengan PIN baru. */
export async function changePin(oldPin: string, newPin: string): Promise<boolean> {
  const hadPin = hasPin();
  if (hadPin) {
    if (!(await unlockVault(oldPin))) return false;
  } else {
    vaultCache = {};
  }
  await setPin(newPin);
  vaultPin = newPin;
  await persistVault();
  // Salinan pemeriksa PIN di backend (dipakai salin/ganti token MCP dan membuka kunci ADB).
  // Gelombang V: kegagalan sinkron dulu hanya console.warn sehingga catatan PIN frontend dan
  // backend bisa beda diam-diam lalu PIN yang benar ditolak "PIN salah" di Kendalikan. Sekarang
  // dicoba perbaiki sekali (PIN lama sudah terbukti lewat unlockVault di atas); bila tetap gagal,
  // galat dilempar supaya pengguna tahu, bukan diam.
  try {
    await invoke<boolean>("sinaps_mcpm_pin_sync", { pin: newPin, oldPin: hadPin ? oldPin : null });
  } catch (e) {
    try {
      await invoke<boolean>("sinaps_mcpm_pin_repair", { pin: newPin });
    } catch {
      throw new Error("PIN_BACKEND_SYNC_FAILED");
    }
    console.warn("sinaps_mcpm_pin_sync diperbaiki lewat pin_repair", e);
  }
  return true;
}
