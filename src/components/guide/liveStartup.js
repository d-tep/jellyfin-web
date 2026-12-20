import { playbackManager } from '../playback/playbackmanager';

const STARTED_ENTRIES = 'xtreamLiveStartupEntries';
const GUIDE_WINDOW_MS = 60000;
let pendingGuide = null;

// Each history entry starts playback once, so Back from the player shows Live TV
// instead of starting the channel again.
function entryKey() {
    const state = window.history.state;
    return state && typeof state.key === 'string' ? state.key : '';
}

function startedEntries() {
    try {
        const entries = JSON.parse(sessionStorage.getItem(STARTED_ENTRIES) || '[]');
        return Array.isArray(entries) ? entries : [];
    } catch {
        return [];
    }
}

function rememberEntry(key) {
    try {
        sessionStorage.setItem(STARTED_ENTRIES, JSON.stringify(startedEntries().filter(entry => entry !== key).concat(key).slice(-50)));
    } catch {
        // Without storage the entry is only guarded by the restored-view check.
    }
}

export function shouldStartLiveTv(params, isRestored) {
    if (isRestored || params.tab) return false;
    const key = entryKey();
    return !!key && !startedEntries().includes(key);
}

// Jellyfin records LastPlayedDate when a channel starts, so the server already knows
// the user's last-watched channel. The first channel by number is the fallback.
async function candidateChannels(apiClient) {
    const userId = apiClient.getCurrentUserId();
    const [recent, first] = await Promise.all([
        apiClient.getLiveTvChannels({ UserId: userId, SortBy: 'DatePlayed', SortOrder: 'Descending', Limit: 1, EnableImages: false, EnableUserData: true }),
        apiClient.getLiveTvChannels({ UserId: userId, Limit: 1, EnableImages: false, EnableUserData: false })
    ]);
    const ids = [];
    const last = recent?.Items?.[0];
    if (last?.UserData?.LastPlayedDate) ids.push(last.Id);
    const fallback = first?.Items?.[0]?.Id;
    if (fallback && !ids.includes(fallback)) ids.push(fallback);
    return ids;
}

export async function startLiveTv(apiClient) {
    const key = entryKey();
    if (!key) return false;
    rememberEntry(key);
    const ids = await candidateChannels(apiClient);
    for (const id of ids) {
        pendingGuide = { id, until: Date.now() + GUIDE_WINDOW_MS };
        try {
            await playbackManager.play({ ids: [id], serverId: apiClient.serverId() });
            return true;
        } catch {
            pendingGuide = null;
        }
    }
    return false;
}

// True once for the channel started by Live TV, so its guide opens automatically.
export function takeStartupGuide(channelId) {
    const pending = pendingGuide;
    if (!pending || pending.id !== channelId || Date.now() > pending.until) return false;
    pendingGuide = null;
    return true;
}
