import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { deleteDB } from 'idb';

vi.mock('./firebaseRepository', () => ({ hasCloudConfig: false }));
vi.mock('virtual:pwa-register', () => ({ registerSW: () => () => Promise.resolve() }));
import App from './App';
import { createLocalRepository } from './localRepository';
import type { Game, Play, RosterPlayer } from './domain';

HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
vi.stubGlobal('scrollTo', vi.fn());

afterEach(() => { cleanup(); localStorage.clear(); sessionStorage.clear(); vi.restoreAllMocks(); });

const roster: RosterPlayer[] = [
  { id: 'p4', number: '4', name: '佐藤' },
  { id: 'p5', number: '5', name: '鈴木' },
];

function makePlay(partial: Partial<Play> & Pick<Play, 'id' | 'elapsedMs' | 'playerId' | 'action'>): Play {
  return { gameId: 'g1', quarter: 1, shot: null, createdAt: partial.elapsedMs, updatedAt: partial.elapsedMs, cancelled: false, ...partial };
}

// 記録中（一時停止）の試合と記録を保存し、アプリをその試合の画面で開く。
async function openGame(plays: Play[]) {
  await deleteDB('basketball-record-local');
  const repo = await createLocalRepository();
  const startAt = Date.now() - 120_000;
  const game: Game = {
    id: 'g1', opponent: '相手校', date: '2026-12-12', roster,
    quarters: [{ number: 1, startedAt: startAt, endedAt: null, pausedAt: startAt + 120_000 }],
    status: 'running', createdAt: 1, updatedAt: 1,
  };
  await repo.saveGame(game);
  await repo.savePlays(plays);
  await repo.close();
  localStorage.setItem('basketball-current-game:local', 'g1');
  const user = userEvent.setup();
  render(<App />);
  await user.click(screen.getByRole('button', { name: 'チームを作成' }));
  await user.click(screen.getByRole('button', { name: 'この端末で試す' }));
  return user;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const lastPlay = () => document.querySelector('.last-play') as HTMLElement;
// 記録一覧の見出しに表示される有効な記録の件数
const visibleCount = () => Number(/^(\d+)件・/.exec(screen.getByText(/^\d+件・/).textContent ?? '')?.[1]);

describe('不具合修正：直前の記録の取り消し', () => {
  const threePlays = [
    makePlay({ id: 'a', elapsedMs: 10_000, playerId: 'p4', action: 'made', shot: '2' }),
    makePlay({ id: 'b', elapsedMs: 20_000, playerId: 'p5', action: 'rebound' }),
    makePlay({ id: 'c', elapsedMs: 30_000, playerId: 'p4', action: 'steal' }),
  ];

  it('「この記録を取り消す」を150ms間隔で2回押しても取り消しは1件だけ', async () => {
    const user = await openGame(threePlays);
    await waitFor(() => expect(visibleCount()).toBe(3));
    const button = await within(lastPlay()).findByRole<HTMLButtonElement>('button', { name: 'この記録を取り消す' });
    await waitFor(() => expect(button.disabled).toBe(false));
    await user.click(button);
    await sleep(150);
    // 同じ位置への2回目のタップ。取り消しボタンが残っていれば押される。
    const again = within(lastPlay()).queryByRole('button', { name: 'この記録を取り消す' });
    if (again) await user.click(again);
    await sleep(150);
    await waitFor(() => expect(visibleCount()).toBe(2));
    await sleep(100);
    expect(visibleCount()).toBe(2);
    expect(within(lastPlay()).getByText('取り消しました')).toBeTruthy();
    expect(within(lastPlay()).getByText('パスカット')).toBeTruthy();
  });

  it('取り消し直後の「元に戻す」で記録が復元される', async () => {
    const user = await openGame(threePlays);
    await waitFor(() => expect(visibleCount()).toBe(3));
    const button = await within(lastPlay()).findByRole<HTMLButtonElement>('button', { name: 'この記録を取り消す' });
    await waitFor(() => expect(button.disabled).toBe(false));
    await user.click(button);
    await waitFor(() => expect(visibleCount()).toBe(2));
    await user.click(within(lastPlay()).getByRole('button', { name: '元に戻す' }));
    await waitFor(() => expect(visibleCount()).toBe(3));
    // 通常表示に戻り、復元した記録が直前の記録として表示される
    await waitFor(() => expect(within(lastPlay()).getByRole('button', { name: 'この記録を取り消す' })).toBeTruthy());
    expect(within(lastPlay()).queryByText('取り消しました')).toBeNull();
    expect(within(lastPlay()).getByText('パスカット')).toBeTruthy();
  });
});

describe('不具合修正：選手不明の得点の訂正', () => {
  it('選手不明の2点成功をリバウンドに変えると選手欄が「選んでください」になり、選ぶまで保存できない', async () => {
    const user = await openGame([makePlay({ id: 'u', elapsedMs: 10_000, playerId: '@unknown', action: 'made', shot: '2' })]);
    await waitFor(() => expect(visibleCount()).toBe(1));
    const list = document.querySelector('.history ol') as HTMLElement;
    await user.click(within(list).getByRole('button', { name: '訂正' }));
    const dialog = within(screen.getByRole('dialog'));
    const playerSelect = dialog.getByLabelText<HTMLSelectElement>('選手');
    expect(playerSelect.value).toBe('@unknown');
    await user.selectOptions(dialog.getByLabelText('プレー'), 'rebound');
    // 画面の表示と保存される値が一致する
    expect(playerSelect.value).toBe('');
    expect(playerSelect.selectedOptions[0].textContent).toBe('選んでください');
    // ブラウザの必須チェックで送信が止まる
    expect(playerSelect.validity.valueMissing).toBe(true);
    await user.click(dialog.getByRole('button', { name: '訂正を保存' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    // 必須チェックを経ない送信でも保存せず、エラーを表示する
    fireEvent.submit(playerSelect.form!);
    expect(dialog.getByRole('alert').textContent).toBe('選手を選んでください。');
    await sleep(100);
    expect(within(list).getByText('2点シュート成功')).toBeTruthy();
    await user.selectOptions(playerSelect, 'p5');
    await user.click(dialog.getByRole('button', { name: '訂正を保存' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(within(list).getByText('リバウンド')).toBeTruthy());
    expect(within(list).getByText('5 鈴木')).toBeTruthy();
  });
});
