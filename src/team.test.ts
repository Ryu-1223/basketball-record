import { describe, expect, it } from 'vitest';
import { foldPassphrase, normalizePassphrase, teamIdFromUid } from './team';

describe('合言葉とチームID', () => {
  it('前後の空白とUnicodeの合成表現を統一する', () => {
    expect(normalizePassphrase('  ハ\u3099スケ部  ')).toBe('バスケ部');
  });
  it('日本語・絵文字を文字単位で扱い、短すぎる入力・制御文字を拒否する', () => {
    expect(normalizePassphrase('🏀🏀🏀🏀')).toBe('🏀🏀🏀🏀');
    expect(() => normalizePassphrase('abc')).toThrow();
    expect(() => normalizePassphrase('ab\ncd')).toThrow();
  });
  it('現行の照合用の形は全角・半角を区別したまま維持する', () => {
    expect(normalizePassphrase('さくら２０２６')).toBe('さくら２０２６');
  });
  it('折りたたみ用の形は全角英数字・全角空白を半角にそろえ、同じ検証を適用する', () => {
    expect(foldPassphrase('さくら２０２６')).toBe('さくら2026');
    expect(foldPassphrase('　ＢＡＳＫＥＴ部　')).toBe('BASKET部');
    expect(foldPassphrase('  ハ\u3099スケ部  ')).toBe('バスケ部');
    expect(foldPassphrase('ｻｸﾗ２０')).toBe('サクラ20');
    expect(() => foldPassphrase('ａｂｃ')).toThrow();
    expect(() => foldPassphrase('ａｂ\nｃｄ')).toThrow();
    // NFKCで64文字を超える場合も拒否する（㌢ は センチ の3文字）
    expect(normalizePassphrase('㌢'.repeat(22))).toHaveLength(22);
    expect(() => foldPassphrase('㌢'.repeat(22))).toThrow();
  });
  it('認証されたUIDから復元し、オフラインでもチームの範囲を決められる', () => {
    const id = 'f29cc78f-08b7-4ee5-8292-b4b9f457858c';
    expect(teamIdFromUid(`team:${id}`)).toBe(id);
    expect(() => teamIdFromUid('some-email-user')).toThrow();
  });
});
