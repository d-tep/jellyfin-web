import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface GuideOptions {
    element: HTMLElement;
    serverId: string;
    floatingOverlay: boolean;
    preservePositionOnRefresh: boolean;
    onStatus: (message: string) => void;
    onRender: (result: { date: Date; durationMs: number; programGrid: HTMLElement; timeslotHeaders: HTMLElement; channels: object[] }) => void;
    onProgramFocus: (program: { StartDate: string; EndDate: string; Name: string; Overview?: string }) => void;
    onChannelSelect: (id: string) => void;
    onProgramSelect: (program: { ChannelId: string; StartDate: string; EndDate: string; Name: string; Overview?: string }, isCurrent: boolean) => void;
}

const guideHarness = vi.hoisted(() => ({
    options: [] as GuideOptions[],
    destroyCalls: 0
}));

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
vi.mock('./guide', () => ({ default: class {
    constructor(options: GuideOptions) {
        guideHarness.options.push(options);
    }

    destroy() {
        guideHarness.destroyCalls++;
    }
} }));

import openFloatingGuide from './floatingGuide';

describe('floating playback guide', () => {
    let close: (() => void) | undefined;
    const now = Date.parse('2026-10-29T00:10:00Z');
    const flush = async () => {
        vi.advanceTimersToNextFrame();
        await Promise.resolve();
        await Promise.resolve();
    };
    const api = () => ({
        getCurrentUserId: vi.fn(() => 'owner'),
        serverId: vi.fn(() => 'server')
    });
    const open = (client = api(), onTune = vi.fn().mockResolvedValue(undefined)) => {
        const onClose = vi.fn();
        const handle = openFloatingGuide({ apiClient: client, channelId: 'one', onTune, onClose });
        close = handle.close;
        return { client, onTune, onClose, handle };
    };
    const options = () => {
        const guideOptions = guideHarness.options[0];
        if (!guideOptions) throw new Error('Native guide has not mounted');
        return guideOptions;
    };

    beforeEach(() => {
        guideHarness.options.length = 0;
        guideHarness.destroyCalls = 0;
        vi.useFakeTimers();
        vi.setSystemTime(now);
    });
    afterEach(() => {
        close?.();
        close = undefined;
        document.body.textContent = '';
        vi.useRealTimers();
    });

    it('mounts the native guide before the dialog closes without changing the stream', () => {
        const { onTune } = open();
        expect(options().element.closest('.floatingLiveGuide')).not.toBeNull();
        expect(options().serverId).toBe('server');
        expect(options().floatingOverlay).toBe(true);
        expect(options().preservePositionOnRefresh).toBe(true);
        expect(onTune).not.toHaveBeenCalled();
    });

    it('closes an automatically opened guide after ten seconds without interaction', async () => {
        const onClose = vi.fn();
        close = openFloatingGuide({ apiClient: api(), channelId: 'one', onTune: vi.fn(), onClose, autoCloseMs: 10000 }).close;
        await flush();
        const hint = document.querySelector<HTMLElement>('.floatingGuideAutoClose');
        expect(hint?.hidden).toBe(false);
        expect(hint?.textContent).toContain('Closing in 10 s');
        vi.advanceTimersByTime(9000);
        expect(onClose).not.toHaveBeenCalled();
        expect(hint?.textContent).toContain('Closing in 1 s');
        vi.advanceTimersByTime(1000);
        expect(onClose).toHaveBeenCalledWith({ automatic: true });
        expect(guideHarness.destroyCalls).toBe(1);
        expect(document.querySelector('.floatingLiveGuide')).toBeNull();
    });

    it('keeps an automatically opened guide open after interaction', async () => {
        const onClose = vi.fn();
        close = openFloatingGuide({ apiClient: api(), channelId: 'one', onTune: vi.fn(), onClose, autoCloseMs: 10000 }).close;
        await flush();
        vi.advanceTimersByTime(4000);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
        expect(document.querySelector<HTMLElement>('.floatingGuideAutoClose')?.hidden).toBe(true);
        vi.advanceTimersByTime(60000);
        expect(onClose).not.toHaveBeenCalled();
    });

    it('leaves a manually opened guide open until it is closed', async () => {
        const { onClose } = open();
        await flush();
        expect(document.querySelector<HTMLElement>('.floatingGuideAutoClose')?.hidden).toBe(true);
        vi.advanceTimersByTime(120000);
        expect(onClose).not.toHaveBeenCalled();
    });

    it('uses the native live-time range to maintain a current-time marker', async () => {
        open();
        await flush();
        const programGrid = document.createElement('div');
        programGrid.className = 'programGrid';
        const timeslotHeaders = document.createElement('div');
        timeslotHeaders.className = 'timeslotHeadersInner';
        options().element.append(programGrid, timeslotHeaders);
        options().onRender({
            date: new Date(now - 60 * 60 * 1000),
            durationMs: 24 * 60 * 60 * 1000,
            programGrid,
            timeslotHeaders,
            channels: []
        });
        vi.advanceTimersByTime(15000);
        expect(programGrid.querySelector<HTMLElement>('.guide-current-time-line')?.hidden).toBe(false);
        expect(timeslotHeaders.querySelector<HTMLElement>('.guide-current-time-label')?.textContent).toBeTruthy();
    });

    it('routes explicit channel selection to the tuner and closes the overlay', async () => {
        const { onTune, onClose } = open();
        await flush();
        options().onChannelSelect('two');
        await flush();
        expect(onTune).toHaveBeenCalledExactlyOnceWith('two');
        expect(onClose).toHaveBeenCalledWith({ automatic: false });
    });

    it('does not tune for scheduled programmes and exposes their details', async () => {
        const { onTune } = open();
        await flush();
        const scheduled = { ChannelId: 'two', StartDate: '2026-10-29T01:00:00Z', EndDate: '2026-10-29T02:00:00Z', Name: 'Scheduled programme', Overview: 'Programme detail' };
        options().onProgramFocus({ ...scheduled, Overview: 'Programme detail' });
        options().onProgramSelect(scheduled, false);
        expect(document.querySelector('.floatingGuideDetail')?.textContent).toContain('Programme detail');
        expect(document.querySelector('.floatingGuideStatus')?.textContent).toContain('scheduled');
        expect(onTune).not.toHaveBeenCalled();
    });

    it('tunes only a selected current programme', async () => {
        const { onTune } = open();
        await flush();
        options().onProgramSelect({ ChannelId: 'two', StartDate: '2026-10-29T00:00:00Z', EndDate: '2026-10-29T01:00:00Z', Name: 'Now' }, true);
        await flush();
        expect(onTune).toHaveBeenCalledExactlyOnceWith('two');
    });

    it('closes on Back without restarting the current channel', async () => {
        const { onTune, onClose } = open();
        await flush();
        const event = new CustomEvent('command', { detail: { command: 'back' }, bubbles: true, cancelable: true });
        document.activeElement?.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
        expect(onTune).not.toHaveBeenCalled();
        expect(onClose).toHaveBeenCalledWith({ automatic: false });
        expect(guideHarness.destroyCalls).toBe(1);
    });

    it('allows playback controls to pass through while the guide is open', async () => {
        const { onTune } = open();
        await flush();
        for (const action of ['volumeup', 'volumedown', 'mute', 'playpause']) {
            const event = new CustomEvent('command', { detail: { command: action }, bubbles: true, cancelable: true });
            document.activeElement?.dispatchEvent(event);
            expect(event.defaultPrevented).toBe(false);
        }
        expect(onTune).not.toHaveBeenCalled();
    });

    it('destroys the native guide exactly once even when both close events fire', async () => {
        open();
        await flush();
        close?.();
        expect(guideHarness.destroyCalls).toBe(1);
    });
});
