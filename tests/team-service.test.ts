import { createHmac, randomUUID } from 'node:crypto';
import { FieldValue, Firestore } from '@google-cloud/firestore';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { TeamError, TeamService } from '../server/team-service';

const db = new Firestore({ projectId: 'demo-basketball-record' });
const secret = 'only-for-emulator-tests-without-live-credentials';
const signer = async (uid: string) => `test-token-for-${uid}`;
const service = new TeamService(db, signer, secret);
afterAll(async () => { await db.terminate(); });
// サーバーと同じ規則で照合キーの文書を求める（テストでの直接確認用）。
const key = (kind: string, value: string) => db.doc(`_teamPassphrases/${createHmac('sha256', secret).update(`${kind}\0${value}`).digest('hex')}`);
// 折りたたみキー導入前の形式でチームを直接作成する。
async function createLegacyTeam(passphrase: string, name = '既存チーム') {
  const teamId = randomUUID();
  const createdAt = Date.now();
  await key('passphrase', passphrase.normalize('NFC')).create({ teamId, createdAt });
  await db.doc(`teams/${teamId}`).create({ id: teamId, createdAt, name, passphrase });
  await db.doc(`teams/${teamId}/members/team:${teamId}`).create({ enabled: true });
  return teamId;
}
describe('合言葉だけでのチーム作成・参加', () => {
  it('同じ合言葉で作成したチームへ参加できる', async () => {
    const phrase = `部活-${randomUUID()}`;
    const created = await service.access('create', phrase, 'テスト部');
    const joined = await service.access('join', ` ${phrase} `);
    expect(joined.token).toBe(created.token);
    const entries = await db.collection('_teamPassphrases').get();
    expect(JSON.stringify(entries.docs.map(d => d.data()))).not.toContain(phrase);
  });
  it('既存チームは再参加時に合言葉を保存し、チーム名は維持する', async () => {
    const phrase = `移行-${randomUUID()}`;
    const sign = vi.fn(signer);
    const target = new TeamService(db, sign, secret);
    await target.access('create', phrase, '既存チーム');
    const id = sign.mock.calls[0][0].slice('team:'.length);
    const ref = db.doc(`teams/${id}`);
    await ref.update({ passphrase: FieldValue.delete() });
    await target.access('join', phrase);
    expect((await ref.get()).data()).toMatchObject({ name: '既存チーム', passphrase: phrase });
  });
  it('同じ合言葉による同時作成は1件だけ成功し、残りは使用済みになる', async () => {
    const phrase = `同時作成-${randomUUID()}`;
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => service.access('create', phrase, 'テスト部')));
    expect(results.filter(value => value.status === 'fulfilled')).toHaveLength(1);
    const failed = results.filter(value => value.status === 'rejected');
    expect(failed).toHaveLength(4);
    for (const result of failed) expect((result as PromiseRejectedResult).reason).toMatchObject({ status: 409, code: 'PASSPHRASE_TAKEN' });
  });
  it('異なる合言葉には異なるチームが割り当てられる', async () => {
    const first = await service.access('create', `1-${randomUUID()}`, 'テスト部');
    const second = await service.access('create', `2-${randomUUID()}`, 'テスト部');
    expect(first.token).not.toBe(second.token);
  });
  it('見つからない合言葉・短すぎる合言葉では参加できない', async () => {
    await expect(service.access('join', randomUUID())).rejects.toMatchObject({ status: 404, code: 'TEAM_NOT_FOUND' });
    await expect(service.access('create', 'abc')).rejects.toMatchObject({ status: 400 });
  });
  it('トークンの署名に失敗した合言葉は使用済みにならない', async () => {
    const phrase = randomUUID();
    const failing = new TeamService(db, async () => { throw new Error('sign failure'); }, secret);
    await expect(failing.access('create', phrase, 'テスト部')).rejects.toThrow('sign failure');
    await expect(service.access('create', phrase, 'テスト部')).resolves.toHaveProperty('token');
  });
  it('停止したチームへの参加ではトークンを発行しない', async () => {
    const phrase = randomUUID();
    const sign = vi.fn(signer);
    const target = new TeamService(db, sign, secret);
    await target.access('create', phrase, 'テスト部');
    const uid = sign.mock.calls[0][0];
    const id = uid.slice('team:'.length);
    await db.doc(`teams/${id}/members/${uid}`).update({ enabled: false });
    sign.mockClear();
    await expect(target.access('join', phrase)).rejects.toBeInstanceOf(TeamError);
    expect(sign).not.toHaveBeenCalled();
  });
  it('試行回数を複数のサーバー処理で共有し、一定時間後に再開できる', async () => {
    const ip = randomUUID();
    for (let i = 0; i < 60; i++) await service.rateLimit(ip, 1_000);
    const secondServer = new TeamService(db, signer, secret);
    await expect(secondServer.rateLimit(ip, 1_001)).rejects.toMatchObject({ status: 429 });
    await expect(secondServer.rateLimit(ip, 601_001)).resolves.toBeUndefined();
  });
});

describe('全角・半角の違いを吸収した合言葉の照合', () => {
  it('半角で作成したチームに全角の合言葉で参加できる', async () => {
    const suffix = randomUUID().slice(0, 8);
    const created = await service.access('create', `さくら2026-${suffix}`, 'さくら');
    const fullWidth = `さくら２０２６－${suffix.replace(/[0-9a-f]/g, c => String.fromCharCode(c.charCodeAt(0) + 0xfee0))}`;
    await expect(service.access('join', fullWidth)).resolves.toEqual({ token: created.token });
  });
  it('全角で作成したチームに半角の合言葉で参加でき、保存される合言葉本文は作成時のまま', async () => {
    const suffix = randomUUID().slice(0, 8);
    const sign = vi.fn(signer);
    const target = new TeamService(db, sign, secret);
    const fullWidth = `さくら２０２６ー${suffix.replace(/[0-9a-f]/g, c => String.fromCharCode(c.charCodeAt(0) + 0xfee0))}`;
    const created = await target.access('create', fullWidth, 'さくら');
    const joined = await target.access('join', `さくら2026ー${suffix}`);
    expect(joined.token).toBe(created.token);
    const id = sign.mock.calls[0][0].slice('team:'.length);
    expect((await db.doc(`teams/${id}`).get()).data()?.passphrase).toBe(fullWidth);
  });
  it('現行キーのみを持つ既存チームに従来どおり参加でき、参加後に折りたたみキーが作られる', async () => {
    const phrase = `ＯＬＤ部${randomUUID()}`;
    const teamId = await createLegacyTeam(phrase);
    const folded = key('passphrase-folded', phrase.normalize('NFKC'));
    expect((await folded.get()).exists).toBe(false);
    // 折りたたみキーが無い状態では半角入力では見つからない
    await expect(service.access('join', phrase.normalize('NFKC'))).rejects.toMatchObject({ code: 'TEAM_NOT_FOUND' });
    await expect(service.access('join', phrase)).resolves.toEqual({ token: `test-token-for-team:${teamId}` });
    expect((await folded.get()).data()).toMatchObject({ teamId });
    expect((await db.doc(`teams/${teamId}`).get()).data()).toMatchObject({ name: '既存チーム', passphrase: phrase });
    await expect(service.access('join', phrase.normalize('NFKC'))).resolves.toEqual({ token: `test-token-for-team:${teamId}` });
  });
  it('完全一致する既存チームを折りたたみキーより優先し、他チームの折りたたみキーは上書きしない', async () => {
    const suffix = randomUUID();
    const half = await service.access('create', `優先${suffix}`, '半角のチーム');
    const fullPhrase = `優先${suffix.replace(/[0-9a-f]/g, c => String.fromCharCode(c.charCodeAt(0) + 0xfee0))}`;
    const legacyId = await createLegacyTeam(fullPhrase);
    await expect(service.access('join', fullPhrase)).resolves.toEqual({ token: `test-token-for-team:${legacyId}` });
    await expect(service.access('join', `優先${suffix}`)).resolves.toEqual(half);
    expect((await key('passphrase-folded', `優先${suffix}`).get()).data()?.teamId).not.toBe(legacyId);
  });
  it('NFKCで長さの上限を超える合言葉は新規作成できないが、既存チームは従来どおり参加できる', async () => {
    const phrase = `${'㌢'.repeat(22)}${randomUUID().slice(0, 4)}`;
    await expect(service.access('create', phrase, 'テスト部')).rejects.toMatchObject({ status: 400, code: 'INVALID_PASSPHRASE' });
    const teamId = await createLegacyTeam(phrase);
    await expect(service.access('join', phrase)).resolves.toEqual({ token: `test-token-for-team:${teamId}` });
  });
  it('全角・半角の違いだけの合言葉では新規作成できない', async () => {
    const suffix = randomUUID().slice(0, 8);
    await service.access('create', `ＡＢＣ${suffix}`, 'テスト部');
    await expect(service.access('create', `ABC${suffix}`, 'テスト部')).rejects.toMatchObject({ status: 409, code: 'PASSPHRASE_TAKEN' });
    const other = randomUUID().slice(0, 8);
    await service.access('create', `XYZ${other}`, 'テスト部');
    await expect(service.access('create', `ＸＹＺ${other}`, 'テスト部')).rejects.toMatchObject({ status: 409, code: 'PASSPHRASE_TAKEN' });
  });
  it('バックフィルは既存チームの折りたたみキーを作り、衝突時は上書きせずteamIdだけを報告する', async () => {
    const suffix = randomUUID();
    const fullDigits = suffix.replace(/[0-9a-f]/g, c => String.fromCharCode(c.charCodeAt(0) + 0xfee0));
    const legacyA = await createLegacyTeam(`補完${suffix}`);
    const legacyB = await createLegacyTeam(`補完${fullDigits}`);
    const lone = await createLegacyTeam(`単独${fullDigits}`);
    // @ts-expect-error JSスクリプトのため型定義はない
    const { backfillFoldedPassphrases } = await import('../scripts/backfill-folded-passphrases.mjs');
    const logs: string[] = [];
    const first = await backfillFoldedPassphrases(db, secret, { log: (line: string) => logs.push(line) });
    const folded = key('passphrase-folded', `補完${suffix}`);
    const owner = (await folded.get()).data()?.teamId;
    expect([legacyA, legacyB]).toContain(owner);
    const loser = owner === legacyA ? legacyB : legacyA;
    expect(first.collisions).toContain(loser);
    expect(logs.join('\n')).toContain(loser);
    expect(logs.join('\n')).not.toContain(suffix);
    expect((await key('passphrase-folded', `単独${suffix}`).get()).data()?.teamId).toBe(lone);
    // 再実行しても上書きしない
    await backfillFoldedPassphrases(db, secret, { log: () => {} });
    expect((await folded.get()).data()?.teamId).toBe(owner);
    // 衝突した側も従来の合言葉で参加でき、参加時にも上書きしない
    await expect(service.access('join', loser === legacyA ? `補完${suffix}` : `補完${fullDigits}`)).resolves.toEqual({ token: `test-token-for-team:${loser}` });
    expect((await folded.get()).data()?.teamId).toBe(owner);
    await expect(service.access('join', `単独${suffix}`)).resolves.toEqual({ token: `test-token-for-team:${lone}` });
  });
});
