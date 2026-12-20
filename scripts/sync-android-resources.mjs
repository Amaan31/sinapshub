import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const source = new URL("../src-tauri/icons/android/", import.meta.url);
const destination = new URL("../src-tauri/gen/android/app/src/main/res/", import.meta.url);
const configPath = new URL("../src-tauri/tauri.conf.json", import.meta.url);
const { productName } = JSON.parse(readFileSync(configPath, "utf8"));
const zhAppLabel = (productName || "Sinaps Hub").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const enAppLabel = "Sinaps Hub";

cpSync(source, destination, { recursive: true });

const stringsPath = new URL("values/strings.xml", destination);
const strings = readFileSync(stringsPath, "utf8");
const replaceLabels = (xml, label) =>
  xml.replace(
    /(<string name="(?:app_name|main_activity_title)">)[^<]*(<\/string>)/g,
    (_match, openingTag, closingTag) => `${openingTag}"${label}"${closingTag}`,
  );

const defaultStrings = replaceLabels(strings, enAppLabel);
if (defaultStrings !== strings) {
  writeFileSync(stringsPath, defaultStrings);
}

const zhDir = new URL("values-zh/", destination);
mkdirSync(zhDir, { recursive: true });
const zhStringsPath = new URL("strings.xml", zhDir);
writeFileSync(zhStringsPath, replaceLabels(strings, zhAppLabel));

// Agent runtime: proot harus terekstrak ke nativeLibraryDir agar boleh dieksekusi (W^X).
import { existsSync } from "node:fs";
const manifestPath = new URL("../src-tauri/gen/android/app/src/main/AndroidManifest.xml", import.meta.url);
if (existsSync(manifestPath)) {
  const manifest = readFileSync(manifestPath, "utf8");
  if (!manifest.includes("extractNativeLibs")) {
    writeFileSync(manifestPath, manifest.replace("<application", '<application android:extractNativeLibs="true"'));
  }
}
