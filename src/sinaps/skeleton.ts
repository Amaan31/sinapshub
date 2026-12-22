// Loading dalaman ala reel @saiful.azizz (kiriman Amaan 22 Des 2026):
// muat di bawah 1 detik tanpa tampilan loading, 1-3 detik dengan susunan
// layar yang ketebak pakai skeleton, isi susah ditebak tetap spinner.
// Skeleton hanya muncul sesudah ambang singkat supaya muat cepat tidak
// berkedip, dan bentuknya meniru baris daftar asli (avatar + dua baris teks)
// supaya tidak ada lompatan layout saat isi datang.

/** Ambang sebelum skeleton tampil (ms). Di bawah ini: tanpa loading. */
export const SKELETON_DELAY_MS = 400;

export function shouldShowSkeleton(elapsedMs: number): boolean {
  return elapsedMs >= SKELETON_DELAY_MS;
}

/** Baris skeleton daftar (Rumah/Obrolan/ruang): lingkaran avatar + dua garis teks. */
export function skeletonListHtml(rows = 6): string {
  const row = `<div class="sx-skeleton-row" aria-hidden="true"><span class="sx-skeleton-avatar"></span><span class="sx-skeleton-lines"><span class="sx-skeleton-line sx-skeleton-line-main"></span><span class="sx-skeleton-line sx-skeleton-line-sub"></span></span></div>`;
  return `<div class="sx-skeleton" role="status" aria-busy="true" aria-label="Memuat">${row.repeat(rows)}</div>`;
}
