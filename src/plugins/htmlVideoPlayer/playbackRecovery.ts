interface Snapshot {
    position: number;
    duration: number;
    paused: boolean;
    seeking: boolean;
    ended: boolean;
}

interface RecoveryOptions {
    startPosition: number;
    snapshot: () => Snapshot;
    refresh: (position: number, isCurrent: () => boolean) => Promise<void>;
    failed: () => void;
}

export class PlaybackRecovery {
    private attempts = 0;
    private generation = 0;
    private disposed = false;
    private pending = false;
    private lastProgress = Date.now();
    private requestStarted = 0;
    private position: number;
    private readonly timer: ReturnType<typeof setInterval>;

    constructor(private readonly options: RecoveryOptions) {
        this.position = options.startPosition;
        this.timer = setInterval(this.tick, 1000);
    }

    dispose() {
        this.disposed = true;
        this.generation++;
        clearInterval(this.timer);
    }

    cancel() {
        this.generation++;
        this.pending = false;
        this.position = this.options.snapshot().position;
        this.lastProgress = Date.now();
    }

    private tick = () => {
        if (this.disposed) return;
        const state = this.options.snapshot();
        if (this.pending) {
            if (Date.now() - this.requestStarted >= 30000) {
                this.generation++;
                this.pending = false;
                console.warn('[playback-recovery] Refresh timed out');
                this.recover(true);
            }
            return;
        }
        if ((state.paused && !state.ended) || state.seeking) {
            this.lastProgress = Date.now();
            this.position = state.position;
            return;
        }
        if (state.position > this.position + 0.25) {
            this.position = state.position;
            this.lastProgress = Date.now();
        }
        if (Date.now() - this.lastProgress >= 20000) this.recover();
    };

    recover(refreshTimedOut = false): boolean {
        if (this.disposed) return false;
        if (this.pending) return true;
        const state = this.options.snapshot();
        if (state.seeking || (state.paused && !state.ended && !refreshTimedOut)) return false;
        // Never restart a normally completed episode or advance the play queue on a truncated one.
        if (state.duration - state.position <= 5) return false;
        if (this.attempts === 5) {
            this.dispose();
            this.options.failed();
            return true;
        }
        this.attempts++;
        this.pending = true;
        this.requestStarted = Date.now();
        this.lastProgress = Date.now();
        const generation = ++this.generation;
        const isCurrent = () => !this.disposed && generation === this.generation;
        console.warn(`[playback-recovery] Refresh attempt ${this.attempts}/5`);
        this.options.refresh(this.position, isCurrent).then(() => {
            if (!isCurrent()) return;
            this.pending = false;
            this.lastProgress = Date.now();
        }, () => {
            if (!isCurrent()) return;
            console.warn('[playback-recovery] Refresh failed');
            this.pending = false;
            // Back off before another attempt, including failures returned immediately by the server.
            this.lastProgress = Date.now() - 15000;
        });
        return true;
    }
}
