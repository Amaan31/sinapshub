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
// extractNativeLibs=true di manifest WAJIB selaras useLegacyPackaging=true di DSL;
// tanpa itu AGP menolak build splits Tauri (manifest true vs DSL false/uncompressed).
import { existsSync } from "node:fs";
const manifestPath = new URL("../src-tauri/gen/android/app/src/main/AndroidManifest.xml", import.meta.url);
if (existsSync(manifestPath)) {
  const manifest = readFileSync(manifestPath, "utf8");
  if (!manifest.includes("extractNativeLibs")) {
    writeFileSync(manifestPath, manifest.replace("<application", '<application android:extractNativeLibs="true"'));
  }
}
const gradlePath = new URL("../src-tauri/gen/android/app/build.gradle.kts", import.meta.url);
if (existsSync(gradlePath)) {
  const gradle = readFileSync(gradlePath, "utf8");
  if (!gradle.includes("useLegacyPackaging")) {
    writeFileSync(gradlePath, `${gradle}\nandroid {\n    packaging {\n        jniLibs {\n            useLegacyPackaging = true\n        }\n    }\n}\n`);
  }
}

// Splash Lottie Android resmi kiriman Amaan (paket SinapsHub-Android):
// dependensi lottie 6.6.2, json ke res/raw, SinapsIntro.kt ke package
// MainActivity, panggil showSinapsIntro() di onCreate bila
// savedInstanceState == null, windowSplashScreenBackground #F6EDDD.
const introDir = new URL("../src-tauri/android-intro/", import.meta.url);
const rawDir = new URL("raw/", destination);
mkdirSync(rawDir, { recursive: true });
cpSync(new URL("sinapshub.json", introDir), new URL("sinapshub.json", rawDir));

const javaDir = new URL("../src-tauri/gen/android/app/src/main/java/id/amaan/sinapshub/", import.meta.url);
if (existsSync(javaDir)) {
  cpSync(new URL("SinapsIntro.kt", introDir), new URL("SinapsIntro.kt", javaDir));
  const mainActivityPath = new URL("MainActivity.kt", javaDir);
  if (existsSync(mainActivityPath)) {
    let mainActivity = readFileSync(mainActivityPath, "utf8");
    if (!mainActivity.includes("showSinapsIntro")) {
      if (/override fun onCreate/.test(mainActivity)) {
        mainActivity = mainActivity.replace(
          /(super\.onCreate\([^)]*\)[^\n]*\n)/,
          "$1    if (savedInstanceState == null) showSinapsIntro()\n",
        );
      } else {
        mainActivity = mainActivity.replace(
          /\n}\s*$/,
          "\n  override fun onCreate(savedInstanceState: android.os.Bundle?) {\n    super.onCreate(savedInstanceState)\n    if (savedInstanceState == null) showSinapsIntro()\n  }\n}\n",
        );
      }
      writeFileSync(mainActivityPath, mainActivity);
    }
  }
}

if (existsSync(gradlePath)) {
  const gradle = readFileSync(gradlePath, "utf8");
  if (!gradle.includes("com.airbnb.android:lottie")) {
    writeFileSync(
      gradlePath,
      `${gradle}\ndependencies {\n    implementation("com.airbnb.android:lottie:6.6.2")\n}\n`,
    );
  }
}

// R8 release: MainApplication hasil generate Tauri merujuk
// com.google.android.play.core.splitcompat.SplitCompatApplication, padahal
// Play Core tidak ada di classpath dan manifest tidak menamai
// MainApplication (APK sukses sebelumnya jalan tanpa keduanya, kelas itu
// ter-shrink). Sejak integrasi Lottie R8 berhenti di missing class itu;
// aturan -dontwarn persis saran missing_rules.txt R8, dipasang di
// proguard-rules.pro yang dibaca buildTypes.release template Tauri.
const proguardPath = new URL("../src-tauri/gen/android/app/proguard-rules.pro", import.meta.url);
const splitCompatRule = "-dontwarn com.google.android.play.core.splitcompat.SplitCompatApplication";
const proguard = existsSync(proguardPath) ? readFileSync(proguardPath, "utf8") : "";
if (!proguard.includes(splitCompatRule)) {
  writeFileSync(proguardPath, `${proguard}${proguard && !proguard.endsWith("\n") ? "\n" : ""}${splitCompatRule}\n`);
}

for (const themesRel of ["values/themes.xml", "values-v31/themes.xml"]) {
  const themesPath = new URL(themesRel, destination);
  if (!existsSync(themesPath)) continue;
  let themes = readFileSync(themesPath, "utf8");
  if (!themes.includes("windowSplashScreenBackground")) {
    themes = themes.replace(
      /(<style[^>]*>)/,
      '$1\n        <item name="android:windowSplashScreenBackground">#F6EDDD</item>',
    );
    writeFileSync(themesPath, themes);
  }
}
