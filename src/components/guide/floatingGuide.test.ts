import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../dialogHelper/dialogHelper', () => ({ default: {
    createDialog: () => {
        const dialog = document.createElement('div');
        dialog.className = 'dialog opened';
        return dialog;
    },
    open: (dialog: HTMLElement) => {
        document.body.appendChild(dialog);
        const closed = new Promise(resolve => dialog.addEventListener('close', resolve, { once: true }));
        dialog.dispatchEvent(new Event('open'));
        return closed;
    },
    close: (dialog: HTMLElement) => {
        dialog.dispatchEvent(new Event('closing'));
        dialog.dispatchEvent(new Event('close'));
        dialog.remove();
    }
} }));
vi.mock('../../scripts/inputManager', () => ({ default: {
    on: (element: HTMLElement, handler: EventListener) => element.addEventListener('command', handler),
    off: (element: HTMLElement, handler: EventListener) => element.removeEventListener('command', handler)
} }));
vi.mock('../../scripts/datetime', () => ({ default: {
    getDisplayTime: (date: Date) => date.toISOString().slice(11, 16)
} }));

import openFloatingGuide from './floatingGuide';

interface Channel { Id: string; Name: string; ChannelNumber: string; ImageTags?: { Primary: string } }
interface Program { Id: string; ChannelId: string; Name: string; StartDate: string; EndDate: string; Overview?: string }

describe('floating playback guide', () => {
    let close: (() => void) | undefined;
    const now = Date.parse('2026-10-29T00:10:00Z');
    const at = (minutes: number) => new Date(now + minutes * 60000).toISOString();
    const channels: Channel[] = [
        { Id: 'ten', Name: 'Ten', ChannelNumber: '10' },
        { Id: 'two', Name: 'Two', ChannelNumber: '2', ImageTags: { Primary: 'tag' } },
        { Id: 'one', Name: 'One', ChannelNumber: '1' },
        { Id: 'three', Name: 'Three', ChannelNumber: '3' }
    ];
    const schedule: Program[] = channels.flatMap(channel => [
        { Id: channel.Id + '-now', ChannelId: channel.Id, Name: channel.Name + ' now', StartDate: at(-10), EndDate: at(20), Overview: channel.Name + ' overview' },
        { Id: channel.Id + '-next', ChannelId: channel.Id, Name: channel.Name + ' next', StartDate: at(20), EndDate: at(80) }
    ]);
    const settle = async () => {
        for (let i = 0; i < 20; i++) await Promise.resolve();
        vi.advanceTimersToNextFrame();
        for (let i = 0; i < 20; i++) await Promise.resolve();
    };
    const api = () => ({
        getCurrentUserId: vi.fn(() => 'owner'),
        serverId: vi.fn(() => 'server'),
        getScaledImageUrl: vi.fn((id: string) => '/logo/' + id),
        getLiveTvChannels: vi.fn(async () => ({ Items: channels })),
        getLiveTvPrograms: vi.fn(async (query: { ChannelIds: string }) => ({
            Items: schedule.filter(program => query.ChannelIds.split(',').includes(program.ChannelId))
        })),
        getNewLiveTvTimerDefaults: vi.fn(async (query: { programId: string }) => ({ ProgramId: query.programId })),
        createLiveTvTimer: vi.fn(async () => undefined),
        cancelLiveTvTimer: vi.fn(async () => undefined),
        getItem: vi.fn(async (_user: string, id: string) => ({ Id: id, TimerId: 'timer-' + id }))
    });
    const open = async (extra: Record<string, unknown> = {}) => {
        const client = api();
        const onTune = vi.fn().mockResolvedValue(undefined);
        const onClose = vi.fn();
        const onFullGuide = vi.fn();
        close = openFloatingGuide({ apiClient: client, channelId: 'one', onTune, onClose, onFullGuide, ...extra }).close;
        await settle();
        return { client, onTune, onClose, onFullGuide };
    };
    const key = (name: string, keyCode = 0) => {
        const event = new KeyboardEvent('keydown', { key: name, keyCode, bubbles: true, cancelable: true });
        (document.activeElement ?? document.body).dispatchEvent(event);
        return event;
    };
    const shown = () => document.querySelector('.floatingGuideChannel .floatingGuideNumber')?.textContent;
    const focusedTile = () => document.activeElement?.closest('.floatingGuideProgram') as HTMLElement | null;

    beforeEach(() => {
        delete (window as { LiveTvCategories?: unknown }).LiveTvCategories;
        delete (window as { ManualGuideRecording?: unknown }).ManualGuideRecording;
        vi.useFakeTimers();
        vi.setSystemTime(now);
    });
    afterEach(() => {
        close?.();
        close = undefined;
        document.body.textContent = '';
        vi.useRealTimers();
    });

    it('opens on the playing channel with Full guide to the left and the current programme focused', async () => {
        const { onTune } = await open();
        expect(shown()).toBe('1');
        expect(document.querySelector('.floatingGuideSide [data-action="fullguide"]')).not.toBeNull();
        expect(focusedTile()?.classList.contains('floatingGuideProgram-now')).toBe(true);
        expect(focusedTile()?.textContent).toContain('One now');
        expect(document.querySelector('.floatingGuideChannel')?.textContent).toContain('One next');
        expect(document.querySelector('.floatingGuideDetail')?.textContent).toContain('One overview');
        expect(onTune).not.toHaveBeenCalled();
    });

    it('steps through channels in static channel-number order and wraps around', async () => {
        await open();
        const order = [shown()];
        for (let i = 0; i < 4; i++) {
            expect(key('ArrowDown').defaultPrevented).toBe(true);
            await settle();
            order.push(shown());
        }
        expect(order).toEqual(['1', '2', '3', '10', '1']);
        key('ArrowUp');
        await settle();
        expect(shown()).toBe('10');
        key('', 428);
        await settle();
        expect(shown()).toBe('1');
        key('', 427);
        await settle();
        expect(shown()).toBe('10');
    });

    it('uses the shared category order when it is available', async () => {
        (window as { LiveTvCategories?: unknown }).LiveTvCategories = {
            orderChannels: async (list: Channel[]) => [...list.filter(c => c.Id === 'three'), ...list.filter(c => c.Id !== 'three')]
        };
        await open();
        key('ArrowUp');
        await settle();
        expect(shown()).toBe('3');
    });

    it('keeps the programme column while changing channel', async () => {
        await open();
        key('ArrowRight');
        expect(focusedTile()?.textContent).toContain('One next');
        key('ArrowDown');
        await settle();
        expect(focusedTile()?.textContent).toContain('Two next');
    });

    it('tunes another channel from its current programme and closes', async () => {
        const { onTune, onClose } = await open();
        key('ArrowDown');
        await settle();
        focusedTile()?.click();
        await settle();
        expect(onTune).toHaveBeenCalledExactlyOnceWith('two');
        expect(onClose).toHaveBeenCalledWith({ automatic: false, fullGuide: false });
    });

    it('activates the focused tile from the remote Enter key', async () => {
        const { onTune } = await open();
        key('ArrowDown');
        await settle();
        expect(key('Enter', 13).defaultPrevented).toBe(true);
        await settle();
        expect(onTune).toHaveBeenCalledExactlyOnceWith('two');
    });

    it('closes without restarting the stream when the playing channel is selected', async () => {
        const { onTune, onClose } = await open();
        focusedTile()?.click();
        expect(onTune).not.toHaveBeenCalled();
        expect(onClose).toHaveBeenCalled();
    });

    it('does not tune for scheduled programmes and exposes their details', async () => {
        const { onTune } = await open();
        key('ArrowRight');
        focusedTile()?.click();
        expect(onTune).not.toHaveBeenCalled();
        expect(document.querySelector('.floatingGuideStatus')?.textContent).toContain('Starts at');
        expect(document.querySelector('.floatingGuideDetail')?.textContent).toContain('One next');
    });

    it('moves Left from the first programme to Full guide, which opens the full Guide after closing', async () => {
        const { onClose, onFullGuide } = await open();
        key('ArrowLeft');
        expect((document.activeElement as HTMLElement | null)?.dataset.action).toBe('fullguide');
        key('ArrowRight');
        expect(focusedTile()).not.toBeNull();
        key('ArrowLeft');
        (document.activeElement as HTMLElement).click();
        expect(onClose).toHaveBeenCalledWith({ automatic: false, fullGuide: true });
        expect(onFullGuide).toHaveBeenCalledOnce();
        expect(onClose.mock.invocationCallOrder[0]).toBeLessThan(onFullGuide.mock.invocationCallOrder[0]);
    });

    const allowRecording = () => {
        const recording = { available: vi.fn(async () => true), open: vi.fn(async () => true) };
        (window as { ManualGuideRecording?: unknown }).ManualGuideRecording = recording;
        return recording;
    };
    const statusText = () => document.querySelector('.floatingGuideStatus')?.textContent;

    it('records the current programme of the shown channel only when the account is allowed', async () => {
        const recording = allowRecording();
        const { client } = await open();
        key('ArrowDown');
        await settle();
        const button = document.querySelector<HTMLElement>('[data-action="record"]');
        expect(button?.hidden).toBe(false);
        button?.click();
        await settle();
        expect(client.createLiveTvTimer).toHaveBeenCalledExactlyOnceWith({ ProgramId: 'two-now' });
        expect(recording.open).not.toHaveBeenCalled();
        expect(statusText()).toBe('Recording Two now');
        expect(document.querySelector('.floatingGuideProgram-now.floatingGuideProgram-scheduled .floatingGuideRecordIcon')).not.toBeNull();
        button?.click();
        await settle();
        expect(client.createLiveTvTimer).toHaveBeenCalledOnce();
        expect(statusText()).toBe('Already recording Two now');
        vi.advanceTimersByTime(4000);
        expect(statusText()).toBe('');

        recording.available.mockResolvedValue(false);
        close?.();
        await open();
        expect(document.querySelector<HTMLElement>('[data-action="record"]')?.hidden).toBe(true);
    });

    it('schedules a future programme when selected, marks its tile and cancels on a second select', async () => {
        allowRecording();
        const { client, onTune } = await open();
        key('ArrowRight');
        focusedTile()?.click();
        await settle();
        expect(onTune).not.toHaveBeenCalled();
        expect(client.createLiveTvTimer).toHaveBeenCalledExactlyOnceWith({ ProgramId: 'one-next' });
        expect(statusText()).toBe('Recording scheduled');
        expect(focusedTile()?.classList.contains('floatingGuideProgram-scheduled')).toBe(true);
        expect(focusedTile()?.querySelector('.floatingGuideRecordIcon')?.getAttribute('aria-label')).toBe('Scheduled to record');
        focusedTile()?.click();
        await settle();
        expect(client.cancelLiveTvTimer).toHaveBeenCalledExactlyOnceWith('timer-one-next');
        expect(statusText()).toBe('Recording cancelled');
        expect(focusedTile()?.classList.contains('floatingGuideProgram-scheduled')).toBe(false);
    });

    it('closes an automatically opened guide after ten seconds without interaction and shows no countdown', async () => {
        const { onClose } = await open({ autoCloseMs: 10000 });
        expect(document.querySelector('.floatingGuideAutoClose')).toBeNull();
        expect(document.querySelector('.floatingLiveGuide')?.textContent).not.toContain('Closing in');
        vi.advanceTimersByTime(9000);
        expect(onClose).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1000);
        expect(onClose).toHaveBeenCalledWith({ automatic: true, fullGuide: false });
        expect(document.querySelector('.floatingLiveGuide')).toBeNull();
    });

    it('closes after forty seconds without interaction, restarting the timer on each interaction', async () => {
        const { onClose } = await open({ autoCloseMs: 10000 });
        vi.advanceTimersByTime(4000);
        key('ArrowDown');
        vi.advanceTimersByTime(39000);
        expect(onClose).not.toHaveBeenCalled();
        key('ArrowUp');
        vi.advanceTimersByTime(39000);
        expect(onClose).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1000);
        expect(onClose).toHaveBeenCalledWith({ automatic: true, fullGuide: false });
    });

    it('closes a manually opened guide after forty seconds idle', async () => {
        const { onClose } = await open();
        vi.advanceTimersByTime(39000);
        expect(onClose).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1000);
        expect(onClose).toHaveBeenCalledWith({ automatic: true, fullGuide: false });
    });

    it('closes on Back without restarting the current channel', async () => {
        const { onTune, onClose } = await open();
        const event = new CustomEvent('command', { detail: { command: 'back' }, bubbles: true, cancelable: true });
        document.activeElement?.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
        expect(onTune).not.toHaveBeenCalled();
        expect(onClose).toHaveBeenCalledWith({ automatic: false, fullGuide: false });
    });

    it('allows playback controls to pass through while the guide is open', async () => {
        const { onTune } = await open();
        for (const action of ['volumeup', 'volumedown', 'mute', 'playpause']) {
            const event = new CustomEvent('command', { detail: { command: action }, bubbles: true, cancelable: true });
            document.activeElement?.dispatchEvent(event);
            expect(event.defaultPrevented).toBe(false);
        }
        expect(onTune).not.toHaveBeenCalled();
    });

    it('refreshes programmes that ended while the guide stayed open', async () => {
        const { client } = await open();
        const calls = client.getLiveTvPrograms.mock.calls.length;
        for (let i = 0; i < 60; i++) {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
            vi.advanceTimersByTime(30000);
        }
        await settle();
        expect(document.querySelector('.floatingLiveGuide')).not.toBeNull();
        expect(client.getLiveTvPrograms.mock.calls.length).toBeGreaterThan(calls);
    });
});
