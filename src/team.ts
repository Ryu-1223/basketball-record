export type TeamAction = 'create' | 'join';
export const MIN_PASSPHRASE_LENGTH = 4;
export const MAX_PASSPHRASE_LENGTH = 64;
function validatePassphrase(normalized: string): string {
  if ([...normalized].length < MIN_PASSPHRASE_LENGTH || [...normalized].length > MAX_PASSPHRASE_LENGTH || /[\p{Cc}\p{Cf}]/u.test(normalized)) {
    throw new Error('合言葉は4〜64文字で入力してください。');
  }
  return normalized;
}
// 現行の照合キーに使う形。既存チームとの互換のため変更しない。
export function normalizePassphrase(value: unknown): string {
  if (typeof value !== 'string') throw new Error('合言葉を入力してください。');
  return validatePassphrase(value.normalize('NFC').trim());
}
// 全角・半角をそろえた照合キーに使う形（NFKC）。「さくら２０２６」と「さくら2026」が一致する。
// scripts/backfill-folded-passphrases.mjs も同じ規則で折りたたむ。変更する場合は両方をそろえること。
export function foldPassphrase(value: unknown): string {
  if (typeof value !== 'string') throw new Error('合言葉を入力してください。');
  return validatePassphrase(value.normalize('NFKC').trim());
}
export function teamIdFromUid(uid: string): string {
  const match = /^team:([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/.exec(uid);
  if (!match) throw new Error('チームに参加し直してください。');
  return match[1];
}
