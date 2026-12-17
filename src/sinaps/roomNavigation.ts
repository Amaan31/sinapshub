// Keputusan navigasi ruang chat, dipisah supaya asal layar dan back bertahap bisa diuji.
//
// Hub adalah pusat setting/setup/manajemen. Ruang yang sedang dibuka adalah layar
// chat biasa, dari mana pun asalnya. Back selalu mundur satu tingkat:
// ruang -> asal (Pesan/daftar topik Kantor), panel/Hub -> layar utama, root -> app.

export type RoomOrigin = "messages" | "office";

export type HubBackAction =
  | "none"
  | "close-editor"
  | "back-to-messages"
  | "back-to-office-topics"
  | "close-new-group-to-messages"
  | "close-new-group"
  | "close-hub";

export interface HubBackState {
  open: boolean;
  editorOpen: boolean;
  roomOpen: boolean;
  roomOrigin: RoomOrigin | null;
  newGroupOpen: boolean;
  newGroupOrigin: RoomOrigin | null;
}

export function hubBackAction(state: HubBackState): HubBackAction {
  if (!state.open) return "none";
  if (state.editorOpen) return "close-editor";
  if (state.roomOpen) {
    return state.roomOrigin === "messages" ? "back-to-messages" : "back-to-office-topics";
  }
  if (state.newGroupOpen) {
    return state.newGroupOrigin === "messages" ? "close-new-group-to-messages" : "close-new-group";
  }
  return "close-hub";
}

/** Ruang terbuka dirender chat-first; tab/halaman Hub lain tetap manajemen. */
export function isRoomChatView(page: string, officeTab: string, roomOpen: boolean): boolean {
  return page === "office" && officeTab === "rooms" && roomOpen;
}
