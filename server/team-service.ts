import { createHmac, randomUUID } from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { foldPassphrase, normalizePassphrase, type TeamAction } from '../src/team.js';

export class TeamError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
type SignToken = (uid: string, claims: { teamId: string }) => Promise<string>;
export class TeamService {
  constructor(private db: Firestore, private sign: SignToken, private secret: string) {
    if (secret.length < 32) throw new Error('SERVER_CONFIGURATION');
  }
  private digest(kind: string, value: string) {
    return createHmac('sha256', this.secret).update(`${kind}\0${value}`).digest('hex');
  }
  async rateLimit(ip: string, now = Date.now()) {
    const ref = this.db.doc(`_teamAccessAttempts/${this.digest('ip', ip)}`);
    const blocked = await this.db.runTransaction(async tx => {
      const snapshot = await tx.get(ref);
      const old = snapshot.data();
      const current = old && now - old.startedAt < 600_000 ? old : { startedAt: now, count: 0 };
      if (current.count >= 60) return true;
      tx.set(ref, { startedAt: current.startedAt, count: current.count + 1 });
      return false;
    });
    if (blocked) throw new TeamError(429, 'TOO_MANY_ATTEMPTS', '試行回数が多いため、しばらく待ってからお試しください。');
  }
  async access(action: TeamAction, input: unknown, teamName?: unknown) {
    let passphrase: string;
    try { passphrase = normalizePassphrase(input); }
    catch (error) { throw new TeamError(400, 'INVALID_PASSPHRASE', (error as Error).message); }
    // 全角・半角をそろえた形。既存チームの参加を妨げないよう、参加時は検証に失敗しても現行キーだけで照合する。
    let folded: string | null = null;
    try { folded = foldPassphrase(input); }
    catch (error) { if (action === 'create') throw new TeamError(400, 'INVALID_PASSPHRASE', (error as Error).message); }
    // 現行キー（NFC）は既存チームとの互換のため変更しない。折りたたみキー（NFKC）を併用する。
    const ref = this.db.doc(`_teamPassphrases/${this.digest('passphrase', passphrase)}`);
    const foldedRef = folded === null ? null : this.db.doc(`_teamPassphrases/${this.digest('passphrase-folded', folded)}`);
    if (action === 'create') {
      const name = typeof teamName === 'string' ? teamName.trim() : 'チーム名未設定';
      if (!name || [...name].length > 80) throw new TeamError(400, 'INVALID_TEAM_NAME', 'チーム名を1〜80文字で入力してください。');
      const teamId = randomUUID();
      // 署名に失敗した場合は、合言葉を使用済みにしない。
      const token = await this.sign(`team:${teamId}`, { teamId });
      await this.db.runTransaction(async tx => {
        const [existing, existingFolded] = await tx.getAll(ref, foldedRef!);
        if (existing.exists || existingFolded.exists) throw new TeamError(409, 'PASSPHRASE_TAKEN', 'この合言葉はすでに使われています。別の合言葉にしてください。');
        const createdAt = Date.now();
        tx.create(ref, { teamId, createdAt });
        tx.create(foldedRef!, { teamId, createdAt });
        tx.create(this.db.doc(`teams/${teamId}`), { id: teamId, createdAt, name, passphrase });
        tx.create(this.db.doc(`teams/${teamId}/members/team:${teamId}`), { enabled: true });
      });
      return { token };
    }
    // 既存チームを優先するため、必ず現行キーの完全一致から探す。
    const exactTeamId = (await ref.get()).data()?.teamId as string | undefined;
    const teamId = exactTeamId ?? (foldedRef ? (await foldedRef.get()).data()?.teamId as string | undefined : undefined);
    if (!teamId) throw new TeamError(404, 'TEAM_NOT_FOUND', 'この合言葉のチームは見つかりません。合言葉を確認してください。');
    const member = await this.db.doc(`teams/${teamId}/members/team:${teamId}`).get();
    if (member.data()?.enabled !== true) throw new TeamError(403, 'TEAM_DISABLED', 'このチームには現在参加できません。');
    const token = await this.sign(`team:${teamId}`, { teamId });
    if (exactTeamId) {
      // 完全一致で参加した場合だけ合言葉本文を保存する（全角・半角違いの入力で作成時の本文を書き換えない）。
      await this.db.doc(`teams/${teamId}`).update({ passphrase });
      // 既存チームの折りたたみキーが未作成なら補う。別チームが使用済みなら何もしない。
      // 補完に失敗しても参加は成功させる（次回の参加かバックフィルで補う）。
      if (foldedRef) {
        await this.db.runTransaction(async tx => {
          if (!(await tx.get(foldedRef)).exists) tx.create(foldedRef, { teamId, createdAt: Date.now() });
        }).catch(error => { console.error('Folded passphrase key was not created', { code: String((error as { code?: unknown }).code ?? '') }); });
      }
    }
    return { token };
  }
}
