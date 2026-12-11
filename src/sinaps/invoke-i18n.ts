// Pembungkus invoke Tauri: pesan error dari backend Rust (string Mandarin) diterjemahkan
// ke bahasa app sebelum sampai ke kode UI. Nilai sukses dan error non-string tidak diubah.
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import type { InvokeArgs, InvokeOptions } from "@tauri-apps/api/core";
import { tBackend } from "../i18n";

export function invoke<T>(cmd: string, args?: InvokeArgs, options?: InvokeOptions): Promise<T> {
  return tauriInvoke<T>(cmd, args, options).catch((err: unknown) => {
    throw typeof err === "string" ? tBackend(err) : err;
  });
}
