#!/usr/bin/env node
// Unduh proot + loader + dependensi dari repo resmi Termux (hash terpin),
// taruh sebagai jniLibs arm64 agar masuk nativeLibraryDir (boleh dieksekusi, W^X).
// proot GPL-2.0: lihat NOTICE untuk kewajiban source saat publish.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = "https://packages.termux.dev/apt/termux-main/";
const PACKAGES = [
  { file: "pool/main/p/proot/proot_5.1.107.105_aarch64.deb", sha256: "da329490a50b9708d3be17357013cb3cd1c20b84c1849b51d437cb19ea2b1439" },
  { file: "pool/main/libt/libtalloc/libtalloc_2.6.0_aarch64.deb", sha256: "9e1a28ccd53d96cf3f45ee51275f006f642cada4ee551dc38a1a96d4978d753d" },
  { file: "pool/main/liba/libandroid-shmem/libandroid-shmem_0.7_aarch64.deb", sha256: "0da3a24d558b93c92bcf8d611e0826a99ff96e396b148e6cdf33b47c47c57ff6" },
];
const WANTED = {
  proot: "libproot.so",
  loader: "libproot-loader.so",
  "libtalloc.so.2": "libtalloc.so",
  "libandroid-shmem.so": "libandroid-shmem.so",
};

const outDir = new URL("../src-tauri/gen/android/app/src/main/jniLibs/arm64-v8a/", import.meta.url).pathname;
mkdirSync(outDir, { recursive: true });
const tmp = mkdtempSync(join(tmpdir(), "sinaps-proot-"));
try {
  for (const pkg of PACKAGES) {
    const res = await fetch(BASE + pkg.file);
    if (!res.ok) throw new Error(`unduh ${pkg.file}: HTTP ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    const hash = createHash("sha256").update(bytes).digest("hex");
    if (hash !== pkg.sha256) throw new Error(`hash tidak cocok: ${pkg.file}`);
    const deb = join(tmp, pkg.file.split("/").pop());
    writeFileSync(deb, bytes);
    execFileSync("ar", ["x", deb], { cwd: tmp });
    const data = readdirSync(tmp).find((f) => f.startsWith("data.tar"));
    execFileSync("tar", ["-xf", join(tmp, data), "-C", tmp]);
    rmSync(join(tmp, data));
  }
  const find = (name) => {
    const hits = execFileSync("find", [tmp, "-name", name], { encoding: "utf8" }).trim().split("\n").filter(Boolean)
      .sort((a, b) => (a.includes("/bin/") || a.includes("/lib/") ? 0 : 1) - (b.includes("/bin/") || b.includes("/lib/") ? 0 : 1));
    return hits[0];
  };
  for (const [src, dest] of Object.entries(WANTED)) {
    const hit = find(src);
    if (!hit || !existsSync(hit)) throw new Error(`tidak ditemukan di paket: ${src}`);
    copyFileSync(hit, join(outDir, dest));
    console.log(`[proot] ${src} -> jniLibs/arm64-v8a/${dest}`);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
