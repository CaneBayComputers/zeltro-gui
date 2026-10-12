// An in-app folder picker, used instead of the system dialog.
//
// The system dialog is a separate window, and on Linux it can open BEHIND
// Zeltro (Cinnamon's focus-stealing prevention stacks it under the main window
// and only flags it in the taskbar). Drawn inside the page, the picker can't
// end up anywhere but in front. The folder listing comes from the main
// process ('list-folders').
//
// Required, not imported, by renderer.ts and installer.ts (both classic
// scripts), so each passes in its own tr().

const { ipcRenderer } = require('electron');

type Translate = (key: string, vars?: Record<string, string | number>) => string;

interface Listing {
    path: string;
    parent: string | null;
    home: string;
    sep: string;
    folders: string[];
    error?: string;
}

export interface PickFolderOptions {
    title: string;
    /** Where to open. Blank, or a path that can't be read, opens the home folder. */
    start?: string;
    tr: Translate;
}

/** Resolves to the chosen folder's full path, or null when cancelled. */
export function pickFolder(opts: PickFolderOptions): Promise<string | null> {
    const { tr } = opts;
    return new Promise((resolve) => {
        const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => {
            const node = document.createElement(tag);
            if (cls) node.className = cls;
            if (text) node.textContent = text;
            return node;
        };

        const modal = el('div', 'modal show folder-picker');
        modal.dataset.testid = 'folder-picker';
        // Above whatever modal opened it.
        const zs = [...document.querySelectorAll<HTMLElement>('.modal.show')].map((m) => Number(m.style.zIndex) || 1000);
        modal.style.zIndex = String(Math.max(1000, ...zs) + 1);

        const content = el('div', 'modal-content');
        const header = el('div', 'modal-header');
        header.append(el('h3', '', opts.title));
        const close = el('button', 'modal-close', '×');
        close.type = 'button';
        close.setAttribute('aria-label', tr('common.cancel'));
        header.append(close);

        const body = el('div', 'modal-body');
        const bar = el('div', 'folder-picker-bar');
        const homeBtn = el('button', 'btn btn-secondary btn-small', '⌂');
        homeBtn.type = 'button';
        homeBtn.title = tr('picker.home');
        homeBtn.setAttribute('aria-label', tr('picker.home'));
        homeBtn.dataset.testid = 'folder-picker-home';
        const upBtn = el('button', 'btn btn-secondary btn-small', '↑');
        upBtn.type = 'button';
        upBtn.title = tr('picker.up');
        upBtn.setAttribute('aria-label', tr('picker.up'));
        upBtn.dataset.testid = 'folder-picker-up';
        const pathInput = el('input', 'folder-picker-path');
        pathInput.type = 'text';
        pathInput.spellcheck = false;
        pathInput.setAttribute('aria-label', tr('picker.path'));
        pathInput.dataset.testid = 'folder-picker-path';
        bar.append(homeBtn, upBtn, pathInput);

        const list = el('div', 'folder-picker-list');
        list.tabIndex = 0;
        list.setAttribute('role', 'listbox');
        list.dataset.testid = 'folder-picker-list';

        const hiddenRow = el('label', 'checkbox-row folder-picker-hidden');
        const hiddenBox = el('input');
        hiddenBox.type = 'checkbox';
        hiddenBox.dataset.testid = 'folder-picker-hidden';
        hiddenRow.append(hiddenBox, el('span', '', tr('picker.showHidden')));

        const chosen = el('div', 'folder-picker-chosen');
        chosen.dataset.testid = 'folder-picker-chosen';
        body.append(bar, list, hiddenRow, chosen);

        const actions = el('div', 'form-actions');
        const cancelBtn = el('button', 'btn btn-secondary', tr('common.cancel'));
        cancelBtn.type = 'button';
        cancelBtn.dataset.testid = 'folder-picker-cancel';
        const useBtn = el('button', 'btn btn-primary', tr('picker.use'));
        useBtn.type = 'button';
        useBtn.dataset.testid = 'folder-picker-use';
        actions.append(cancelBtn, useBtn);

        content.append(header, body, actions);
        modal.append(content);
        document.body.append(modal);

        let current: Listing | null = null;
        let selected = -1;
        let done = false;

        const join = (dir: string, name: string, sep: string) => (dir.endsWith(sep) ? dir + name : dir + sep + name);
        // The highlighted subfolder if there is one, otherwise the folder being shown.
        const target = () => (current && selected >= 0 ? join(current.path, current.folders[selected]!, current.sep) : current?.path || '');

        const finish = (value: string | null) => {
            if (done) return;
            done = true;
            observer.disconnect();
            modal.remove();
            resolve(value);
        };
        // Removed or hidden some other way (closeAllModals, say) is a cancel.
        const observer = new MutationObserver(() => { if (!modal.classList.contains('show')) finish(null); });
        observer.observe(modal, { attributes: true, attributeFilter: ['class'] });

        const paintSelection = () => {
            [...list.children].forEach((row, i) => row.classList.toggle('selected', i === selected));
            (list.children[selected] as HTMLElement | undefined)?.scrollIntoView({ block: 'nearest' });
            chosen.textContent = current ? tr('picker.chosen', { path: target() }) : '';
            useBtn.disabled = !current || !!current.error;
        };

        const go = async (dir: string) => {
            const listing: Listing = await ipcRenderer.invoke('list-folders', dir, hiddenBox.checked);
            if (done) return;
            current = listing;
            selected = -1;
            pathInput.value = listing.path;
            upBtn.disabled = !listing.parent;
            list.replaceChildren();
            if (listing.error) {
                list.append(el('p', 'folder-picker-note', tr('picker.cantOpen', { path: listing.path, error: listing.error })));
            } else if (!listing.folders.length) {
                list.append(el('p', 'folder-picker-note', tr('picker.empty')));
            }
            listing.folders.forEach((name, i) => {
                const row = el('div', 'folder-picker-row');
                row.setAttribute('role', 'option');
                row.dataset.testid = `folder-picker-row-${name}`;
                row.append(el('span', 'folder-picker-icon', '📁'), el('span', '', name));
                row.onclick = () => { selected = selected === i ? -1 : i; paintSelection(); };
                row.ondblclick = () => { void go(join(listing.path, name, listing.sep)); };
                list.append(row);
            });
            paintSelection();
        };

        homeBtn.onclick = () => { if (current) void go(current.home); };
        upBtn.onclick = () => { if (current?.parent) void go(current.parent); };
        hiddenBox.onchange = () => { if (current) void go(current.path); };
        cancelBtn.onclick = () => finish(null);
        close.onclick = () => finish(null);
        useBtn.onclick = () => { if (current && !current.error) finish(target()); };
        pathInput.onkeydown = (e) => {
            if (e.key === 'Enter') { e.preventDefault(); void go(pathInput.value); }
            if (e.key === 'Escape') { e.preventDefault(); finish(null); }
        };
        list.onkeydown = (e) => {
            if (!current) return;
            const n = current.folders.length;
            if (e.key === 'ArrowDown' && n) { e.preventDefault(); selected = Math.min(n - 1, selected + 1); paintSelection(); }
            else if (e.key === 'ArrowUp' && n) { e.preventDefault(); selected = Math.max(0, selected - 1); paintSelection(); }
            else if (e.key === 'Enter') {
                e.preventDefault();
                if (selected >= 0) void go(target());
                else finish(current.error ? null : current.path);
            }
            else if (e.key === 'Backspace' && current.parent) { e.preventDefault(); void go(current.parent); }
            else if (e.key === 'Escape') { e.preventDefault(); finish(null); }
        };
        modal.onkeydown = (e) => {
            if (e.key === 'Escape' && e.target !== pathInput && e.target !== list) { e.preventDefault(); finish(null); }
        };

        void go(opts.start || '').then(async () => {
            if (current?.error && opts.start) await go('');
            list.focus();
        });
    });
}
