// Gabungkan src/logic.js + src/index.js jadi satu file untuk ditempel di editor Worker dashboard (tanpa PC).
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";

const logic = readFileSync(new URL("./src/logic.js", import.meta.url), "utf8");
const index = readFileSync(new URL("./src/index.js", import.meta.url), "utf8");
const stripped = index.replace(/import \{[\s\S]*?\} from "\.\/logic\.js";\n/, "");
if (stripped === index) throw new Error("import logic.js tidak ditemukan");
mkdirSync(new URL("./paste/", import.meta.url), { recursive: true });
writeFileSync(
  new URL("./paste/worker.js", import.meta.url),
  `// File gabungan hasil build-single.mjs — tempel seluruh isi ini di editor Worker. Sumber: src/logic.js + src/index.js.\n${logic}\n${stripped}`,
);
console.log("paste/worker.js ditulis");
