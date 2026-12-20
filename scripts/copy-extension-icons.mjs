// Sinaps Hub: ikon biner dibangkitkan Tauri CLI dari logo SVG pilihan Amaan
// saat postinstall, lalu ukuran yang sama disalin untuk ekstensi/web.
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const copies = [
  ["src-tauri/icons/32x32.png", "browser-extension/icons/32.png"],
  ["src-tauri/icons/64x64.png", "browser-extension/icons/64.png"],
  ["src-tauri/icons/128x128.png", "browser-extension/icons/128.png"],
  ["src-tauri/icons/icon.png", "public/logos/app-logo.png"],
  ["src-tauri/icons/icon.png", "website/assets/app-logo.png"],
];

for (const [from, to] of copies) {
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
}
