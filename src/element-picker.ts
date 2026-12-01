// Picking part of a page in the app preview, to tell the agent about it.
//
// The script runs INSIDE the previewed page, in a JavaScript world of its own
// (main.ts, 'preview-pick'): it shares the page's DOM but not its globals, so
// the page can neither see it nor fake its answer. It returns a promise that
// settles on the click, on Escape, or on cancelPickScript.
//
// "Chat about element": the page is frozen (clicks do nothing there, scrolling
// still works) and the next left-click picks. No hover highlight: the clicked
// thing gets a numbered box outline, which stays while the person writes about
// it in the note pinned beside it (Dec 2026: several at once, one per pick),
// and goes when the notes are sent or that note is removed.
//
// What a click lands on is the point of the design: things a person can SEE
// and name, never the stack of layout <div>s around them. A click on content
// (text, an image, a button, a link, a field, a heading) picks that. A click on
// the empty part of a card or section picks the card or section: a box that
// draws something itself (background, border, shadow) or a named one
// (a landmark, anything with an id). A plain wrapper is never the answer.

export interface PickedElement {
    /** Path, query and hash: the origin is a container address, useless to the agent. */
    page: string;
    /** The opening tag as written, attributes and all, cut short if long. */
    tag: string;
    /** What it says: its text, or for an image or field, its alt, label or placeholder. */
    text: string;
    /** The nearest named section around it, as a selector ('' when none). */
    inside: string;
    /** A CSS selector that finds it, from the nearest unique id down. */
    path: string;
    /**
     * The file that renders it, from the nearest data-zeltro-src at or above
     * it ('' when none). Projects add these in dev, per the projects'
     * AGENTS.md: a path relative to the project, optionally with :line.
     */
    source: string;
    /** Where it is in the page's viewport, in CSS pixels, for the screenshot. */
    rect: { x: number; y: number; width: number; height: number };
    viewport: { width: number; height: number };
}

export interface PickerLabels {
    /** Shown at the top of the frozen page, e.g. "Click what you want to talk about · Esc to cancel". */
    hint: string;
    /** The number the pick's outline carries, matching its note in the app. */
    n?: number;
}

/** Where each numbered outline's element is now, in the page's viewport (CSS px); null when it's gone. */
export type MarkRects = Record<string, { x: number; y: number; width: number; height: number; vw: number; vh: number } | null>;

// Turned into source with toString() and run in the page, so it must stand
// alone: nothing from this module's scope, and nothing the compiler would
// rewrite into a helper.
function runPicker(labels: PickerLabels): Promise<PickedElement | null> {
    const w = window as any;
    if (w.__zeltroPick) w.__zeltroPick.cancel();
    w.__zeltroMarks = w.__zeltroMarks || {};
    const n = labels.n || 1;

    const CONTENT = new Set(['IMG', 'SVG', 'PICTURE', 'VIDEO', 'AUDIO', 'CANVAS', 'IFRAME', 'BUTTON', 'A', 'INPUT',
        'SELECT', 'TEXTAREA', 'LABEL', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'P', 'LI', 'DT', 'DD', 'TD', 'TH',
        'CAPTION', 'BLOCKQUOTE', 'PRE', 'FIGCAPTION', 'HR', 'SUMMARY', 'LEGEND']);
    const CONTENT_ROLES = new Set(['button', 'link', 'img', 'heading', 'checkbox', 'radio', 'switch', 'tab',
        'menuitem', 'textbox', 'combobox', 'slider']);
    // A bold word or a span inside a sentence: the sentence is what's meant.
    const INLINE = new Set(['B', 'STRONG', 'EM', 'I', 'SPAN', 'SMALL', 'MARK', 'CODE', 'ABBR', 'SUB', 'SUP', 'S',
        'U', 'TIME', 'KBD', 'Q', 'CITE', 'FONT']);
    const SECTIONS = new Set(['HEADER', 'NAV', 'MAIN', 'SECTION', 'ARTICLE', 'ASIDE', 'FOOTER', 'FORM', 'TABLE',
        'FIGURE', 'DIALOG', 'DETAILS', 'UL', 'OL']);
    const SECTION_ROLES = new Set(['banner', 'navigation', 'main', 'region', 'contentinfo', 'complementary',
        'form', 'dialog', 'list']);
    const top = (el: Element) => el === document.body || el === document.documentElement;
    const tagOf = (el: Element) => el.tagName.toUpperCase();

    const visible = (el: Element): boolean => {
        const r = el.getBoundingClientRect();
        if (r.width < 3 || r.height < 3) return false;
        const cs = getComputedStyle(el);
        return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05;
    };
    const ownText = (el: Element) =>
        Array.from(el.childNodes).some((n) => n.nodeType === 3 && /\S/.test(n.textContent || ''));
    const isContent = (el: Element) =>
        CONTENT.has(tagOf(el)) || CONTENT_ROLES.has(el.getAttribute('role') || '') || ownText(el);
    const isSection = (el: Element) =>
        !!el.id || SECTIONS.has(tagOf(el)) || el.hasAttribute('data-section')
        || SECTION_ROLES.has(el.getAttribute('role') || '');
    // A box that draws something of its own, unlike a wrapper that only lays
    // out its children.
    const isBox = (el: Element): boolean => {
        const cs = getComputedStyle(el);
        if (cs.backgroundImage !== 'none' || cs.boxShadow !== 'none') return true;
        const bg = cs.backgroundColor;
        const parentBg = el.parentElement ? getComputedStyle(el.parentElement).backgroundColor : '';
        if (bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent' && bg !== parentBg) return true;
        return (['Top', 'Right', 'Bottom', 'Left'] as const).some((side) =>
            parseFloat((cs as any)[`border${side}Width`]) > 0 && (cs as any)[`border${side}Style`] !== 'none');
    };

    const target = (start: Element | null): Element | null => {
        let el = start;
        // A path inside an icon: the icon.
        if (el && el instanceof SVGElement) {
            let svg: Element | null = el.closest('svg');
            while (svg && svg.parentElement && svg.parentElement.closest('svg')) svg = svg.parentElement.closest('svg');
            el = svg;
        }
        while (el && !top(el)) {
            if (isContent(el) && visible(el)) {
                while (INLINE.has(tagOf(el)) && el.parentElement && !top(el.parentElement)
                    && isContent(el.parentElement)) el = el.parentElement;
                return el;
            }
            // Empty space in a card or a named section: that card or section.
            if ((isBox(el) || isSection(el)) && visible(el)) return el;
            el = el.parentElement;
        }
        return null;
    };

    const part = (el: Element): string => {
        if (el.id && document.querySelectorAll(`#${CSS.escape(el.id)}`).length === 1) return `#${CSS.escape(el.id)}`;
        const tag = el.tagName.toLowerCase();
        const parent = el.parentElement;
        if (!parent) return tag;
        const same = Array.from(parent.children).filter((c) => c.tagName === el.tagName);
        return same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(el) + 1})` : tag;
    };
    const cssPath = (el: Element): string => {
        const parts: string[] = [];
        for (let e: Element | null = el; e && !top(e); e = e.parentElement) {
            const p = part(e);
            parts.unshift(p);
            if (p.startsWith('#')) break;
        }
        return parts.join(' > ');
    };
    const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
    const words = (el: Element): string => {
        const h = el as HTMLElement & { placeholder?: string; value?: string };
        const said = (h.innerText || el.textContent || '').replace(/\s+/g, ' ').trim()
            || el.getAttribute('aria-label') || el.getAttribute('alt') || el.getAttribute('title')
            || h.placeholder
            // A field's value; a button's is only what it submits ("on" for a switch).
            || (/^(INPUT|TEXTAREA|SELECT)$/.test(tagOf(el)) && typeof h.value === 'string' ? h.value : '') || '';
        return clip(said, 160);
    };

    // Drawn in a closed shadow root, so the page's CSS can't restyle it and its
    // own can't leak into the page.
    const overlay = () => {
        const host = document.createElement('div');
        host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
        const shadow = host.attachShadow({ mode: 'closed' });
        shadow.innerHTML = '<style>'
            + '.b{position:fixed;box-sizing:border-box;border:2px solid #22d3ee;border-radius:3px;'
            + 'box-shadow:0 0 0 1px rgba(11,18,32,.55),0 0 0 4px rgba(34,211,238,.25)}'
            + '.n{position:absolute;top:-11px;left:-11px;min-width:20px;height:20px;padding:0 5px;box-sizing:border-box;'
            + 'border-radius:999px;background:#22d3ee;color:#0b1220;font:700 12px/20px system-ui,sans-serif;text-align:center;'
            + 'box-shadow:0 1px 4px rgba(0,0,0,.4)}'
            + '.t{position:fixed;top:8px;left:50%;transform:translateX(-50%);padding:5px 12px;border-radius:999px;'
            + 'background:#0b1220;color:#e2f8fc;font:13px/1.4 system-ui,sans-serif;box-shadow:0 2px 10px rgba(0,0,0,.35)}'
            + '</style>';
        document.documentElement.appendChild(host);
        return { host, shadow };
    };

    const frozen = overlay();
    const tip = document.createElement('div');
    tip.className = 't';
    tip.textContent = labels.hint;
    frozen.shadow.appendChild(tip);

    // The numbered outline left on the pick, kept in place as the page
    // scrolls or reflows, until its note is sent or removed. The app asks
    // where each one is (marksScript) to keep the notes beside them.
    const mark = (el: Element) => {
        if (w.__zeltroMarks[n]) w.__zeltroMarks[n].remove();
        const { host, shadow } = overlay();
        const box = document.createElement('div');
        box.className = 'b';
        const badge = document.createElement('div');
        badge.className = 'n';
        badge.textContent = String(n);
        box.appendChild(badge);
        shadow.appendChild(box);
        const place = () => {
            const r = el.getBoundingClientRect();
            Object.assign(box.style, { left: `${r.left - 3}px`, top: `${r.top - 3}px`,
                width: `${r.width + 6}px`, height: `${r.height + 6}px` });
        };
        place();
        window.addEventListener('scroll', place, true);
        window.addEventListener('resize', place);
        w.__zeltroMarks[n] = {
            rect: () => {
                if (!el.isConnected) return null;
                const r = el.getBoundingClientRect();
                return { x: r.left, y: r.top, width: r.width, height: r.height, vw: innerWidth, vh: innerHeight };
            },
            remove: () => {
                window.removeEventListener('scroll', place, true);
                window.removeEventListener('resize', place);
                host.remove();
                delete w.__zeltroMarks[n];
            }
        };
    };

    const blockEvent = (e: Event) => { e.preventDefault(); e.stopImmediatePropagation(); };
    const onClick = (e: MouseEvent) => {
        blockEvent(e);
        if (e.button !== 0) return;
        const el = target(document.elementFromPoint(e.clientX, e.clientY));
        if (!el) return;
        let inside = '';
        for (let p = el.parentElement; p && !top(p); p = p.parentElement) {
            if (isSection(p)) { inside = part(p).startsWith('#') ? `${p.tagName.toLowerCase()}${part(p)}` : cssPath(p); break; }
        }
        const open = (el.cloneNode(false) as Element).outerHTML;
        const end = open.lastIndexOf('</');
        const r = el.getBoundingClientRect();
        mark(el);
        finish({
            page: `${location.pathname}${location.search}${location.hash}`,
            tag: clip(end > 0 ? open.slice(0, end) : open, 300),
            text: words(el),
            inside,
            path: cssPath(el),
            source: clip((el.closest('[data-zeltro-src]')?.getAttribute('data-zeltro-src') || '').trim(), 300),
            // The outline's box, so the screenshot shows it.
            rect: { x: r.left - 5, y: r.top - 5, width: r.width + 10, height: r.height + 10 },
            viewport: { width: innerWidth, height: innerHeight }
        });
    };
    const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') { blockEvent(e); finish(null); }
    };
    // Frozen: nothing the page would do with a press, a click or a submit.
    const swallowed = ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'auxclick', 'dblclick', 'contextmenu', 'submit'];
    const cursor = document.documentElement.style.cursor;
    document.documentElement.style.cursor = 'crosshair';
    window.addEventListener('click', onClick, true);
    window.addEventListener('keydown', onKey, true);
    swallowed.forEach((type) => window.addEventListener(type, blockEvent, true));

    let settle: (value: PickedElement | null) => void = () => undefined;
    const finish = (value: PickedElement | null) => {
        window.removeEventListener('click', onClick, true);
        window.removeEventListener('keydown', onKey, true);
        swallowed.forEach((type) => window.removeEventListener(type, blockEvent, true));
        document.documentElement.style.cursor = cursor;
        frozen.host.remove();
        delete w.__zeltroPick;
        settle(value);
    };
    w.__zeltroPick = { cancel: () => finish(null) };
    return new Promise((resolve) => { settle = resolve; });
}

export function pickerScript(labels: PickerLabels): string {
    return `(${runPicker.toString()})(${JSON.stringify(labels)})`;
}

export const cancelPickScript = 'window.__zeltroPick && window.__zeltroPick.cancel(); null';
/** Every outline taken off. */
export const clearMarkScript = 'Object.values(window.__zeltroMarks || {}).forEach((m) => m.remove()); null';
/** Where each outline's element is now (MarkRects). */
export const marksScript = '(() => { const m = window.__zeltroMarks || {}; const o = {}; for (const k of Object.keys(m)) o[k] = m[k].rect(); return o; })()';
/** One outline taken off. */
export function removeMarkScript(n: number): string {
    return `(() => { const m = (window.__zeltroMarks || {})[${Number(n) || 0}]; if (m) m.remove(); return null; })()`;
}

type Translate = (key: string, vars?: Record<string, string | number>) => string;

// The note the pick becomes in the message box: what the agent needs to find
// it in the code (the source file when the project marks it, otherwise its
// text above all, then the tag, the section and the path), and the screenshot
// when there is one. Plain text the person can read and edit.
export function describePick(pick: PickedElement, tr: Translate, screenshot = ''): string {
    const line = (key: string, value: string) => (value ? `\n- ${tr(key)}: ${value}` : '');
    return tr('flow.pick.lead', { page: pick.page || '/' })
        + line('flow.pick.source', pick.source || '')
        + line('flow.pick.element', pick.tag)
        + line('flow.pick.text', pick.text ? `“${pick.text}”` : '')
        + line('flow.pick.inside', pick.inside)
        + line('flow.pick.path', pick.path)
        + line('flow.pick.screenshot', screenshot);
}
