// 既存チームに、全角・半角をそろえた合言葉の照合キー（折りたたみキー）を一度だけ追加する。
// teams/{id}.passphrase（平文の合言葉本文）から作る。現行キーと合言葉本文は変更しない。
// 別チームがすでに同じ折りたたみキーを使っている場合は作成せず、teamId だけを出力する。
// 使い方は README.md の「既存チームの合言葉照合キーの補完」を参照。
import { createHmac } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const MIN_PASSPHRASE_LENGTH = 4;
const MAX_PASSPHRASE_LENGTH = 64;

// src/team.ts の foldPassphrase と同じ規則（NFKC・前後の空白除去・4〜64文字・制御文字禁止）。
export function foldPassphrase(value) {
  if (typeof value !== 'string') return null;
  const folded = value.normalize('NFKC').trim();
  const length = [...folded].length;
  if (length < MIN_PASSPHRASE_LENGTH || length > MAX_PASSPHRASE_LENGTH || /[\p{Cc}\p{Cf}]/u.test(folded)) return null;
  return folded;
}

// server/team-service.ts の digest('passphrase-folded', …) と同じ値。
export function foldedKeyId(secret, folded) {
  return createHmac('sha256', secret).update(`passphrase-folded\0${folded}`).digest('hex');
}

/**
 * @param {import('@google-cloud/firestore').Firestore} db
 * @param {string} secret TEAM_PASSPHRASE_SECRET（本番と同じ値）
 * @param {{ dryRun?: boolean, log?: (line: string) => void }} [options]
 */
export async function backfillFoldedPassphrases(db, secret, { dryRun = false, log = console.log } = {}) {
  if (typeof secret !== 'string' || secret.length < 32) throw new Error('TEAM_PASSPHRASE_SECRET を設定してください。');
  const result = { created: 0, existing: 0, collisions: [], skipped: [] };
  const teams = await db.collection('teams').get();
  // 確認のみの実行でも、同じ実行内での衝突を数えられるよう予定したキーを記録する。
  const planned = new Map();
  for (const team of teams.docs) {
    const folded = foldPassphrase(team.data().passphrase);
    // 合言葉本文が未保存・形式外のチームは対象外（次回の参加時に補完される）。
    if (folded === null) { result.skipped.push(team.id); continue; }
    const ref = db.doc(`_teamPassphrases/${foldedKeyId(secret, folded)}`);
    const outcome = planned.has(ref.id) ? 'collision' : await db.runTransaction(async tx => {
      const current = await tx.get(ref);
      if (current.exists) return current.data()?.teamId === team.id ? 'existing' : 'collision';
      if (!dryRun) tx.create(ref, { teamId: team.id, createdAt: Date.now() });
      return 'created';
    });
    if (outcome === 'created') { result.created++; planned.set(ref.id, team.id); }
    else if (outcome === 'existing') result.existing++;
    else result.collisions.push(team.id);
  }
  // 合言葉本文は出力しない。
  log(`${dryRun ? '[確認のみ] ' : ''}作成 ${result.created}件・作成済み ${result.existing}件・対象外 ${result.skipped.length}件・衝突 ${result.collisions.length}件`);
  for (const id of result.collisions) log(`衝突（作成せず）: ${id}`);
  for (const id of result.skipped) log(`対象外（合言葉本文なし・形式外）: ${id}`);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { Firestore } = await import('@google-cloud/firestore');
  const projectId = process.env.GCP_PROJECT_ID;
  if (!projectId) throw new Error('GCP_PROJECT_ID を設定してください。');
  const db = new Firestore({ projectId });
  try { await backfillFoldedPassphrases(db, process.env.TEAM_PASSPHRASE_SECRET ?? '', { dryRun: process.argv.includes('--dry-run') }); }
  finally { await db.terminate(); }
}
