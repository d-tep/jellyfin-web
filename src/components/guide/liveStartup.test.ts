import { beforeEach, describe, expect, it, vi } from 'vitest';

const play = vi.fn();
vi.mock('../playback/playbackmanager', () => ({ playbackManager: { play: (options: unknown) => play(options) } }));

import { shouldStartLiveTv, startLiveTv, takeStartupGuide } from './liveStartup';

describe('Live TV startup', () => {
    const client = (recent: unknown[], first: unknown[]) => ({
        getCurrentUserId: () => 'user',
        serverId: () => 'server',
        getLiveTvChannels: vi.fn((query: { SortBy?: string }) => Promise.resolve({ Items: query.SortBy === 'DatePlayed' ? recent : first }))
    });
    let entry = 0;

    beforeEach(() => {
        play.mockReset().mockResolvedValue(undefined);
        sessionStorage.clear();
        window.history.replaceState({ key: 'entry' + (++entry), idx: 1 }, '');
    });

    it('plays the last-watched channel once per history entry and opens its guide', async () => {
        expect(shouldStartLiveTv({}, false)).toBe(true);
        await startLiveTv(client([{ Id: 'last', UserData: { LastPlayedDate: '2026-12-20T10:00:00Z' } }], [{ Id: 'first' }]));
        expect(play).toHaveBeenCalledWith({ ids: ['last'], serverId: 'server' });
        expect(shouldStartLiveTv({}, false)).toBe(false);
        expect(takeStartupGuide('other')).toBe(false);
        expect(takeStartupGuide('last')).toBe(true);
        expect(takeStartupGuide('last')).toBe(false);
    });

    it('falls back to the first channel when none was watched or the last one fails', async () => {
        await startLiveTv(client([{ Id: 'never', UserData: {} }], [{ Id: 'first' }]));
        expect(play).toHaveBeenCalledWith({ ids: ['first'], serverId: 'server' });
        window.history.replaceState({ key: 'next' + entry, idx: 2 }, '');
        play.mockReset().mockRejectedValueOnce(new Error('No stream')).mockResolvedValue(undefined);
        await startLiveTv(client([{ Id: 'last', UserData: { LastPlayedDate: '2026-12-20T10:00:00Z' } }], [{ Id: 'first' }]));
        expect(play.mock.calls.map(call => (call[0] as { ids: string[] }).ids[0])).toEqual(['last', 'first']);
        expect(takeStartupGuide('first')).toBe(true);
    });

    it('never starts for explicit tabs, restored views or unknown history entries', () => {
        expect(shouldStartLiveTv({ tab: '1' }, false)).toBe(false);
        expect(shouldStartLiveTv({}, true)).toBe(false);
        window.history.replaceState(null, '');
        expect(shouldStartLiveTv({}, false)).toBe(false);
    });
});
