import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveStallRecovery, PlaybackRecovery } from '../plugins/htmlVideoPlayer/playbackRecovery';

function fixture() {
    const state = { position: 797, duration: 2400, paused: false, seeking: false, ended: false };
    const refresh = vi.fn<(position: number, isCurrent: () => boolean) => Promise<void>>().mockResolvedValue();
    const failed = vi.fn();
    const recovery = new PlaybackRecovery({ startPosition: state.position, snapshot: () => state, refresh, failed });
    return { state, refresh, failed, recovery };
}

describe('TV playback recovery', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    });
    afterEach(() => {
        vi.clearAllTimers();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('refreshes at the source-clock position only after twenty seconds without progress', async () => {
        const f = fixture();
        await vi.advanceTimersByTimeAsync(19000);
        expect(f.refresh).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1000);
        expect(f.refresh).toHaveBeenCalledWith(797, expect.any(Function));
        f.state.position = 801;
        await vi.advanceTimersByTimeAsync(1000);
        await vi.advanceTimersByTimeAsync(19000);
        expect(f.refresh).toHaveBeenCalledTimes(1);
        f.recovery.dispose();
    });

    it('makes exactly five attempts before reporting a retry error', async () => {
        const f = fixture();
        await vi.advanceTimersByTimeAsync(120000);
        expect(f.refresh).toHaveBeenCalledTimes(5);
        expect(f.failed).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(120000);
        expect(f.refresh).toHaveBeenCalledTimes(5);
    });

    it('backs off failed requests and does not fall back to unbounded retries', async () => {
        const f = fixture();
        f.refresh.mockRejectedValue(new Error('offline'));
        f.recovery.recover();
        await vi.advanceTimersByTimeAsync(25000);
        expect(f.refresh).toHaveBeenCalledTimes(5);
        expect(f.failed).toHaveBeenCalledTimes(1);
    });

    it('ignores pause, seeking, and normal completion but recovers a truncated end', () => {
        const f = fixture();
        f.state.paused = true;
        expect(f.recovery.recover()).toBe(false);
        f.state.paused = false;
        f.state.seeking = true;
        expect(f.recovery.recover()).toBe(false);
        f.state.seeking = false;
        f.state.position = 2398;
        expect(f.recovery.recover()).toBe(false);
        f.state.position = 797;
        f.state.ended = true;
        f.state.paused = true;
        expect(f.recovery.recover()).toBe(true);
        expect(f.refresh).toHaveBeenCalledTimes(1);
    });

    it('does not retry while paused, and resumes the watchdog on unpause', async () => {
        const f = fixture();
        f.state.paused = true;
        await vi.advanceTimersByTimeAsync(60000);
        expect(f.refresh).not.toHaveBeenCalled();
        f.state.paused = false;
        await vi.advanceTimersByTimeAsync(20000);
        expect(f.refresh).toHaveBeenCalledTimes(1);
    });

    it('deduplicates errors and invalidates requests on stop or manual seek', () => {
        const f = fixture();
        f.refresh.mockReturnValue(new Promise(() => undefined));
        f.recovery.recover();
        f.recovery.recover();
        expect(f.refresh).toHaveBeenCalledTimes(1);
        const guard = f.refresh.mock.calls[0][1];
        expect(guard()).toBe(true);
        f.recovery.cancel();
        expect(guard()).toBe(false);
        f.recovery.recover();
        const nextGuard = f.refresh.mock.calls[1][1];
        f.recovery.dispose();
        expect(nextGuard()).toBe(false);
        expect(f.recovery.recover()).toBe(false);
    });

    it('bounds hanging refreshes and invalidates their late responses', async () => {
        const f = fixture();
        f.refresh.mockReturnValue(new Promise(() => undefined));
        f.recovery.recover();
        const guard = f.refresh.mock.calls[0][1];
        await vi.advanceTimersByTimeAsync(150000);
        expect(guard()).toBe(false);
        expect(f.refresh).toHaveBeenCalledTimes(5);
        expect(f.failed).toHaveBeenCalledTimes(1);
    });

    it('bounds a source replacement that leaves the video element paused', async () => {
        const f = fixture();
        f.refresh.mockReturnValue(new Promise(() => undefined));
        f.recovery.recover();
        f.state.paused = true;
        await vi.advanceTimersByTimeAsync(150000);
        expect(f.refresh).toHaveBeenCalledTimes(5);
        expect(f.failed).toHaveBeenCalledTimes(1);
    });
});

describe('TV Live TV stall recovery', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    });
    afterEach(() => {
        vi.clearAllTimers();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    function live(channelId: string) {
        const state = { position: 0, duration: 0, paused: false, seeking: false, ended: false };
        const retune = vi.fn();
        const failed = vi.fn();
        const recovery = new LiveStallRecovery({ channelId, snapshot: () => state, retune, failed });
        return { state, retune, failed, recovery };
    }

    it('re-tunes after twelve seconds frozen once playing, but allows a slow start', async () => {
        const f = live('a');
        await vi.advanceTimersByTimeAsync(20000);
        expect(f.retune).not.toHaveBeenCalled();
        f.state.position = 147.5;
        await vi.advanceTimersByTimeAsync(11000);
        expect(f.retune).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(2000);
        expect(f.retune).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(60000);
        expect(f.retune).toHaveBeenCalledTimes(1);
    });

    it('does not re-tune while paused', async () => {
        const f = live('b');
        f.state.position = 10;
        f.state.paused = true;
        await vi.advanceTimersByTimeAsync(60000);
        expect(f.retune).not.toHaveBeenCalled();
        f.recovery.dispose();
    });

    it('stops with an error after three re-tunes of one channel within five minutes', () => {
        for (let i = 0; i < 3; i++) expect(live('c').recovery.recover()).toBe(true);
        const f = live('c');
        f.recovery.recover();
        expect(f.retune).not.toHaveBeenCalled();
        expect(f.failed).toHaveBeenCalledTimes(1);
    });
});
