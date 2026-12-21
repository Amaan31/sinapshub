// Video splash kiriman Amaan disimpan sebagai teks base64 (push snapshot hanya
// menerima UTF-8), dibangkitkan jadi public/logos/splash.mp4 saat build.
import { readFileSync, writeFileSync } from "node:fs";
const b64 = readFileSync(new URL("../public/logos/splash.mp4.b64", import.meta.url), "utf8");
writeFileSync(new URL("../public/logos/splash.mp4", import.meta.url), Buffer.from(b64, "base64"));
