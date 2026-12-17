// Call assist: the agent's page beside a Genesys call.
//
// Address: /agent/?conversation=<Genesys conversation id>#key=<access key>
// The key after "#" never leaves the browser except as the Authorization header of this page's own requests.
// It connects to the gateway's event stream for the call, applies every change, and reconnects when the stream drops.
// All call text is inserted with textContent: nothing said on a call can become markup.

'use strict';

(() => {
    const params = new URLSearchParams(location.search);
    const conversationId = (params.get('conversation') || params.get('conversationId') || '').trim().toLowerCase();
    // Read as written: URLSearchParams would turn a "+" in a base64 key into a space, and the key would be refused
    const readKey = () => {
        const found = /(?:^|&)key=([^&]*)/.exec(location.hash.slice(1));
        if (!found) return '';
        try {
            return decodeURIComponent(found[1]);
        } catch {
            return found[1];
        }
    };
    const key = readKey();
    // The gateway's own rule, so an id it would refuse is caught here instead of reconnecting forever
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const RETRY_MS = [1000, 2000, 4000, 8000, 15000];

    const state = {
        connection: 'connecting', // connecting | open | reconnecting | denied | no-call
        transcription: 'on',
        // Whether this gateway writes notes; without them the page is the transcript only
        notesOn: false,
        call: null,
        lines: new Map(),
        offsetMs: 0,
        tab: 'transcript',
        switchedToNotes: false,
        // The transcript follows new lines while the agent is at its end
        stick: true,
        mark: null,
        done: new Set(),
        copy: '',
        feedback: null,
        retrying: false,
    };

    const $ = (id) => document.getElementById(id);
    const view = $('view');

    // Builds an element. Strings become text nodes, never HTML.
    const h = (tag, attrs, ...children) => {
        const el = document.createElement(tag);
        for (const [name, value] of Object.entries(attrs || {})) {
            if (value === false || value === null || value === undefined) continue;
            if (name === 'class') el.className = value;
            else if (name === 'style') {
                // Through the CSSOM: the page's CSP blocks style attributes
                for (const rule of String(value).split(';')) {
                    const at = rule.indexOf(':');
                    if (at > 0) el.style.setProperty(rule.slice(0, at).trim(), rule.slice(at + 1).trim());
                }
            } else if (name.startsWith('on')) el.addEventListener(name.slice(2), value);
            else el.setAttribute(name, value === true ? '' : String(value));
        }
        for (const child of children.flat()) {
            if (child === null || child === undefined || child === false) continue;
            el.append(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
        }
        return el;
    };

    const SVG_NS = 'http://www.w3.org/2000/svg';
    const icon = (paths, color = '#4a5161', size = 16) => {
        const svg = document.createElementNS(SVG_NS, 'svg');
        for (const [k, v] of Object.entries({
            width: size,
            height: size,
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: color,
            'stroke-width': 2,
            'stroke-linecap': 'round',
            'stroke-linejoin': 'round',
            'aria-hidden': 'true',
        })) {
            svg.setAttribute(k, String(v));
        }
        for (const d of paths) {
            const p = document.createElementNS(SVG_NS, 'path');
            p.setAttribute('d', d);
            svg.append(p);
        }
        return svg;
    };
    const ICONS = {
        info: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M12 11v5', 'M12 8h.01'],
        mute: ['M12 3a3 3 0 0 1 3 3v5a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3z', 'M19 11a7 7 0 0 1-14 0', 'M12 18v3', 'M4 4l16 16'],
        lock: ['M7 11h10a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2z', 'M8 11V8a4 4 0 0 1 8 0v3'],
        alert: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M12 7v6', 'M12 16.5h.01'],
        copy: ['M11 9h9v11h-9z', 'M5 15V5a2 2 0 0 1 2-2h8'],
        tick: ['M5 12.5l4.5 4.5L19 7.5'],
        back: ['M15 6l-6 6 6 6'],
    };

    const clock = (seconds) => {
        const s = Math.max(0, Math.floor(seconds || 0));
        const hours = Math.floor(s / 3600);
        const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
        const ss = String(s % 60).padStart(2, '0');
        return hours ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
    };
    const whoName = (speaker) => (speaker === 'agent' ? 'You' : 'Customer');

    const callSeconds = () => {
        const call = state.call;
        if (!call) return 0;
        if (call.status === 'ended') return call.at;
        return Math.max(call.at, (Date.now() + state.offsetMs - call.startedAtMs) / 1000);
    };

    const sortedLines = () => [...state.lines.values()].sort((a, b) => a.at - b.at);
    const finalLines = () => sortedLines().filter((l) => l.final);

    // ----- Header -----

    const renderHeader = () => {
        const call = state.call;
        const badge = $('badge');
        badge.hidden = !call;
        if (call) {
            const live = call.status === 'live';
            badge.className = `badge${live ? ' live' : ''}`;
            badge.replaceChildren(
                h('span', { class: 'dot' }),
                live ? 'LIVE' : 'ENDED',
                h('span', { class: 'mono', id: 'clock' }, clock(callSeconds())),
            );
        }

        const speakers = $('speakers');
        const live = call && call.status === 'live';
        speakers.hidden = !live || !call.speakers.length;
        if (live) {
            const talking = new Set(
                sortedLines()
                    .filter((l) => !l.final)
                    .map((l) => l.speaker),
            );
            speakers.replaceChildren(
                ...call.speakers.map((sp) =>
                    h(
                        'div',
                        { class: `speaker ${sp}${talking.has(sp) ? ' talking' : ''}` },
                        h('span', { class: 'dot' }),
                        h('span', { class: 'name' }, whoName(sp)),
                        talking.has(sp)
                            ? h(
                                  'span',
                                  { class: 'bars', 'aria-label': 'speaking' },
                                  h('span', { class: 'bar' }),
                                  h('span', { class: 'bar' }),
                                  h('span', { class: 'bar' }),
                              )
                            : h('span', { class: 'quiet' }, 'quiet'),
                    ),
                ),
            );
        }

        const tabs = $('tabs');
        tabs.hidden = !call;
        $('tab-transcript').setAttribute('aria-selected', String(state.tab === 'transcript'));
        $('tab-notes').hidden = !state.notesOn;
        $('tab-notes').setAttribute('aria-selected', String(state.tab === 'notes'));
        $('line-count').textContent = call ? String(finalLines().length) : '';
        $('notes-hint').textContent = call && call.status === 'live' ? '· after the call' : '';

        const banner = $('banner');
        banner.hidden = state.connection !== 'reconnecting';
        if (!banner.hidden) banner.replaceChildren(h('span', { class: 'spin' }), "Reconnecting. New lines appear when it's back.");
    };

    // ----- Whole-page states -----

    const card = (iconName, title, text, extra, bad) =>
        h(
            'section',
            { class: 'card' },
            h('span', { class: `ic${bad ? ' bad' : ''}` }, icon(ICONS[iconName], bad ? '#b42318' : '#4a5161')),
            h('div', { class: 'text' }, h('h2', {}, title), h('p', {}, text), extra || null),
        );

    const renderPageState = () => {
        view.className = 'view';
        if (state.connection === 'no-call') {
            view.replaceChildren(
                card(
                    'info',
                    'Open this page from a call',
                    'It shows the call open beside it in Genesys. This address does not name a call.',
                ),
            );
            return true;
        }
        if (state.connection === 'denied') {
            view.replaceChildren(
                card(
                    'lock',
                    "You can't see this call's notes",
                    'They are shown only to people allowed to see this call. If you think you should, ask your team lead.',
                ),
            );
            return true;
        }
        if (!state.call && state.connection === 'connecting') {
            view.replaceChildren(h('div', { class: 'empty' }, 'Connecting…'));
            return true;
        }
        if (!state.call) {
            view.replaceChildren(
                state.transcription === 'off'
                    ? card('mute', "This call isn't being transcribed", 'Transcription is switched off on this Weave gateway.')
                    : card(
                          'mute',
                          'Waiting for this call',
                          'Transcription starts when the call audio reaches Weave. Only calls in the queues and flows your Genesys admin has set up are transcribed, so if nothing appears, this call is not one of them.',
                      ),
            );
            return true;
        }
        return false;
    };

    // ----- Transcript -----

    // Keeps the end in view when the transcript grows without a redraw, for example when web fonts arrive
    const follow = new ResizeObserver(() => {
        if (state.tab === 'transcript' && state.stick && !state.mark) view.scrollTop = view.scrollHeight;
    });

    const lineEl = (line) =>
        h(
            'div',
            { class: `line ${line.speaker}${line.final ? '' : ' forming'}${state.mark === line.id ? ' marked' : ''}`, 'data-id': line.id },
            h('span', { class: 'at mono' }, line.final ? clock(line.at) : 'now'),
            h('span', { class: 'pip' }, h('span', {})),
            h(
                'div',
                { class: 'body' },
                h('span', { class: 'who' }, line.final ? whoName(line.speaker) : `${whoName(line.speaker)} · speaking`),
                h('span', { class: 'words' }, line.text, line.final ? null : h('span', { class: 'caret' })),
            ),
        );

    const markEl = (mark, call, isLastPause) => {
        if (mark.kind === 'paused') {
            if (!call.paused || !isLastPause) return null;
            return h(
                'div',
                { class: 'pause', role: 'status' },
                icon(ICONS.lock, '#b54708'),
                h(
                    'span',
                    {},
                    h('b', {}, 'Paused in Genesys. '),
                    'Nothing is heard or written until it resumes, for example while card details are taken.',
                ),
            );
        }
        if (mark.kind === 'resumed')
            return h(
                'div',
                { class: 'divider' },
                h(
                    'span',
                    {},
                    h('span', { class: 'mono' }, clock(mark.at)),
                    ` · Paused for ${Math.round(mark.skippedSeconds)} seconds, nothing recorded`,
                ),
            );
        if (mark.kind === 'gap')
            return h(
                'div',
                { class: 'divider' },
                h(
                    'span',
                    {},
                    h('span', { class: 'mono' }, clock(mark.at)),
                    ` · ${Math.max(1, Math.round(mark.seconds))} seconds missing, some words may be lost`,
                ),
            );
        return h(
            'div',
            { class: 'divider', 'data-lost': true },
            h(
                'span',
                {},
                h('span', { class: 'mono' }, clock(mark.at)),
                mark.speaker === 'agent' ? ' · Some of your words were missed' : " · Some of the customer's words were missed",
            ),
        );
    };

    const renderTranscript = () => {
        const call = state.call;
        view.className = 'view';
        view.setAttribute('role', 'log');
        view.setAttribute('aria-live', 'polite');
        view.setAttribute('aria-label', 'Transcript');

        const lastPause = call.marks.map((m) => m.kind).lastIndexOf('paused');
        const items = [
            ...sortedLines().map((line) => ({ at: line.at, order: line.final ? 1 : 2, el: () => lineEl(line) })),
            ...call.marks.map((mark, i) => ({ at: mark.at, order: 0, el: () => markEl(mark, call, i === lastPause) })),
        ].sort((a, b) => a.at - b.at || a.order - b.order);

        const children = [];
        if (state.mark)
            children.push(
                h(
                    'div',
                    { class: 'back-bar' },
                    h('button', { class: 'back', onclick: () => openTab('notes') }, icon(ICONS.back, 'currentColor', 14), 'Back to notes'),
                ),
            );
        let lastLost = false;
        for (const item of items) {
            const el = item.el();
            if (!el) continue;
            // Several lost turns in a row read as one gap
            const isLost = el.hasAttribute('data-lost');
            if (isLost && lastLost) continue;
            lastLost = isLost;
            children.push(el);
        }
        if (!sortedLines().length && !call.marks.length) {
            children.push(
                h(
                    'div',
                    { class: 'empty' },
                    call.status === 'live' ? 'The transcript appears here as people speak.' : 'Nothing was said that could be transcribed.',
                ),
            );
        }
        const log = h('div', { class: 'log' }, ...children);
        view.replaceChildren(log);
        follow.disconnect();
        follow.observe(log);

        if (state.mark) {
            view.querySelector(`[data-id="${CSS.escape(state.mark)}"]`)?.scrollIntoView({ block: 'center' });
        } else if (state.stick) {
            view.scrollTop = view.scrollHeight;
        }
    };

    // ----- Notes -----

    const chip = (item) =>
        item.at === null || item.at === undefined
            ? null
            : h(
                  'button',
                  { class: 'chip', title: 'Show this moment in the transcript', onclick: () => jumpTo(item.lineId) },
                  item.speaker ? `${whoName(item.speaker)} · ${clock(item.at)}` : clock(item.at),
              );

    const skeleton = () =>
        h(
            'div',
            { class: 'section', 'aria-hidden': 'true' },
            h('p', { class: 'eyebrow' }, 'Summary'),
            ...['92%', '100%', '96%', '70%'].map((w) => h('div', { class: 'sk', style: `width:${w}` })),
            h('p', { class: 'eyebrow', style: 'margin-top:14px' }, 'Next steps'),
            ...['78%', '64%', '71%'].map((w) => h('div', { class: 'sk', style: `width:${w}` })),
        );

    const renderNotes = () => {
        const call = state.call;
        view.className = 'view notes';
        view.removeAttribute('role');
        view.removeAttribute('aria-live');
        view.setAttribute('aria-label', 'Notes');
        const notes = call.notes;

        if (call.status === 'live' || notes.status === 'waiting') {
            view.replaceChildren(
                h('div', { class: 'empty' }, 'The notes appear here when the call ends: a summary, next steps and what was promised.'),
            );
            return;
        }
        if (notes.status === 'writing') {
            view.replaceChildren(
                h(
                    'section',
                    { class: 'card soft', role: 'status' },
                    h('span', { class: 'spin', style: 'width:18px;height:18px;margin-top:1px' }),
                    h(
                        'div',
                        { class: 'text' },
                        h('h2', {}, 'Writing the notes from this call'),
                        h('p', {}, 'They appear here when ready. The full transcript is already saved; you can read it in the meantime.'),
                    ),
                ),
                skeleton(),
                h('button', { class: 'btn', style: 'align-self:flex-start', onclick: () => openTab('transcript') }, 'Read the transcript'),
            );
            return;
        }
        if (notes.status === 'none') {
            view.replaceChildren(
                card('info', 'No notes for this call', 'Nothing was said that could be transcribed, so there is nothing to summarise.'),
            );
            return;
        }
        if (notes.status === 'failed') {
            view.replaceChildren(
                card(
                    'alert',
                    "The summary and next steps didn't come through",
                    'The transcript is complete. Try again, or write your wrap-up from the transcript.',
                    h(
                        'div',
                        {},
                        h('span', { class: 'small' }, notes.problem),
                        h(
                            'div',
                            { class: 'actions' },
                            h(
                                'button',
                                { class: 'btn primary', disabled: state.retrying, onclick: retryNotes },
                                state.retrying ? 'Trying again…' : 'Try again',
                            ),
                            h('button', { class: 'btn', onclick: () => openTab('transcript') }, 'Open the transcript'),
                        ),
                    ),
                    true,
                ),
            );
            return;
        }

        const n = notes.notes;
        const sections = [
            h(
                'section',
                { class: 'section' },
                n.headline ? h('h2', { class: 'headline' }, n.headline) : null,
                n.summary ? h('p', { class: 'summary' }, n.summary) : null,
            ),
        ];

        if (n.nextSteps.length) {
            const doneCount = n.nextSteps.filter((_, i) => state.done.has(i)).length;
            sections.push(
                h(
                    'section',
                    { class: 'section' },
                    h(
                        'div',
                        { class: 'section-head' },
                        h('h3', { class: 'eyebrow' }, 'Next steps'),
                        h('span', { class: 'mono' }, `${doneCount} of ${n.nextSteps.length} done`),
                    ),
                    h(
                        'div',
                        { class: 'steps' },
                        ...n.nextSteps.map((step, i) => {
                            const done = state.done.has(i);
                            return h(
                                'div',
                                { class: 'step' },
                                h(
                                    'button',
                                    {
                                        class: 'check',
                                        role: 'checkbox',
                                        'aria-checked': String(done),
                                        'aria-label': step.text,
                                        onclick: () => toggleStep(i),
                                    },
                                    done ? icon(ICONS.tick, '#fff', 11) : null,
                                ),
                                h(
                                    'span',
                                    { class: `words${done ? ' done' : ''}` },
                                    step.owner === 'customer' ? `Customer: ${step.text}` : step.text,
                                ),
                                chip(step),
                            );
                        }),
                    ),
                ),
            );
        }

        if (n.promises.length) {
            sections.push(
                h(
                    'section',
                    { class: 'section' },
                    h('h3', { class: 'eyebrow' }, 'Promised to the customer'),
                    ...n.promises.map((p) =>
                        h(
                            'div',
                            { class: 'promise' },
                            h('span', { class: 'rule' }),
                            h('span', { class: 'words' }, p.verbatim ? `“${p.text}”` : p.text),
                            chip(p),
                        ),
                    ),
                ),
            );
        }

        if (n.reason) {
            sections.push(
                h(
                    'section',
                    { class: 'section' },
                    h('h3', { class: 'eyebrow' }, 'Why they called'),
                    h('div', { class: 'reason' }, h('span', { class: 'words' }, n.reason.text), chip(n.reason)),
                ),
            );
        }

        sections.push(
            h(
                'section',
                { class: 'feedback' },
                h('span', {}, state.feedback === null ? 'Are these notes right?' : 'Thanks for telling us.'),
                state.feedback === null ? h('button', { class: 'btn', onclick: () => sendFeedback(true) }, 'Yes') : null,
                state.feedback === null ? h('button', { class: 'btn', onclick: () => sendFeedback(false) }, "Something's wrong") : null,
            ),
        );
        view.replaceChildren(...sections);
    };

    // ----- Footer -----

    const renderFooter = () => {
        const foot = $('footer');
        const call = state.call;
        if (!call || state.connection === 'denied' || state.connection === 'no-call') {
            foot.replaceChildren();
            return;
        }
        // Without notes there is nothing to copy, during the call or after it
        if (call.status === 'live' || !state.notesOn) {
            foot.replaceChildren(
                h(
                    'div',
                    { class: 'info' },
                    icon(ICONS.info, '#6b7280', 14),
                    'Written automatically from the call audio; it can contain mistakes.',
                ),
            );
            return;
        }
        const ready = call.notes.status === 'ready';
        const label = state.copy === 'ok' ? 'Copied' : 'Copy for wrap-up';
        const hint = !ready
            ? call.notes.status === 'writing'
                ? 'Available when the notes are ready'
                : 'There are no notes to copy'
            : state.copy === 'ok'
              ? 'Paste it into the wrap-up notes in Genesys'
              : state.copy === 'fail'
                ? 'Copy did not work here. Select the text in the notes instead.'
                : 'Summary, next steps and promises as plain text';
        foot.replaceChildren(
            h(
                'button',
                { class: `copy${state.copy === 'ok' ? ' done' : ''}`, disabled: !ready, onclick: copyWrapUp },
                icon(ICONS.copy, 'currentColor', 15),
                label,
            ),
            h('span', { class: 'hint', role: 'status' }, hint),
        );
    };

    // ----- Render -----

    const render = () => {
        renderHeader();
        if (!renderPageState()) {
            if (state.tab === 'notes') renderNotes();
            else renderTranscript();
        }
        renderFooter();
    };

    // ----- Actions -----

    const openTab = (tab) => {
        state.tab = tab;
        if (tab === 'notes') state.mark = null;
        if (tab === 'transcript' && !state.mark) state.stick = true;
        render();
        view.scrollTop = tab === 'transcript' && !state.mark ? view.scrollHeight : 0;
    };

    const jumpTo = (lineId) => {
        if (!lineId) return;
        state.mark = lineId;
        state.tab = 'transcript';
        render();
    };

    const toggleStep = (i) => {
        if (state.done.has(i)) state.done.delete(i);
        else state.done.add(i);
        renderNotes();
    };

    const api = (path, init = {}) =>
        fetch(`/api/v1/calls/${conversationId}${path}`, {
            ...init,
            cache: 'no-store',
            headers: { Authorization: `Bearer ${key}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
        });

    const retryNotes = async () => {
        state.retrying = true;
        renderNotes();
        try {
            await api('/notes', { method: 'POST' });
        } catch {
            // Not reached: the notes stay failed and Try again comes back
        } finally {
            state.retrying = false;
            render();
        }
    };

    const sendFeedback = (right) => {
        state.feedback = right;
        renderNotes();
        api('/feedback', { method: 'POST', body: JSON.stringify({ right }) }).catch(() => {});
    };

    const wrapUpText = () => {
        const n = state.call.notes.notes;
        const out = [];
        if (n.headline) out.push(n.headline);
        if (n.summary) out.push('', n.summary);
        if (n.nextSteps.length)
            out.push('', 'Next steps:', ...n.nextSteps.map((s) => `- ${s.owner === 'customer' ? 'Customer: ' : ''}${s.text}`));
        if (n.promises.length) out.push('', 'Promised:', ...n.promises.map((p) => `- ${p.text}`));
        if (n.reason) out.push('', `Why they called: ${n.reason.text}`);
        return out.join('\n');
    };

    const copyWrapUp = async () => {
        const text = wrapUpText();
        let ok;
        try {
            await navigator.clipboard.writeText(text);
            ok = true;
        } catch {
            // Frames without clipboard permission: fall back to a selected text area
            const area = h('textarea', { style: 'position:fixed;opacity:0' });
            area.value = text;
            document.body.append(area);
            area.select();
            try {
                ok = document.execCommand('copy');
            } catch {
                ok = false;
            }
            area.remove();
        }
        state.copy = ok ? 'ok' : 'fail';
        renderFooter();
        clearTimeout(copyWrapUp.timer);
        copyWrapUp.timer = setTimeout(() => {
            state.copy = '';
            renderFooter();
        }, 2500);
    };

    $('tab-transcript').addEventListener('click', () => openTab('transcript'));
    $('tab-notes').addEventListener('click', () => openTab('notes'));
    view.addEventListener('scroll', () => {
        if (state.tab === 'transcript' && !state.mark) state.stick = view.scrollTop + view.clientHeight >= view.scrollHeight - 40;
    });

    // ----- Live updates -----

    const applySnapshot = (data) => {
        state.transcription = data.transcription;
        state.notesOn = data.notes === 'on';
        if (!state.notesOn) state.tab = 'transcript';
        state.offsetMs = data.now - Date.now();
        state.call = data.call;
        state.lines = new Map((data.call ? data.call.lines : []).map((l) => [l.id, l]));
        if (state.call && state.call.status === 'ended' && !state.switchedToNotes) {
            state.switchedToNotes = true;
            if (state.notesOn) state.tab = 'notes';
        }
    };

    const apply = (type, data) => {
        if (type === 'snapshot') return applySnapshot(data);
        const call =
            state.call ||
            (state.call = {
                conversationId,
                status: 'live',
                speakers: [],
                startedAtMs: Date.now() + state.offsetMs,
                at: 0,
                paused: false,
                lines: [],
                marks: [],
                notes: { status: 'waiting' },
            });
        if (type === 'line') state.lines.set(data.line.id, data.line);
        else if (type === 'unline') state.lines.delete(data.id);
        else if (type === 'mark') call.marks.push(data.mark);
        else if (type === 'notes') call.notes = data.notes;
        else if (type === 'state') {
            const wasLive = call.status === 'live';
            Object.assign(call, { status: data.status, at: data.at, paused: data.paused, speakers: data.speakers });
            if (data.status === 'live' && !wasLive) {
                // A new session of the same call: its notes will be new too
                state.switchedToNotes = false;
                state.done = new Set();
                state.feedback = null;
            }
            if (data.status === 'ended' && !state.switchedToNotes && state.notesOn) {
                state.switchedToNotes = true;
                state.tab = 'notes';
                state.mark = null;
            }
        }
    };

    // Only redraws what an update can change
    let pending = false;
    const schedule = (type) => {
        if (type === 'line' || type === 'unline' || type === 'mark') {
            if (state.tab !== 'transcript' && state.call && state.call.status === 'live') {
                renderHeader();
                return;
            }
        }
        if (pending) return;
        pending = true;
        requestAnimationFrame(() => {
            pending = false;
            render();
        });
    };

    const connect = async (attempt = 0) => {
        let res;
        try {
            res = await fetch(`/api/v1/calls/${conversationId}/events`, { headers: { Authorization: `Bearer ${key}` }, cache: 'no-store' });
        } catch {
            return retry(attempt);
        }
        if (res.status === 401 || res.status === 403) {
            state.connection = 'denied';
            return render();
        }
        if (!res.ok || !res.body) return retry(attempt);

        state.connection = 'open';
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        try {
            for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                let cut;
                while ((cut = buffer.indexOf('\n\n')) >= 0) {
                    const block = buffer.slice(0, cut);
                    buffer = buffer.slice(cut + 2);
                    let type = 'message';
                    const data = [];
                    for (const line of block.split('\n')) {
                        if (line.startsWith('event: ')) type = line.slice(7);
                        else if (line.startsWith('data: ')) data.push(line.slice(6));
                    }
                    if (!data.length) continue;
                    apply(type, JSON.parse(data.join('\n')));
                    schedule(type);
                }
            }
        } catch {
            // The stream broke; reconnect below
        }
        retry(0);
    };

    const retry = (attempt) => {
        state.connection = 'reconnecting';
        render();
        setTimeout(() => connect(attempt + 1), RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]);
    };

    // The live clock
    setInterval(() => {
        const el = $('clock');
        if (el && state.call && state.call.status === 'live') el.textContent = clock(callSeconds());
    }, 1000);

    if (!UUID.test(conversationId)) {
        state.connection = 'no-call';
        render();
    } else if (!key) {
        state.connection = 'denied';
        render();
    } else {
        render();
        connect();
    }
})();
