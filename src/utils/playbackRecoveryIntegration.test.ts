import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const source = readFileSync(resolve('src/components/playback/playbackmanager.js'), 'utf8');
const changeStream = source.slice(source.indexOf('        function changeStream('), source.indexOf('        function changeStreamToUrl('));
const setSource = source.slice(source.indexOf('        function setSrcIntoPlayer('), source.indexOf('        async function translateItemsForPlayback('));

function fixture() {
    const item = { Id: 'episode', ServerId: 'server', MediaType: 'Video' };
    const mediaSource = { Id: 'source', hasAlternateVersions: true };
    const data = {
        streamInfo: { liveStreamId: null, lastMediaInfoQuery: {}, mediaSource },
        audioStreamIndex: 2,
        subtitleStreamIndex: 6,
        secondarySubtitleStreamIndex: 3,
        maxStreamingBitrate: 25000000
    };
    const player = { getDeviceProfile: vi.fn().mockResolvedValue({}), play: vi.fn().mockResolvedValue(undefined) };
    const api = { stopActiveEncodings: vi.fn().mockResolvedValue(undefined) };
    const getInfo = vi.fn().mockResolvedValue({ MediaSources: [{ Id: 'source', SupportsTranscoding: true }] });
    const createInfo = vi.fn((_api, _type, _item, _source, ticks) => ({
        url: 'https://server/new-session.m3u8',
        playSessionId: 'new-session',
        playerStartPositionTicks: ticks
    }));
    const progress = vi.fn();
    const nativeError = vi.fn();
    // Execute only the repository's own functions with isolated, synthetic dependencies.
    // eslint-disable-next-line sonarjs/code-eval
    const refresh: (ticks: number, guard: () => boolean) => Promise<void> = runInNewContext(
        changeStream + setSource + '\n(ticks, guard) => changeStream(player, ticks, {recoveryGuard:guard,EnableDirectPlay:false,EnableDirectStream:false})',
        {
            player,
            canPlayerSeek: () => true,
            getPlayerData: () => data,
            self: {
                currentItem: () => item,
                currentMediaSource: () => mediaSource,
                playSessionId: () => 'old-session',
                getMaxStreamingBitrate: () => 25000000
            },
            ServerConnections: { getApiClient: () => api },
            getDefaultPlayOptions: () => ({ fullscreen: true }),
            getPlaybackInfo: getInfo,
            validatePlaybackInfoResult: () => true,
            createStreamInfo: createInfo,
            sendProgressUpdate: progress,
            onPlaybackError: nativeError,
            getMediaError: () => 'NETWORK_ERROR'
        });
    return { refresh, player, api, getInfo, createInfo, data, progress, nativeError };
}

describe('playback manager fresh-stream recovery', () => {
    it('requests a new session at the exact position with audio/subtitle choices and replaces only the stream', async () => {
        const f = fixture();
        await f.refresh(7970000000, () => true);
        const query = f.getInfo.mock.calls[0][6];
        expect(query).toMatchObject({
            startPosition: 7970000000, audioStreamIndex: 2, subtitleStreamIndex: 6,
            enableDirectPlay: false, enableDirectStream: false
        });
        expect(f.api.stopActiveEncodings).toHaveBeenCalledWith('old-session');
        expect(f.player.play).toHaveBeenCalledWith(expect.objectContaining({
            playerStartPositionTicks: 7970000000, playSessionId: 'new-session',
            resetSubtitleOffset: false, isPlaybackRecovery: true, fullscreen: true
        }));
        expect(f.data.secondarySubtitleStreamIndex).toBe(3);
        expect(f.createInfo.mock.calls[0][3]).toMatchObject({ DefaultSecondarySubtitleStreamIndex: 3 });
        expect(f.progress).toHaveBeenCalledTimes(1);
    });

    it('discards a late session response after stop or seek without changing the player', async () => {
        const f = fixture();
        await f.refresh(7970000000, () => false);
        expect(f.api.stopActiveEncodings).not.toHaveBeenCalled();
        expect(f.player.play).not.toHaveBeenCalled();
    });

    it('propagates source and player failures to the bounded controller instead of native fallback', async () => {
        const f = fixture();
        f.getInfo.mockResolvedValueOnce({ ErrorCode: 'NoCompatibleStream', MediaSources: [] });
        await expect(f.refresh(7970000000, () => true)).rejects.toThrow('no media source');
        f.player.play.mockRejectedValueOnce(new Error('network'));
        await expect(f.refresh(7970000000, () => true)).rejects.toThrow('network');
        expect(f.nativeError).not.toHaveBeenCalled();
    });

    it('checks cancellation again after stopping the old encoder', async () => {
        const f = fixture();
        let active = true;
        f.api.stopActiveEncodings.mockImplementationOnce(async () => {
            active = false;
        });
        await f.refresh(7970000000, () => active);
        expect(f.player.play).not.toHaveBeenCalled();
    });
});
