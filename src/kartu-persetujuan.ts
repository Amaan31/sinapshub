// Kartu persetujuan risiko tiga tingkat untuk Sinaps Hub.
// Ide dipelajari dari riset nanoMuse; kode ditulis sendiri, bukan salinan GPL.
// Rendah jalan tanpa kartu, sedang tanya dan boleh diingat per AI/jenis/tujuan,
// tinggi selalu tanya dan tidak pernah diingat. Izin bisa dicabut satu-satu.

export const TINGKAT = { RENDAH: 1, SEDANG: 2, TINGGI: 3 } as const;
export type Tingkat = (typeof TINGKAT)[keyof typeof TINGKAT];

export interface Tindakan {
  ai: string;
  jenis: string;
  tujuan?: string | null;
  judul?: string;
  takBisaDibatalkan?: boolean;
  dataPribadi?: boolean;
  kePihakLuar?: boolean;
}

const DASAR: Record<string, Tingkat> = {
  baca: 1, cari: 1, ringkas: 1,
  tulis_file: 2, kirim_pesan: 2, posting: 2, unggah: 2, jalankan_perintah: 2,
  hapus: 3, bayar: 3, transfer: 3, kirim_kredensial: 3,
};

export function nilaiRisiko(t: Tindakan): Tingkat {
  if (t.takBisaDibatalkan) return TINGKAT.TINGGI;
  let tingkat: Tingkat = DASAR[t.jenis] ?? TINGKAT.SEDANG;
  if (t.dataPribadi && tingkat < TINGKAT.SEDANG) tingkat = TINGKAT.SEDANG;
  if (t.kePihakLuar && tingkat === TINGKAT.RENDAH) tingkat = TINGKAT.SEDANG;
  return tingkat;
}

// Klasifikasi kartu persetujuan yang sudah ada dari ringkasan backend.
// Kata destruktif/uang/kredensial selalu tinggi; tak dikenal sedang.
const POLA_TINGGI = /hapus|delete|remove|bayar|payment|pay\b|transfer|password|kredensial|credential|token|永久|删除|付款|支付|密码/i;
const POLA_RENDAH = /baca|read|cari|search|ringkas|summar|查看|搜索/i;

export function tingkatDariRingkasan(ringkasan: string, adaDestruktif: boolean): Tingkat {
  if (adaDestruktif || POLA_TINGGI.test(ringkasan)) return TINGKAT.TINGGI;
  if (POLA_RENDAH.test(ringkasan)) return TINGKAT.RENDAH;
  return TINGKAT.SEDANG;
}

export function labelTingkat(tingkat: Tingkat): string {
  return tingkat === TINGKAT.TINGGI ? "Risiko tinggi" : tingkat === TINGKAT.SEDANG ? "Risiko sedang" : "Risiko rendah";
}

export interface IzinTersimpan extends Tindakan { tingkat: Tingkat; sejak: string | null }

export class IzinDiingat {
  private daftar = new Map<string, IzinTersimpan>();
  kunci(t: Tindakan): string { return `${t.ai}|${t.jenis}|${t.tujuan ?? ""}`; }
  ingat(t: Tindakan): { ok: boolean; kunci?: string; alasan?: string } {
    const tingkat = nilaiRisiko(t);
    if (tingkat === TINGKAT.TINGGI) return { ok: false, alasan: "tingkat tinggi tidak pernah diingat" };
    const k = this.kunci(t);
    const { judul: _judul, ...tanpaJudul } = t; // ringkasan mentah tidak disimpan
    this.daftar.set(k, { ...tanpaJudul, tingkat, sejak: null });
    return { ok: true, kunci: k };
  }
  cabut(kunci: string): boolean { return this.daftar.delete(kunci); }
  daftarIzin(): Array<{ kunci: string } & IzinTersimpan> {
    return [...this.daftar.entries()].map(([kunci, v]) => ({ kunci, ...v }));
  }
  cocok(t: Tindakan): boolean {
    if (nilaiRisiko(t) === TINGKAT.TINGGI) return false;
    return this.daftar.has(this.kunci(t));
  }
  simpan(): string { return JSON.stringify(this.daftarIzin()); }
  static muat(json: string): IzinDiingat {
    const izin = new IzinDiingat();
    try {
      for (const item of JSON.parse(json) as Array<{ kunci: string } & IzinTersimpan>) {
        if (item.tingkat !== TINGKAT.TINGGI) izin.daftar.set(item.kunci, item);
      }
    } catch { /* data rusak = tidak ada izin, aman */ }
    return izin;
  }
}

export function putuskan(t: Tindakan, izin?: IzinDiingat) {
  const tingkat = nilaiRisiko(t);
  if (tingkat === TINGKAT.RENDAH) return { keputusan: "jalan" as const, tingkat };
  if (izin?.cocok(t)) return { keputusan: "jalan" as const, tingkat, lewatIzinDiingat: true };
  return {
    keputusan: "tanya" as const,
    tingkat,
    kartu: {
      judul: t.judul ?? t.jenis,
      ai: t.ai,
      tujuan: t.tujuan ?? null,
      tingkat,
      takBisaDibatalkan: !!t.takBisaDibatalkan,
      pilihan: tingkat === TINGKAT.TINGGI ? ["sekali ini", "tolak"] : ["sekali ini", "ingat untuk ini", "tolak"],
    },
  };
}

// --- Penyambungan tombol "ingat untuk ini" ke alur keputusan ---
// Backend tetap menerima keputusan sekali jalan (allow_once dan sejenisnya);
// yang diingat hanya di sisi Sinaps, jadi tidak ada izin permanen di backend.
// Kartu berikutnya yang cocok dijawab otomatis dengan keputusan sekali itu.

const POLA_JENIS: Array<[RegExp, string]> = [
  [/hapus|delete|remove|删除/i, "hapus"],
  [/bayar|payment|transfer|付款|支付/i, "bayar"],
  [/password|kredensial|credential|token|密码/i, "kirim_kredensial"],
  [/posting|post\b|发布/i, "posting"],
  [/unggah|upload|上传/i, "unggah"],
  [/kirim pesan|send message|发送消息/i, "kirim_pesan"],
  [/jalankan|perintah|shell|command|运行|命令/i, "jalankan_perintah"],
  [/tulis|write file|写入/i, "tulis_file"],
  [/ringkas|summar/i, "ringkas"],
  [/cari|search|搜索/i, "cari"],
  [/baca|read|查看/i, "baca"],
];

export function jenisDariRingkasan(ringkasan: string): string {
  for (const [pola, jenis] of POLA_JENIS) if (pola.test(ringkasan)) return jenis;
  return "persetujuan"; // tak dikenal = sedang, bukan rendah
}

// Tujuan = sidik ringkasan ternormalisasi (angka dibuang), di-hash supaya
// isi ringkasan yang mungkin pribadi tidak tersimpan mentah di daftar izin.
export function tujuanDariRingkasan(ringkasan: string): string {
  const norm = ringkasan.toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
  let h = 0x811c9dc5;
  for (let i = 0; i < norm.length; i++) { h ^= norm.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return "ringkasan:" + (h >>> 0).toString(16);
}

export function tindakanDariKartu(ai: string, ringkasan: string): Tindakan {
  const jenis = jenisDariRingkasan(ringkasan);
  return { ai, jenis, tujuan: tujuanDariRingkasan(ringkasan), judul: ringkasan,
           takBisaDibatalkan: nilaiRisiko({ ai, jenis }) === TINGKAT.TINGGI };
}

export interface PenyimpananIzin { baca(): string | null; tulis(json: string): void }
export type PilihanKartu = "sekali" | "ingat" | "tolak";

export class AlurPersetujuan {
  readonly izin: IzinDiingat;
  private simpanKe?: PenyimpananIzin;
  constructor(simpanKe?: PenyimpananIzin) {
    this.simpanKe = simpanKe;
    this.izin = IzinDiingat.muat(simpanKe?.baca() ?? "[]");
  }
  private simpan() { this.simpanKe?.tulis(this.izin.simpan()); }

  // Perlu kartu atau jalan sendiri? Rendah dan sedang-yang-diingat jalan.
  perluKartu(t: Tindakan) { return putuskan(t, this.izin); }

  // Jawaban otomatis untuk kartu backend yang baru muncul; null = tampilkan kartu.
  keputusanOtomatis(t: Tindakan, keputusanSekali: string): string | null {
    if (nilaiRisiko(t) !== TINGKAT.SEDANG) return null; // rendah tanpa kartu, tinggi selalu kartu
    return this.izin.cocok(t) ? keputusanSekali : null;
  }

  pilih(t: Tindakan, pilihan: PilihanKartu, keputusanSekali: string, keputusanTolak = "deny") {
    const tingkat = nilaiRisiko(t);
    if (tingkat === TINGKAT.RENDAH)
      return { ok: true, tingkat, keputusanBackend: null as string | null, diingat: false, alasan: "rendah jalan tanpa kartu" };
    if (pilihan === "tolak")
      return { ok: true, tingkat, keputusanBackend: keputusanTolak, diingat: false };
    if (pilihan === "ingat") {
      if (tingkat === TINGKAT.TINGGI)
        return { ok: false, tingkat, keputusanBackend: null as string | null, diingat: false, alasan: "tingkat tinggi tidak pernah diingat" };
      const hasil = this.izin.ingat(t);
      if (hasil.ok) this.simpan();
      return { ok: hasil.ok, tingkat, keputusanBackend: hasil.ok ? keputusanSekali : null, diingat: hasil.ok, kunci: hasil.kunci, alasan: hasil.alasan };
    }
    return { ok: true, tingkat, keputusanBackend: keputusanSekali, diingat: false };
  }

  cabut(kunci: string): boolean { const ok = this.izin.cabut(kunci); if (ok) this.simpan(); return ok; }
  daftarIzin() { return this.izin.daftarIzin(); }
}
