import dialogHelper from '../dialogHelper/dialogHelper';
import inputManager from '../../scripts/inputManager';
import datetime from '../../scripts/datetime';
import './floatingGuide.scss';

const PROGRAM_TILES = 4;
const PROGRAM_WINDOW_MS = 12 * 60 * 60 * 1000;
const CACHE_MS = 5 * 60 * 1000;
const IDLE_CLOSE_MS = 40 * 1000;
const PREFETCH_BEFORE = 2;
const PREFETCH_AFTER = 4;
const KEY_CHANNEL_UP = 427;
const KEY_CHANNEL_DOWN = 428;

function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function channelNumber(channel) {
    const value = parseFloat(channel.ChannelNumber);
    return Number.isFinite(value) ? value : Infinity;
}

// Static channel-number order (1, 2, 3…); the shared category helper then keeps the full Guide's category order.
export async function orderGuideChannels(channels) {
    const byNumber = channels
        .map((channel, index) => ({ channel, index }))
        .sort((a, b) => {
            const left = channelNumber(a.channel);
            const right = channelNumber(b.channel);
            if (left !== right) return left < right ? -1 : 1;
            return a.index - b.index;
        })
        .map(entry => entry.channel);
    const categories = window.LiveTvCategories;
    if (!categories?.orderChannels) return byNumber;
    try {
        const ordered = await categories.orderChannels(byNumber);
        return Array.isArray(ordered) && ordered.length === byNumber.length ? ordered : byNumber;
    } catch {
        return byNumber;
    }
}

function time(value) {
    return datetime.getDisplayTime(new Date(value));
}

function remaining(program, now) {
    const minutes = Math.max(1, Math.ceil((Date.parse(program.EndDate) - now) / 60000));
    if (minutes < 60) return minutes + ' min left';
    const hours = Math.floor(minutes / 60);
    return hours + ' h' + (minutes % 60 ? ' ' + (minutes % 60) + ' min' : '') + ' left';
}

// Samsung-style channel bar: Full guide on the left, then one large block with the
// focused channel's logo and programmes. Up/Down step through channels in number order.
export default function openFloatingGuide({ apiClient, channelId, onTune, onClose, onFullGuide, autoCloseMs = 0 }) {
    const owner = apiClient.getCurrentUserId();
    const dialog = dialogHelper.createDialog({ enableHistory: false, autoFocus: false, scrollY: false });
    dialog.classList.add('dialog-fixedSize', 'floatingLiveGuide');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-label', 'Live TV guide');
    dialog.innerHTML = '<div class="floatingGuideBar">'
        + '<div class="floatingGuideSide">'
        + '<button type="button" class="floatingGuideSideButton" data-action="fullguide"><span class="material-icons" aria-hidden="true">grid_view</span><span>Full guide</span></button>'
        + '<button type="button" class="floatingGuideSideButton" data-action="record" hidden><span class="material-icons" aria-hidden="true">fiber_manual_record</span><span>Record</span></button>'
        + '</div>'
        + '<div class="floatingGuideChannels">'
        + '<div class="floatingGuidePeek" data-peek="-1" aria-hidden="true"></div>'
        + '<div class="floatingGuideChannel" aria-live="polite"></div>'
        + '<div class="floatingGuidePeek" data-peek="1" aria-hidden="true"></div>'
        + '</div>'
        + '</div>'
        + '<div class="floatingGuideDetail" aria-live="polite"></div>'
        + '<div class="floatingGuideStatus" role="status" aria-live="polite">Loading guide…</div>';

    const block = dialog.querySelector('.floatingGuideChannel');
    const detail = dialog.querySelector('.floatingGuideDetail');
    const status = dialog.querySelector('.floatingGuideStatus');
    const fullGuideButton = dialog.querySelector('[data-action="fullguide"]');
    const recordButton = dialog.querySelector('[data-action="record"]');
    const interactions = ['keydown', 'pointerdown', 'touchstart', 'wheel', 'command'];
    const programs = new Map();
    const pending = new Set();
    let channels = [];
    let index = -1;
    let column = 0;
    let closed = false;
    let closing = false;
    let tuning = false;
    let fullGuideRequested = false;
    let recordingAllowed = false;
    let recordingBusy = false;
    let statusTimer = 0;
    let idleTimer = 0;
    const refreshTimer = setInterval(() => renderChannel(true), 30000);

    const stillOwned = () => apiClient.getCurrentUserId() === owner;
    const active = () => !closed && !closing && stillOwned();
    const close = () => {
        if (!closed && !closing) {
            closing = true;
            dialogHelper.close(dialog);
        }
    };

    // Closes the bar after a period without interaction; any interaction restarts the 40 s timer.
    function armIdleClose(ms) {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
            if (!active()) return;
            // Never close underneath another dialog such as Record by time.
            if (Array.from(document.querySelectorAll('.dialog.opened')).some(other => other !== dialog)) {
                armIdleClose(IDLE_CLOSE_MS);
                return;
            }
            dialog.dataset.autoClosed = 'true';
            close();
        }, ms);
    }

    function keepOpen() {
        if (active()) armIdleClose(IDLE_CLOSE_MS);
    }

    function stopIdleClose() {
        clearTimeout(idleTimer);
        idleTimer = 0;
        for (const name of interactions) document.removeEventListener(name, keepOpen, true);
    }

    function currentChannel() {
        return channels[index];
    }

    function cached(id, now = Date.now()) {
        const entry = programs.get(id);
        if (!entry || now - entry.loaded > CACHE_MS) return null;
        // Drop programmes that ended while the overlay stayed open.
        return entry.items.filter(program => Date.parse(program.EndDate) > now);
    }

    async function loadPrograms(around) {
        const now = Date.now();
        const ids = [];
        for (let offset = -PREFETCH_BEFORE; offset <= PREFETCH_AFTER; offset++) {
            const channel = channels[(around + offset + channels.length) % channels.length];
            if (channel && !ids.includes(channel.Id) && !pending.has(channel.Id) && !cached(channel.Id, now)) ids.push(channel.Id);
        }
        if (!ids.length) return;
        for (const id of ids) pending.add(id);
        try {
            const result = await apiClient.getLiveTvPrograms({
                UserId: owner,
                ChannelIds: ids.join(','),
                MinEndDate: new Date(now).toISOString(),
                MaxStartDate: new Date(now + PROGRAM_WINDOW_MS).toISOString(),
                SortBy: 'StartDate',
                EnableImages: false,
                EnableTotalRecordCount: false,
                EnableUserData: false
            });
            if (!active()) return;
            const grouped = new Map(ids.map(id => [id, []]));
            for (const program of result?.Items || []) grouped.get(program.ChannelId)?.push(program);
            const loaded = Date.now();
            for (const [id, items] of grouped) {
                items.sort((a, b) => Date.parse(a.StartDate) - Date.parse(b.StartDate));
                programs.set(id, { loaded, items });
            }
        } catch (error) {
            console.error('Unable to load programmes for the playback guide', error);
            if (active()) status.textContent = 'Programme information could not be loaded. Channels can still be changed.';
        } finally {
            for (const id of ids) pending.delete(id);
        }
        if (active() && ids.includes(currentChannel()?.Id)) renderChannel(true);
    }

    function logo(channel, className) {
        const box = element('div', className);
        const tag = channel.ImageTags?.Primary;
        if (tag) {
            const image = element('img');
            image.alt = '';
            image.src = apiClient.getScaledImageUrl(channel.Id, { type: 'Primary', maxHeight: 160, tag });
            image.addEventListener('error', () => {
                image.remove();
                box.appendChild(element('span', 'floatingGuideLogoText', channel.Name || ''));
            }, { once: true });
            box.appendChild(image);
        } else {
            box.appendChild(element('span', 'floatingGuideLogoText', channel.Name || ''));
        }
        return box;
    }

    function renderPeek(peek, offset) {
        peek.textContent = '';
        const channel = channels.length > 2 || (channels.length === 2 && offset === 1) ? channels[(index + offset + channels.length) % channels.length] : null;
        peek.hidden = !channel;
        if (!channel) return;
        peek.appendChild(element('span', 'floatingGuidePeekNumber', channel.ChannelNumber || ''));
        peek.appendChild(element('span', 'floatingGuidePeekName', channel.Name || ''));
        const now = cached(channel.Id)?.[0];
        if (now && Date.parse(now.StartDate) <= Date.now()) peek.appendChild(element('span', 'floatingGuidePeekProgram', now.Name || ''));
    }

    function programTile(program, position, now) {
        const tile = element('button', 'floatingGuideProgram');
        tile.type = 'button';
        tile.dataset.index = String(position);
        if (!program) {
            tile.classList.add('floatingGuideProgram-now');
            tile.appendChild(element('span', 'floatingGuideProgramTime', 'Live'));
            tile.appendChild(element('span', 'floatingGuideProgramTitle', 'No guide information'));
            return tile;
        }
        const airing = Date.parse(program.StartDate) <= now;
        if (airing) tile.classList.add('floatingGuideProgram-now');
        const timeLine = element('span', 'floatingGuideProgramTime', (airing ? 'Now · ' : '') + time(program.StartDate) + ' – ' + time(program.EndDate));
        if (program.TimerId || program.SeriesTimerId) {
            tile.classList.add('floatingGuideProgram-scheduled');
            const icon = element('span', 'material-icons floatingGuideRecordIcon', 'fiber_manual_record');
            icon.setAttribute('aria-label', airing ? 'Recording' : 'Scheduled to record');
            timeLine.insertBefore(icon, timeLine.firstChild);
        }
        tile.appendChild(timeLine);
        tile.appendChild(element('span', 'floatingGuideProgramTitle', program.Name || 'Untitled programme'));
        if (airing) {
            const start = Date.parse(program.StartDate);
            const span = Math.max(1, Date.parse(program.EndDate) - start);
            const progress = element('span', 'floatingGuideProgress');
            const fill = element('span', 'floatingGuideProgressFill');
            fill.style.width = Math.min(100, Math.max(0, (now - start) / span * 100)) + '%';
            progress.appendChild(fill);
            tile.appendChild(progress);
            tile.appendChild(element('span', 'floatingGuideProgramLeft', remaining(program, now)));
        }
        return tile;
    }

    function visiblePrograms() {
        const channel = currentChannel();
        if (!channel) return [];
        const items = cached(channel.Id);
        if (!items) return null;
        return items.slice(0, PROGRAM_TILES);
    }

    function describe(program) {
        if (!program) {
            detail.textContent = '';
            return;
        }
        detail.textContent = [time(program.StartDate) + ' – ' + time(program.EndDate), program.Name, program.Overview].filter(Boolean).join(' · ');
    }

    function renderChannel(keepFocus) {
        if (!active()) return;
        const channel = currentChannel();
        if (!channel) return;
        const now = Date.now();
        const focusInBlock = block.contains(document.activeElement);
        block.textContent = '';
        block.classList.toggle('floatingGuideChannel-current', channel.Id === channelId);
        const identity = element('div', 'floatingGuideIdentity');
        identity.appendChild(logo(channel, 'floatingGuideLogo'));
        const label = element('div', 'floatingGuideIdentityText');
        label.appendChild(element('span', 'floatingGuideNumber', channel.ChannelNumber || ''));
        label.appendChild(element('span', 'floatingGuideName', channel.Name || ''));
        if (channel.Id === channelId) label.appendChild(element('span', 'floatingGuideWatching', 'Watching'));
        recordButton.setAttribute('aria-label', 'Record on ' + (channel.Name || 'this channel'));
        identity.appendChild(label);
        block.appendChild(identity);
        const list = element('div', 'floatingGuidePrograms');
        const items = visiblePrograms();
        if (items === null) {
            const placeholder = programTile(null, 0, now);
            placeholder.querySelector('.floatingGuideProgramTitle').textContent = 'Loading programmes…';
            list.appendChild(placeholder);
            void loadPrograms(index);
        } else if (!items.length || Date.parse(items[0].StartDate) > now) {
            list.appendChild(programTile(null, 0, now));
            items.slice(0, PROGRAM_TILES - 1).forEach((program, position) => {
                list.appendChild(programTile(program, position + 1, now));
            });
        } else {
            items.forEach((program, position) => {
                list.appendChild(programTile(program, position, now));
            });
        }
        block.appendChild(list);
        for (const peek of dialog.querySelectorAll('.floatingGuidePeek')) renderPeek(peek, Number(peek.dataset.peek));
        const tiles = list.querySelectorAll('.floatingGuideProgram');
        column = Math.min(column, tiles.length - 1);
        if (!keepFocus || focusInBlock) tiles[column]?.focus();
        describe(programAt(column));
    }

    function programAt(position) {
        const items = visiblePrograms();
        if (!items) return null;
        const now = Date.now();
        const offset = !items.length || Date.parse(items[0].StartDate) > now ? 1 : 0;
        return items[position - offset] || null;
    }

    function step(delta) {
        if (!channels.length) return;
        index = (index + delta + channels.length) % channels.length;
        renderChannel(false);
    }

    async function tune(id) {
        if (!id || tuning || !active()) return;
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

    function selectProgram(position) {
        const channel = currentChannel();
        if (!channel) return;
        const program = programAt(position);
        if (!program || Date.parse(program.StartDate) <= Date.now()) {
            void tune(channel.Id);
            return;
        }
        describe(program);
        if (recordingAllowed) {
            void toggleRecording(program, false);
            return;
        }
        status.textContent = 'Starts at ' + time(program.StartDate) + '. Select the current programme to watch ' + (channel.Name || 'this channel') + '.';
    }

    function flashStatus(text) {
        clearTimeout(statusTimer);
        status.textContent = text;
        statusTimer = setTimeout(() => {
            if (status.textContent === text) status.textContent = '';
        }, 4000);
    }

    // Schedules a one-off recording for the programme, or cancels its existing one.
    async function toggleRecording(program, airing, channel) {
        if (recordingBusy || !active()) return;
        keepOpen();
        if (program.SeriesTimerId && !program.TimerId) {
            flashStatus('Part of a series recording');
            return;
        }
        recordingBusy = true;
        clearTimeout(statusTimer);
        status.textContent = program.TimerId ? 'Cancelling recording…' : 'Scheduling recording…';
        try {
            if (program.TimerId) {
                if (program.TimerId === 'scheduled') {
                    const updated = await apiClient.getItem(owner, program.Id);
                    if (!updated?.TimerId) throw new Error('Timer not found for programme ' + program.Id);
                    program.TimerId = updated.TimerId;
                }
                await apiClient.cancelLiveTvTimer(program.TimerId);
                delete program.TimerId;
                if (active()) flashStatus('Recording cancelled');
            } else {
                const defaults = await apiClient.getNewLiveTvTimerDefaults({ programId: program.Id });
                await apiClient.createLiveTvTimer(defaults);
                const updated = await apiClient.getItem(owner, program.Id).catch(() => null);
                program.TimerId = updated?.TimerId || 'scheduled';
                const where = channel && channel.Id !== channelId ? ' on ' + (channel.Name || 'this channel') : '';
                if (active()) flashStatus(airing ? 'Recording ' + (program.Name || 'programme') + where : 'Recording scheduled');
            }
            if (active()) renderChannel(true);
        } catch (error) {
            console.error('Unable to change the recording', error);
            if (active()) flashStatus('Could not change the recording. Try again.');
        } finally {
            recordingBusy = false;
        }
    }

    function openFullGuide() {
        if (!active()) return;
        fullGuideRequested = true;
        close();
    }

    async function openRecording() {
        const recording = window.ManualGuideRecording;
        if (!recording || !active()) return;
        keepOpen();
        // Record the channel shown in the bar, which may differ from the one playing.
        const channel = currentChannel();
        const airing = programAt(0);
        if (airing && Date.parse(airing.StartDate) <= Date.now()) {
            // Record toggles: it cancels a one-off recording already running on the shown channel.
            void toggleRecording(airing, true, channel);
            return;
        }
        const opened = await recording.open(channel?.Id).catch(() => false);
        if (!opened && active()) status.textContent = 'Recording is not available for this account.';
    }

    function focusSide(button) {
        if (button && !button.hidden) button.focus();
    }

    function onKeyDown(event) {
        if (event.ctrlKey || event.altKey || event.metaKey) return;
        // Older Samsung WebViews expose their Back and channel keys only as keyCode.
        const code = event.keyCode;
        if (['Escape', 'GoBack', 'BrowserBack', 'Backspace'].includes(event.key) || code === 10009 || event.key === 'g' || event.key === 'G') {
            event.preventDefault();
            event.stopPropagation();
            close();
            return;
        }
        const target = document.activeElement;
        const inSide = !!target?.closest?.('.floatingGuideSide');
        const tile = target?.closest?.('.floatingGuideProgram');
        let handled = true;
        if (code === KEY_CHANNEL_UP || event.key === 'ChannelUp' || event.key === 'PageUp') {
            step(-1);
        } else if (code === KEY_CHANNEL_DOWN || event.key === 'ChannelDown' || event.key === 'PageDown') {
            step(1);
        } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
            const delta = event.key === 'ArrowUp' ? -1 : 1;
            if (inSide) {
                const buttons = Array.from(dialog.querySelectorAll('.floatingGuideSideButton')).filter(button => !button.hidden);
                const next = buttons[buttons.indexOf(target) + delta];
                if (next) next.focus();
            } else {
                step(delta);
            }
        } else if (event.key === 'ArrowLeft') {
            if (inSide) {
                // Already at the left edge.
            } else if (!tile || Number(tile.dataset.index) === 0) {
                focusSide(fullGuideButton);
            } else {
                column = Number(tile.dataset.index) - 1;
                block.querySelector(`.floatingGuideProgram[data-index="${column}"]`)?.focus();
                describe(programAt(column));
            }
        } else if (event.key === 'ArrowRight') {
            if (inSide || !tile) {
                block.querySelector(`.floatingGuideProgram[data-index="${column}"]`)?.focus();
            } else {
                const next = block.querySelector(`.floatingGuideProgram[data-index="${Number(tile.dataset.index) + 1}"]`);
                if (next) {
                    column = Number(tile.dataset.index) + 1;
                    next.focus();
                    describe(programAt(column));
                }
            }
        } else if ((event.key === 'Enter' || code === 13) && target instanceof HTMLButtonElement && dialog.contains(target)) {
            // Activate explicitly: some remotes send only keydown, and preventDefault stops a second native click.
            target.click();
        } else {
            handled = false;
        }
        if (handled) {
            event.preventDefault();
            event.stopPropagation();
        }
    }

    function onCommand(event) {
        const action = event.detail.command;
        if (['volumeup', 'volumedown', 'mute', 'unmute', 'togglemute', 'play', 'pause', 'playpause'].includes(action)) return;
        if (action === 'back' || action === 'guide') {
            event.preventDefault();
            event.stopImmediatePropagation();
            close();
        } else if (action === 'channelup' || action === 'channeldown') {
            event.preventDefault();
            event.stopImmediatePropagation();
            step(action === 'channelup' ? -1 : 1);
        }
    }

    dialog.addEventListener('keydown', onKeyDown);
    dialog.addEventListener('click', event => {
        const target = event.target;
        if (!(target instanceof Element)) return;
        const action = target.closest('[data-action]')?.getAttribute('data-action');
        const tile = target.closest('.floatingGuideProgram');
        const peek = target.closest('.floatingGuidePeek');
        if (!action && !tile && !peek) return;
        event.preventDefault();
        event.stopPropagation();
        if (action === 'fullguide') {
            openFullGuide();
        } else if (action === 'record') {
            void openRecording();
        } else if (tile) {
            column = Number(tile.dataset.index);
            selectProgram(column);
        } else {
            step(Number(peek.dataset.peek));
        }
    });
    dialog.addEventListener('focusin', event => {
        const tile = event.target instanceof Element ? event.target.closest('.floatingGuideProgram') : null;
        if (tile) {
            column = Number(tile.dataset.index);
            describe(programAt(column));
        }
    });
    dialog.addEventListener('closing', () => {
        stopIdleClose();
        closing = true;
        clearInterval(refreshTimer);
    });
    dialog.addEventListener('close', () => {
        stopIdleClose();
        closed = true;
        clearInterval(refreshTimer);
        clearTimeout(statusTimer);
        inputManager.off(dialog, onCommand);
        onClose?.({ automatic: dialog.dataset.autoClosed === 'true', fullGuide: fullGuideRequested });
        // Navigate only after the dialog is gone so the full Guide gets focus.
        if (fullGuideRequested && stillOwned()) onFullGuide?.();
    }, { once: true });

    // Startup opens use a shorter first timeout; the bar never shows a countdown.
    armIdleClose(autoCloseMs > 0 ? autoCloseMs : IDLE_CLOSE_MS);
    for (const name of interactions) document.addEventListener(name, keepOpen, { capture: true, passive: true });

    inputManager.on(dialog, onCommand);

    async function initialize() {
        try {
            const result = await apiClient.getLiveTvChannels({
                UserId: owner,
                EnableImageTypes: 'Primary',
                EnableUserData: false,
                AddCurrentProgram: false,
                Limit: 1000
            });
            if (!active()) {
                if (!stillOwned()) close();
                return;
            }
            channels = await orderGuideChannels(result?.Items || []);
            if (!active()) return;
            if (!channels.length) {
                status.textContent = 'No Live TV channels are available for this account.';
                fullGuideButton.focus();
                return;
            }
            index = Math.max(0, channels.findIndex(channel => channel.Id === channelId));
            status.textContent = '';
            renderChannel(false);
        } catch (error) {
            console.error('Unable to open the playback guide', error);
            if (active()) {
                status.textContent = 'Could not load the guide. Close it and try again.';
                fullGuideButton.focus();
            }
        }
        const recording = window.ManualGuideRecording;
        if (recording && active()) {
            const allowed = await recording.available().catch(() => false);
            recordingAllowed = !!allowed;
            if (active()) recordButton.hidden = !allowed;
        }
    }

    dialog.addEventListener('open', () => {
        if (closing || closed) return;
        if (dialog.backdrop) dialog.backdrop.style.background = 'transparent';
        void initialize();
    }, { once: true });
    void dialogHelper.open(dialog).catch(error => {
        console.error('Unable to open the playback guide', error);
    });
    requestAnimationFrame(() => {
        if (!closing && !closed && !dialog.contains(document.activeElement)) fullGuideButton.focus();
    });
    return { close };
}
