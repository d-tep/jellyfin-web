import dialogHelper from '../dialogHelper/dialogHelper';
import inputManager from '../../scripts/inputManager';
import Guide from './guide';
import './floatingGuide.scss';

// Keep the native Guide mounted inside the player so its timeline, date
// navigation, channel ordering and focus rules stay in sync with Jellyfin.
export default function openFloatingGuide({ apiClient, channelId, onTune, onClose, autoCloseMs = 0 }) {
    const owner = apiClient.getCurrentUserId();
    const dialog = dialogHelper.createDialog({ enableHistory: false, autoFocus: false, scrollY: false });
    dialog.classList.add('dialog-fixedSize', 'floatingLiveGuide');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-label', 'Live TV guide');
    dialog.innerHTML = '<div class="floatingGuideHeader"><h2>Live TV guide</h2><button type="button" data-action="close">Close</button></div><div class="floatingGuideAutoClose" role="status" hidden></div><div class="floatingGuideDetail" aria-live="polite"></div><div class="floatingGuideNative"></div><div class="floatingGuideStatus" role="status" aria-live="polite">Loading guide…</div>';

    const detail = dialog.querySelector('.floatingGuideDetail');
    const status = dialog.querySelector('.floatingGuideStatus');
    const autoClose = dialog.querySelector('.floatingGuideAutoClose');
    const interactions = ['keydown', 'pointerdown', 'touchstart', 'wheel', 'command'];
    let guide;
    let closed = false;
    let closing = false;
    let tuning = false;
    let guideDestroyed = false;
    let autoCloseTimer = 0;
    let autoCloseTick = 0;
    let markerRange;
    const markerTimer = setInterval(updateCurrentTimeMarker, 15000);

    const stillOwned = () => apiClient.getCurrentUserId() === owner;
    const close = () => {
        if (!closed && !closing) {
            closing = true;
            dialogHelper.close(dialog);
        }
    };

    function keepOpen() {
        clearTimeout(autoCloseTimer);
        clearInterval(autoCloseTick);
        autoCloseTimer = 0;
        autoCloseTick = 0;
        autoClose.hidden = true;
        for (const name of interactions) document.removeEventListener(name, keepOpen, true);
    }

    async function tune(id) {
        if (!id || tuning || closed || closing || !stillOwned()) return;
        if (id === channelId) {
            close();
            return;
        }
        tuning = true;
        status.textContent = 'Switching channel…';
        try {
            await onTune(id);
            close();
        } catch {
            if (!closed && !closing) status.textContent = 'Could not switch channel. Try again or close the guide.';
        } finally {
            tuning = false;
        }
    }

    function displayProgram(program) {
        if (!program) return;
        const start = new Date(program.StartDate).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        const end = new Date(program.EndDate).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        detail.textContent = [start + '–' + end, program.Name, program.Overview].filter(Boolean).join(' · ');
    }

    function updateCurrentTimeMarker() {
        const grid = dialog.querySelector('.programGrid');
        const header = dialog.querySelector('.timeslotHeadersInner');
        if (!grid || !header || !markerRange) return;
        let line = grid.querySelector(':scope > .guide-current-time-line');
        if (!line) {
            line = document.createElement('div');
            line.className = 'guide-current-time-line';
            line.setAttribute('aria-hidden', 'true');
            grid.appendChild(line);
        }
        let label = header.querySelector(':scope > .guide-current-time-label');
        if (!label) {
            label = document.createElement('div');
            label.className = 'guide-current-time-label';
            label.setAttribute('aria-hidden', 'true');
            header.appendChild(label);
        }
        const now = Date.now();
        const visible = now >= markerRange.start && now < markerRange.end;
        line.hidden = label.hidden = !visible;
        if (!visible) return;
        const x = grid.scrollWidth * (now - markerRange.start) / (markerRange.end - markerRange.start);
        line.style.left = x + 'px';
        line.style.height = Math.max(grid.scrollHeight, grid.clientHeight) + 'px';
        label.style.left = x + 'px';
        label.textContent = new Date(now).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    }

    function initializeGuide() {
        if (closed || !stillOwned()) {
            close();
            return;
        }
        guide = new Guide({
            element: dialog.querySelector('.floatingGuideNative'),
            serverId: apiClient.serverId(),
            floatingOverlay: true,
            preservePositionOnRefresh: true,
            onStatus: message => {
                if (!stillOwned()) {
                    close();
                    return;
                }
                status.textContent = message;
            },
            onRender: ({ date, durationMs }) => {
                if (!stillOwned()) {
                    close();
                    return;
                }
                markerRange = { start: date.getTime(), end: date.getTime() + durationMs };
                updateCurrentTimeMarker();
            },
            onProgramFocus: program => {
                if (!stillOwned()) {
                    close();
                    return;
                }
                displayProgram(program);
            },
            onChannelSelect: id => {
                if (!stillOwned()) {
                    close();
                    return;
                }
                void tune(id);
            },
            onProgramSelect: (program, isCurrent) => {
                if (!stillOwned()) {
                    close();
                    return;
                }
                if (isCurrent) {
                    void tune(program?.ChannelId);
                } else {
                    displayProgram(program);
                    status.textContent = 'This programme is scheduled. Select a channel name to watch the live stream.';
                }
            }
        });
    }

    function destroyGuide() {
        if (guide && !guideDestroyed) {
            guideDestroyed = true;
            guide.destroy();
        }
    }

    function onCommand(event) {
        const action = event.detail.command;
        if (['volumeup', 'volumedown', 'mute', 'unmute', 'togglemute', 'play', 'pause', 'playpause'].includes(action)) return;
        if (action === 'back' || action === 'guide') {
            event.preventDefault();
            event.stopImmediatePropagation();
            close();
        }
    }

    dialog.addEventListener('keydown', event => {
        if (event.ctrlKey || event.altKey || event.metaKey) return;
        // Older Samsung WebViews expose their Back key only as keyCode.
        // eslint-disable-next-line @typescript-eslint/no-deprecated
        if (['Escape', 'GoBack', 'BrowserBack', 'Backspace'].includes(event.key) || event.keyCode === 10009 || event.key === 'g' || event.key === 'G') {
            event.preventDefault();
            event.stopPropagation();
            close();
        }
    });
    dialog.addEventListener('click', event => {
        const button = event.target.closest('button[data-action="close"]');
        if (button) {
            event.preventDefault();
            event.stopPropagation();
            close();
        }
    });
    dialog.addEventListener('closing', () => {
        keepOpen();
        closing = true;
        clearInterval(markerTimer);
        destroyGuide();
    });
    dialog.addEventListener('close', () => {
        keepOpen();
        closed = true;
        destroyGuide();
        inputManager.off(dialog, onCommand);
        onClose?.({ automatic: dialog.dataset.autoClosed === 'true' });
    }, { once: true });

    if (autoCloseMs > 0) {
        const ends = Date.now() + autoCloseMs;
        const paint = () => {
            autoClose.textContent = 'Closing in ' + Math.max(1, Math.ceil((ends - Date.now()) / 1000)) + ' s · press any button to keep the guide open';
        };
        paint();
        autoClose.hidden = false;
        autoCloseTick = setInterval(paint, 1000);
        autoCloseTimer = setTimeout(() => {
            keepOpen();
            dialog.dataset.autoClosed = 'true';
            close();
        }, autoCloseMs);
        for (const name of interactions) document.addEventListener(name, keepOpen, { capture: true, passive: true });
    }

    inputManager.on(dialog, onCommand);
    function showLoadError(error) {
        console.error('Unable to open the playback guide', error);
        if (!closed && !closing) status.textContent = 'Could not load the guide. Close it and try again.';
    }

    dialog.addEventListener('open', () => {
        if (closing || closed) return;
        if (dialog.backdrop) dialog.backdrop.style.background = 'transparent';
        try {
            initializeGuide();
        } catch (error) {
            showLoadError(error);
        }
    }, { once: true });
    void dialogHelper.open(dialog).catch(showLoadError);
    requestAnimationFrame(() => {
        if (!closing && !closed) dialog.querySelector('[data-action="close"]').focus();
    });
    return { close };
}
