/**
 * End-to-end mode (`NULLCODE_E2E=<scenario>`, run by scripts/e2e.ts): drives the real window the
 * way a user does, with the real backend and real pi processes. Prints one `e2e: ok` or
 * `e2e: FAIL` line; src/main/app.ts exits 0 or 1.
 *
 * - `keyless`: no key.
 * - `turn`: a key and a model pointing at a local fake OpenAI server (scripts/e2e.ts seeds the
 *   catalog cache).
 * - `sandbox`: `turn`'s server with a script of its own (scripts/e2e.ts). It needs Docker, so it runs
 *   only when named; the first run builds the image.
 * - `real`: the user's `OPENCODE_API_KEY` and the default model; one short real turn.
 *
 * Environment: `NULLCODE_E2E_PROJECT` (the project folder the scenario works in; the folder dialog
 * answers with it) and `NULLCODE_USER_DATA` (a temporary profile).
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { webContents as allContents, type WebContents } from 'electron';
import { PAGE_BG } from '../../src/shared/api.ts';

/** `#rrggbb` as getComputedStyle reports it. */
const rgb = (hex: string) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;

export type E2eScenario = 'keyless' | 'turn' | 'sandbox' | 'real';

/** Whole-run limit of the e2e mode. */
export const e2eTimeoutMs = (scenario: E2eScenario): number => (scenario === 'sandbox' ? 20 * 60_000 : 180_000);

export interface E2eOptions {
  scenario: E2eScenario;
  project: string;
  clipboard: { read(): Promise<string>; write(text: string): Promise<void> };
  log(line: string): void;
}

/** Page-side helpers, prepended to every step (runs in the page's main world, like smoke mode). */
const PRELUDE = `
const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (el) => (el ? el.textContent || '' : '');
/** \`what\` names the awaited state; a function is called on timeout, to describe the page then. */
async function until(fn, what, ms = 20000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + (typeof what === 'function' ? what() : what));
    await sleep(50);
  }
}
const byText = (sel, re, root) => $$(sel, root).find((e) => re.test(text(e)));
function click(el, what) {
  if (!el) throw new Error('missing ' + what);
  el.click();
}
function typeInto(el, value) {
  el.focus();
  el.value = value;
  el.selectionStart = el.selectionEnd = value.length;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new KeyboardEvent('keyup', { key: 'End', bubbles: true }));
}
function press(el, key, extra = {}) {
  el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra }));
}
const prompt = () => $('.composer textarea#prompt');
const idle = () => !$('.send.stop') && !$$('.col > .working').length;
async function send(value) {
  typeInto(prompt(), value);
  await sleep(30);
  press(prompt(), 'Enter');
}
`;

class StepError extends Error {}

export async function runE2e(contents: WebContents, options: E2eOptions): Promise<string> {
  const done: string[] = [];
  const page = async <T>(name: string, body: string): Promise<T> => {
    try {
      // One async function per step: the helpers are redeclared in its scope, not in the page's global one.
      const value = (await contents.executeJavaScript(`(async () => {\n${PRELUDE}\n${body}\n})()`)) as T;
      done.push(name);
      options.log(`e2e: ✓ ${name}`);
      return value;
    } catch (error) {
      throw new StepError(`${name}: ${error instanceof Error ? error.message.replace(/^Error: /, '') : String(error)}`);
    }
  };
  const check = (name: string, ok: boolean, detail: string) => {
    if (!ok) throw new StepError(`${name}: ${detail}`);
    done.push(name);
    options.log(`e2e: ✓ ${name}`);
  };
  /** The centre of the element a page expression returns, after checking nothing covers it. */
  const LOCATE = (element: string) => `
      const el = ${element};
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      await new Promise((r) => setTimeout(r, 50));
      const r = el.getBoundingClientRect();
      const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
      const hit = document.elementFromPoint(x, y);
      if (hit !== el && !el.contains(hit)) throw new Error('the point ' + x + ',' + y + ' hits ' + (hit ? hit.tagName + '.' + hit.getAttribute('class') : 'nothing') + ', not the element');
      return { x, y };`;
  /** A trusted mouse click (Electron input, as the user's mouse) at a point of some web contents. */
  const clickAt = (wc: WebContents, at: { x: number; y: number }) => {
    wc.sendInputEvent({ type: 'mouseMove', ...at });
    wc.sendInputEvent({ type: 'mouseDown', ...at, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', ...at, button: 'left', clickCount: 1 });
  };
  const realClick = async (name: string, element: string) => {
    const rect = await page<{ x: number; y: number } | null>(`${name} (locate)`, LOCATE(element));
    if (!rect) throw new StepError(`${name}: element not found`);
    clickAt(contents, rect);
  };
  /** Page code that finds the browser scenario's session as `own`. */
  const OWN = `const own = (await window.nullcode.call('sessions.list')).value.sessions.find((x) => /SCENARIO_BROWSER/.test(x.title));`;
  const projectName = path.basename(options.project);

  await page('the window starts with an empty session without a folder; the picker lists no folder without sessions', `
    await until(() => $('aside.side .sess-list') && prompt(), 'the shell');
    await until(() => text($('.c-below')).includes('Без папки'), 'the picker showing Без папки');
    click($('#project'), 'the project picker');
    const items = (await until(() => $('.menu') && $$('.menu button'), 'the menu')).map(text);
    if (items.join(',') !== 'Без папки,Другая папка…') throw new Error('picker items ' + items);
    click($('#project'), 'the project picker again');
    await until(() => !$('.menu'), 'a second click to close the menu');
    return true;`);
  // "Another folder…" answers with the e2e project (the run replaces the system dialog).
  await page('Another folder… puts the draft in the project', `
    click($('#project'), 'the project picker');
    click(await until(() => byText('.menu button', /Другая папка/), 'the menu'), 'Another folder…');
    await until(() => text($('.c-below')).includes(${JSON.stringify(projectName)}), 'the project picker showing ${projectName}');
    return true;`);

  if (options.scenario === 'sandbox') {
    await page('the Sandbox toggle turns Worktree on with it', `
      const boxes = await until(() => { const b = $$('.c-below .wt'); return b.length === 2 && b; }, 'both toggles');
      if (boxes.map((b) => b.textContent.trim()).join() !== 'Worktree,Sandbox') throw new Error('toggles ' + boxes.map((b) => b.textContent));
      const on = (b) => b.getAttribute('aria-pressed') === 'true';
      click(boxes[1], 'the Sandbox toggle');
      await until(() => on(boxes[0]) && on(boxes[1]), 'both on');
      await sleep(1500);
      if (!on(boxes[1])) throw new Error('the toggle is off: ' + boxes[1].dataset.tip);
      return true;`);
    await page('the agent runs in the container, and the built-in browser shows its server', `
      await send('SANDBOX');
      await until(() => {
        if ($('.col .err-card')) throw new Error('an error card: ' + text($('.col .err-card')));
        const t = text($('.col'));
        if (/SANDBOX_FAIL/.test(t)) throw new Error(t.slice(t.indexOf('SANDBOX_FAIL'), t.indexOf('SANDBOX_FAIL') + 1500));
        return /SANDBOX_OK/.test(t) && idle();
      }, () => 'SANDBOX_OK; transcript: ' + text($('.col')).slice(-600), 15 * 60000);
      return true;`);
    await page('the session is marked, its worktree is in the sandbox', `
      const s = await until(async () => (await window.nullcode.call('sessions.list')).value.sessions.find((x) => x.persisted), 'the saved session');
      if (!s.sandbox || !s.worktree || !s.worktree.root.includes('sandboxes')) throw new Error(JSON.stringify(s));
      if ($('.c-below .wt[aria-pressed]') || !byText('.c-below button.wt', /Sandbox/)) throw new Error('the mark: ' + $('.c-below').innerHTML);
      return true;`);
    await page('git in the container lists the changes, branches and commits', `
      const s = (await window.nullcode.call('sessions.list')).value.sessions.find((x) => x.persisted);
      const list = async (scope, expected) => {
        const r = await window.nullcode.call('changes.list', { sessionId: s.id, scope });
        const files = r.ok ? r.value.files.map((f) => f.path + ':' + f.status + ':' + f.add) : r;
        if (JSON.stringify(files) !== JSON.stringify(expected)) throw new Error(scope + ' ' + JSON.stringify(r));
      };
      for (const scope of ['session', 'uncommitted', 'branch']) await list(scope, ['made.txt:added:1']);
      const refs = await window.nullcode.call('changes.refs', { sessionId: s.id });
      if (!refs.ok || refs.value.base?.name !== 'main' || refs.value.commits[0]?.subject !== 'init') throw new Error(JSON.stringify(refs));
      await list('commit', ['AGENTS.md:added:1', 'README.md:added:1', 'sub/a.txt:added:1']);
      return true;`);
    await page('a reset makes a new container and the chat goes on', `
      click(byText('.c-below button.wt', /Sandbox/), 'the mark');
      click(await until(() => byText('[role="menu"] button', /Сбросить/), 'the menu'), 'the menu item');
      click(await until(() => byText('.modal.confirm button', /^Сбросить$/), 'the confirmation'), 'the confirm button');
      await until(() => !$('.modal.confirm'), 'the end of the reset', 60000);
      await send('AGAIN');
      await until(() => /AGAIN_OK/.test(text($('.col'))) && idle(), () => 'AGAIN_OK; transcript: ' + text($('.col')).slice(-600), 90000);
      return true;`);
    return `${done.length} steps`;
  }

  if (options.scenario === 'keyless') {
    await page('the pickers stay on one line in a narrow chat, and take their labels back in a wide one', `
      const row = $('.c-below');
      const over = () => row.lastElementChild.getBoundingClientRect().right - row.getBoundingClientRect().right;
      const state = () => 'width ' + row.offsetWidth + ', step ' + row.dataset.fit + ', ' + over() + ' px over';
      await until(() => $('.wt', row), 'a toggle');
      row.style.width = '360px';
      await until(() => row.dataset.fit !== '0' && over() <= 0.5, () => 'the narrow row: ' + state());
      row.style.width = '700px';
      await until(() => row.dataset.fit === '0' && over() <= 0.5, () => 'the wide row: ' + state());
      row.style.width = '';
      return true;`);
    await page('the model menu sets the effort level and gives the focus back', `
      const button = $('.mp > button');
      click(button, 'the model button');
      const other = await until(() => $('.mp-lvs button[aria-pressed="false"]'), 'another level');
      const label = text(other);
      click(other, 'the level');
      await until(() => !$('.mp-pop') && text($('.mp-lv')) === label, () => 'the level ' + label + ' on the button: ' + text(button));
      if (document.activeElement !== button) throw new Error('the focus is on ' + document.activeElement.tagName);
      return true;`);
    await page('a menu under the composer opens beside its button, not over it', `
      const button = $('#project');
      click(button, 'the project picker');
      const menu = await until(() => $('.menu'), 'the menu');
      const b = button.getBoundingClientRect(), m = menu.getBoundingClientRect();
      if (m.bottom > b.top && m.top < b.bottom) throw new Error('the menu ' + m.top + '–' + m.bottom + ' covers its button ' + b.top + '–' + b.bottom);
      press(document.activeElement, 'Escape');
      await until(() => !$('.menu') && document.activeElement === button, 'Esc to close the menu and give the focus back');
      return true;`);
    await page('hiding and showing the sidebar moves the focus to the button that undoes it', `
      if (innerWidth <= 760) throw new Error('the window is too narrow for this: ' + innerWidth);
      const go = async (from, to) => {
        $(from).focus();
        $(from).click();
        await until(() => document.activeElement === $(to), () => 'the focus on ' + to + '; it is on ' + document.activeElement.className);
      };
      await go('.side-hide', '.side-show');
      if ($('.side').checkVisibility({ visibilityProperty: true })) throw new Error('the sidebar is still shown');
      await go('.side-show', '.side-hide');
      return true;`);
    await page('a dialog closes the popover under it, and Esc closes only the top dialog', `
      click($('.mp > button'), 'the model button');
      await until(() => $('.mp-pop'), 'the model popover');
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, ctrlKey: true, bubbles: true, cancelable: true }));
      await until(() => $('.modal input') && !$('.mp-pop'), 'the search dialog without the popover');
      press(document.activeElement, 'Escape');
      await until(() => !$('.modal'), 'the search dialog to close');
      click($('.side-settings'), 'Settings');
      click(await until(() => byText('.set-nav button', /Агент/), 'the Agent section'), 'the Agent section');
      click(await until(() => $('button#browser-clear'), 'the Clear button'), 'the Clear button');
      await until(() => $('.modal.confirm'), 'the confirmation');
      press(document.activeElement, 'Escape');
      await until(() => !$('.modal.confirm'), 'the confirmation to close');
      if (!$('.modal.settings')) throw new Error('Esc closed Settings too');
      press(document.activeElement, 'Escape');
      await until(() => !$('.modal'), 'Settings to close');
      return true;`);
    await page('the title shows only the breadcrumb, the project path is a tooltip of the picker', `
      const top = $('.top-title');
      if ($$('.top-title > *').length !== 1 || !$('.tt', top)) throw new Error('the title area has ' + top.innerHTML);
      if (top.textContent.includes('/')) throw new Error('a path in the title: ' + top.textContent);
      const pick = $('.c-below .pick[data-tip]');
      if (!pick || pick.dataset.tip !== ${JSON.stringify(options.project)}) throw new Error('picker tooltip is ' + (pick && pick.dataset.tip));
      return true;`);
    await page('New session opens an empty session without a folder, without creating it', `
      click(byText('.side-acts .side-act', /Новая сессия|New session/), 'the new-session button');
      await until(() => text($('.c-below')).includes('Без папки') && $('.col .empty'), 'the empty session without a folder');
      if ($$('.sess-list .sess').length !== 0) throw new Error('a session was created before the first message');
      return true;`);
    await page('a prompt without a key shows the first-run key card and keeps the text', `
      await send('hello without a key');
      await until(() => $('.col .err-card.first-run'), 'the key card');
      if (prompt().value !== 'hello without a key') throw new Error('the composer lost the text: ' + prompt().value);
      return true;`);
    await page('the card opens Settings → Providers', `
      click(byText('.err-card.first-run button', /Подключить|Connect/), 'the open-keys button');
      const modal = await until(() => $('.modal.settings'), 'the settings dialog');
      await until(() => $('#key-opencode-go', modal), 'the OpenCode Go key field');
      return true;`);
    await page('Settings has a General section', `
      click(byText('.set-nav button', /Общие|General/), 'the General section');
      await until(() => byText('.seg button', /Тёмная|Dark/), 'the theme buttons');
      return true;`);
    await page('switching the theme recolors the UI at once and is saved', `
      const bg = () => getComputedStyle(document.body).backgroundColor;
      click(byText('.seg button', /Тёмная|Dark/), 'Dark');
      await until(() => bg() === '${rgb(PAGE_BG.dark)}', 'the dark colors');
      click(byText('.seg button', /Светлая|Light/), 'Light');
      await until(() => bg() === '${rgb(PAGE_BG.light)}', 'the light colors');
      await until(async () => { const r = await window.nullcode.call('settings.get'); return r.ok && r.value.theme === 'light'; }, 'the saved theme');
      click(byText('.seg button', /Системная|System/), 'System');
      await until(() => bg() === (matchMedia('(prefers-color-scheme: dark)').matches ? '${rgb(PAGE_BG.dark)}' : '${rgb(PAGE_BG.light)}'), 'the system colors');
      return true;`);
    await page('switching the language changes the UI at once', `
      const pick = (value) => { const el = $('#ui-language'); el.value = value; el.dispatchEvent(new Event('change', { bubbles: true })); };
      pick('en');
      await until(() => text($('.side-acts')).includes('New session'), 'English UI');
      pick('ru');
      await until(() => text($('.side-acts')).includes('Новая сессия'), 'Russian UI');
      press(window, 'Escape');
      await until(() => !$('.modal.settings'), 'the dialog to close');
      return true;`);
    await page('the changes panel opens and is empty', `
      click($('.top button[aria-label="Открыть панель"]'), 'the panel button');
      const list = await until(() => $('aside.panel .p-list'), 'the list of tools');
      const tools = $$('button', list);
      if (tools.map((b) => text($('span', b))).join(',') !== 'Изменения,Фоновые задачи,Браузер') throw new Error('tools ' + tools.map(text));
      if (!tools[2].disabled) throw new Error('the browser is offered before the session starts');
      click($('aside.panel .ptab-add'), 'the + button');
      click(await until(() => byText('.menu button', /Изменения/), 'Changes in the + menu'), 'Changes');
      await until(() => $('aside.panel') && /Здесь будут изменения/.test(text($('aside.panel'))), 'the empty changes panel');
      click($('aside.panel .ptab.on .ptab-x'), 'the close button of the Changes tab');
      await until(() => $('aside.panel .p-list') && !$('aside.panel .ptab'), 'the list of tools again');
      click($('aside.panel .p-head button[aria-label="Закрыть панель"]'), 'close panel');
      await until(() => !$('aside.panel'), 'the panel to close');
      return true;`);
    await page('search opens with ⌘K and answers a query', `
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, ctrlKey: true, bubbles: true, cancelable: true }));
      const input = await until(() => $('.modal input'), 'the search dialog');
      typeInto(input, 'nothing-matches-this');
      await sleep(400);
      press(window, 'Escape');
      await until(() => !$('.modal input'), 'the dialog to close');
      return true;`);
  }

  if (options.scenario === 'turn') {
    const file = path.join(options.project, 'hello.txt');
    await page('a prompt in the draft starts a session and runs a pi turn with tools', `
      // The reply must end while the window has no focus; on Linux CI the window has it.
      document.hasFocus = () => false;
      await send('SCENARIO_EDIT create and edit hello.txt');
      await until(() => {
        if ($('.col .err-card')) throw new Error('an error card: ' + text($('.col .err-card')));
        return /Edited\\./.test(text($('.col'))) && idle();
      }, 'the finished turn', 60000);
      const line = $('.col > .steps');
      if (!/^Изменил hello\\.txt/.test(text(line))) throw new Error('the line of the steps: ' + text(line));
      click($('.steps-h', line), 'the line of the steps');
      const names = (await until(() => $$('.col .step.done .step-n').length >= 2 && $$('.col .step.done .step-n'), 'the steps')).map(text);
      if (names.join(',') !== 'Запись,Правка') throw new Error('steps ' + names);
      if ($('.col .err-card')) throw new Error('an error card: ' + text($('.col .err-card')));
      return true;`);
    check('the edit is on disk', (await readFile(file, 'utf8')) === 'hello pi\n', 'hello.txt is not "hello pi"');
    await page('a reply that ends while the window has no focus marks the session; focusing the window clears it, and New stays above the reply until the session is opened again', `
      await until(() => $('.sess.on .dot.unread'), 'the unread dot');
      delete document.hasFocus;
      window.dispatchEvent(new Event('focus'));
      await until(() => !$('.sess-list .dot.unread'), 'the dot to go');
      const next = $('.col > .new-line')?.nextElementSibling;
      if (!next?.matches('.steps')) throw new Error('New is above ' + (next ? next.className : 'nothing'));
      const own = $('.sess.on');
      click(byText('.side-acts .side-act', /Новая сессия/), 'the new-session button');
      await until(() => $('.col .empty'), 'the empty session');
      click(own, 'the session');
      await until(() => /Edited\\./.test(text($('.col'))), 'the session again');
      if ($('.new-line')) throw new Error('New is still there');
      return true;`);
    await page('history items are rebuilt with entry ids (branch actions) and known durations', `
      await until(() => byText('.col .msg-acts button', /Ветка отсюда/), 'branch actions');
      click($('.col > .steps > .steps-h[aria-expanded="false"]'), 'the line of the steps');
      const durations = (await until(() => $$('.col .step .step-d').length && $$('.col .step .step-d'), 'the steps')).map(text);
      if (durations.some((d) => /^0,0/.test(d))) throw new Error('durations ' + durations);
      return true;`);
    await page('the context meter shows the size of the last request', `
      const v = $('.c-below .ctx').dataset.tip;
      const n = Number((v.split(' / ')[0] || '').replace('k', 'e3'));
      if (!(n > 100)) throw new Error('meter shows ' + v);
      return true;`);
    const saved = await options.clipboard.read();
    let copied = '';
    try {
      await options.clipboard.write('before copy');
      await realClick('a real click on Копировать under the reply', `byText('.msg-wrap.text .msg-acts button', /Копировать/)`);
      await page('the copy button confirms', `
        await until(() => byText('.msg-wrap.text .msg-acts button', /Скопировано/), () => 'Скопировано; buttons: ' + $$('.msg-wrap.text .msg-acts button').map(text).join(' | ') + '; focus: ' + document.hasFocus());
        return true;`);
      copied = await options.clipboard.read();
    } finally {
      await options.clipboard.write(saved);
    }
    check('the clipboard holds the reply', copied === 'Edited.', `clipboard is "${copied.slice(0, 60)}"`);
    await page('the changes panel shows the edit', `
      click($('.top button[aria-label="Открыть панель"]'), 'the panel button');
      click(await until(() => byText('aside.panel .p-list button', /Изменения/), 'the list of tools'), 'Changes');
      const panel = await until(() => $('aside.panel'), 'the panel');
      await until(() => /hello\\.txt/.test(text(panel)) && $('.df-l.add', panel), 'the diff of hello.txt');
      return true;`);
    const git = (...args: string[]) => promisify(execFile)('git', args, { cwd: options.project }).then((r) => r.stdout.trim());
    await git('init', '-q');
    await git('add', 'README.md');
    await git('-c', 'user.name=e2e', '-c', 'user.email=e2e@localhost', 'commit', '-q', '-m', 'first');
    await page('the panel goes between uncommitted changes, a commit and the edits of the agent', `
      const menu = async (re) => {
        click($('.chg-bar .pick'), 'what is shown');
        click(await until(() => byText('.menu button', re), 'the menu'), String(re));
      };
      click($('.chg-bar button[aria-label="Действия"]'), 'the actions');
      click(await until(() => byText('.menu button', /^Обновить/), 'the menu'), 'refresh');
      await until(() => $('.chg-bar .pick'), 'the repository to be found');
      await menu(/^Незафиксированные/);
      await until(() => $('.chg-f[aria-label="hello.txt"]'), 'hello.txt');
      await menu(/^Коммиты/);
      click(await until(() => byText('.sl button', /first/), 'the commit'), 'the commit');
      await until(() => $('.chg-f[aria-label="README.md"]') && !$('.chg-f[aria-label="hello.txt"]'), 'the files of the commit');
      await menu(/^Правки агента/);
      await until(() => $('.chg-f button[aria-label="Откатить файл"]'), 'the revert button');
      return true;`);
    // pi may still report the turn as running for a moment after the reply ends (a "busy" toast): click again.
    let lastToast = '';
    for (let attempt = 1; attempt <= 10 && existsSync(file); attempt++) {
      lastToast = await page<string>(`revert (attempt ${attempt})`, `
        click($('.chg-f button[aria-label="Откатить файл"]'), 'revert');
        click(await until(() => byText('.modal.confirm button', /^Откатить$/), 'the confirmation'), 'the confirm button');
        await until(() => !$('.modal.confirm'), 'the end of the revert');
        const toasts = $$('.toast');
        return toasts.length ? text(toasts[toasts.length - 1]) : '';`);
    }
    check('revert undid the file the agent made', !existsSync(file), `hello.txt is still there; last toast: ${lastToast}`);
    await page('branch from the last reply clones the session; the title shows the branch path', `
      click($('aside.panel .p-head button[aria-label="Закрыть панель"]'), 'close panel');
      const acts = $$('.msg-wrap.text .msg-acts button').filter((b) => /Ветка отсюда/.test(text(b)));
      click(acts[acts.length - 1], 'branch from the last reply');
      await until(() => $('.crumbs') && $$('.sess-list .sess').length === 2, 'the branch in the sidebar and the breadcrumb');
      await until(() => /Edited\\./.test(text($('.col'))), 'the cloned history');
      return true;`);
    await page('branch from the user message forks before it and prefills the composer', `
      click(byText('.msg-wrap.user .msg-acts button', /Ветка отсюда/), 'branch from the user message');
      await until(() => prompt().value === 'SCENARIO_EDIT create and edit hello.txt', 'the prefilled composer');
      await until(() => $$('.sess-list .sess').length === 3 && $$('.crumbs .crumb, .crumbs .crumb-cur').length >= 3, 'the second branch');
      return true;`);
    await page('search finds the session by its text and opens it', `
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, ctrlKey: true, bubbles: true, cancelable: true }));
      const input = await until(() => $('.modal input'), 'the search dialog');
      typeInto(input, 'Edited');
      const hit = await until(() => $('.modal .m-item'), 'a search hit');
      click(hit, 'the hit');
      await until(() => !$('.modal input') && /Edited\\./.test(text($('.col'))), 'the opened session');
      return true;`);
    await page('the + of the project group opens an empty chat in that folder', `
      click(await until(() => $('.grp-h .grp-b[aria-label^="Новая сессия в"]'), 'the group + button'), 'the group + button');
      await until(() => !$('.sess.on') && $('.col .empty') && text($('.c-below')).includes(${JSON.stringify(projectName)}), 'the draft in the project');
      return true;`);
    await page('the agent drives the built-in browser; the Browser panel opens on its tab', `
      await send('SCENARIO_BROWSER check the test page');
      await until(() => {
        if ($('.col .err-card')) throw new Error('an error card: ' + text($('.col .err-card')));
        const t = text($('.col'));
        if (/BROWSER_FAIL/.test(t)) throw new Error(t.slice(t.indexOf('BROWSER_FAIL'), t.indexOf('BROWSER_FAIL') + 1500));
        return /BROWSER_OK/.test(t) && idle();
      }, () => 'BROWSER_OK; transcript: ' + text($('.col')).slice(-600), 90000);
      const panel = await until(() => $('aside.panel .br'), 'the Browser panel');
      await until(() => $('aside.panel .ptab.on .dot.agent'), "the agent tab, shown");
      await until(() => /iPhone 15/.test(text($('.br-device', panel))), 'the device button showing iPhone 15');
      await until(() => /393 × 852/.test(text($('.br-size', panel))), 'the device size under the page');
      ${OWN}
      const state = (await window.nullcode.call('browser.state', { sessionId: own.id })).value;
      if (state.mocks.length !== 1 || state.tabs[0].title !== 'strict page' || state.dialog) throw new Error('browser state ' + JSON.stringify(state).slice(0, 400));
      return true;`);
    await page('picking turns on for the shown tab; nothing above the page changes its height', `
      ${OWN}
      const pageBox = $('aside.panel .br-page').getBoundingClientRect();
      const st = (await window.nullcode.call('browser.state', { sessionId: own.id })).value;
      await window.nullcode.call('browser.emulate', { sessionId: own.id, tabId: st.activeTabId, emulation: { ...st.emulation, device: 'responsive', landscape: false } });
      const r = await window.nullcode.call('browser.pick', { sessionId: own.id, on: true });
      if (!r.ok || !r.value.picking) throw new Error('pick ' + JSON.stringify(r));
      await until(() => $('aside.panel .br-bar .icon-btn[aria-pressed="true"]'), 'the picker button on');
      if (!$('aside.panel .br-bar .br-mocks')) throw new Error('no mocks button in the bar');
      const after = $('aside.panel .br-page').getBoundingClientRect();
      if (after.top !== pageBox.top || after.height !== pageBox.height) throw new Error('the page area moved: ' + JSON.stringify([pageBox, after]));
      return true;`);
    // A real click inside the page (Electron input, as the user's mouse), in the agent's tab.
    const guest = allContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().endsWith('/strict'));
    if (!guest) throw new StepError('the browser tab with the strict page is not found');
    const at = (await guest.executeJavaScript(`(async () => {${LOCATE(`document.querySelector('p')`)}})()`)) as { x: number; y: number } | null;
    if (!at) throw new StepError('the paragraph of the strict page is not found');
    // Picking must not lay the page out again (it flickered: the element's picture used to resize the page).
    await guest.executeJavaScript(`window.__resizes = 0; addEventListener('resize', () => { window.__resizes++; }); true`);
    guest.focus();
    clickAt(guest, at);
    const CHIP = `$$('.composer .att').find((a) => text(a).trim() === 'p')`;
    if (!(await page<boolean>('the picked element chip (Electron input)', `try { return !!(await until(() => ${CHIP}, 'the chip', 5000)); } catch { return false; }`))) {
      // Seen in CI on Windows and macOS (minimized window): Electron input to the guest view
      // sometimes picks nothing. The click then goes in as CDP input, as the agent's clicks do.
      options.log('e2e: Electron input to the browser tab picked nothing; clicking with CDP input');
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased'] as const) {
        await guest.debugger.sendCommand('Input.dispatchMouseEvent', { type, ...at, ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 }) });
      }
    }
    await page('a click on a page element puts it into the composer at once; the message carries it', `
      const chip = await until(() => ${CHIP}, () => 'the element chip; chips: ' + $$('.composer .att').map(text).join(' | '));
      if (!/strict$/.test(chip.getAttribute('data-tip') || '')) throw new Error('chip tip ' + chip.getAttribute('data-tip'));
      return true;`);
    const resizes = (await guest.executeJavaScript('window.__resizes')) as number;
    check('picking an element does not resize the page', resizes === 0, `the page got ${resizes} resize events`);
    await page('the message carries the picked element', `
      ${OWN}
      await window.nullcode.call('browser.pick', { sessionId: own.id, on: false });
      await send('what is this element');
      await until(() => {
        if ($('.col .err-card')) throw new Error('an error card: ' + text($('.col .err-card')));
        return $$('.col .att-row.in-msg .att').some((a) => text(a).trim() === 'p') && /ELEMENT_(SEEN|MISSING)/.test(text($('.col'))) && idle();
      }, 'the sent message with the element chip, and the reply', 30000);
      const t = text($('.col'));
      if (!/ELEMENT_SEEN/.test(t)) throw new Error('the model did not get the element in full: ' + t.slice(t.indexOf('ELEMENT_MISSING'), t.indexOf('ELEMENT_MISSING') + 300));
      if ($$('.composer .att').length) throw new Error('the composer kept the chip');
      click($('aside.panel .p-head button[aria-label="Закрыть панель"]'), 'close panel');
      return true;`);
    await page('a reply that came while the session was not seen is unread after the window is loaded again', `
      // The user looks at the session, then goes to another window.
      document.hasFocus = () => true;
      window.dispatchEvent(new Event('focus'));
      document.hasFocus = () => false;
      window.dispatchEvent(new Event('blur'));
      await send('once more');
      await until(() => $('.sess.on .dot.unread') && idle(), 'the unread dot', 30000);
      // Loading it again gives the window the focus where nothing else has it (CI on Linux): the session is then read.
      const unread = localStorage.getItem('nc.unread');
      window.addEventListener('pagehide', () => localStorage.setItem('nc.unread', unread));
      return true;`);
    const loaded = new Promise<void>((resolve) => { contents.once('did-finish-load', () => resolve()); });
    contents.reload();
    await loaded;
    await page('and New is above it once the session is opened', `
      click((await until(() => $('.sess .dot.unread'), () => 'the unread dot after the load; stored: ' + localStorage.getItem('nc.unread') + '; sessions: ' + $$('.sess').map(text).join(' | '))).closest('.sess'), 'the unread session');
      const line = await until(() => $('.col > .new-line'), 'New');
      if (!/BROWSER_OK/.test(text(line.nextElementSibling)) || !/once more/.test(text(line.previousElementSibling))) throw new Error('New is between ' + text(line.previousElementSibling) + ' and ' + text(line.nextElementSibling));
      return true;`);
    await page('what came while the window drew no frames is new to the user who comes back', `
      const draw = window.requestAnimationFrame;
      const held = [];
      document.hasFocus = () => true;
      window.dispatchEvent(new Event('focus'));
      window.requestAnimationFrame = (fn) => held.push(fn);
      try {
        document.hasFocus = () => false;
        window.dispatchEvent(new Event('blur'));
        let back = false;
        const off = window.nullcode.on('pi.event', ({ event }) => {
          if (back || event.type !== 'message_end' || event.message.role !== 'assistant') return;
          // At once: the end of the turn would apply what waits for a frame.
          back = true;
          document.hasFocus = () => true;
          window.dispatchEvent(new Event('focus'));
        });
        await send('and again');
        await until(() => back, 'the reply');
        off();
      } finally {
        window.requestAnimationFrame = draw;
      }
      for (const fn of held) draw(fn);
      await until(() => $('.col > .new-line') && idle(), 'New');
      const line = $('.col > .new-line');
      if (!/and again/.test(text(line.previousElementSibling))) throw new Error('New is after ' + text(line.previousElementSibling));
      return true;`);
    await page('Rename from the "…" menu of a session renames it', `
      const n = $$('.sess-list .sess').length;
      click($('.sess-list .sess-more'), 'the "…" button of the first session');
      click(await until(() => byText('.menu button', /Переименовать/), 'Rename'), 'Rename');
      const input = await until(() => $('.sess-rename'), 'the title field');
      input.value = 'Renamed in e2e';
      press(input, 'Enter');
      await until(() => !$('.sess-rename') && $$('.sess-list .sess-t').some((t) => text(t) === 'Renamed in e2e'), 'the new title');
      if ($$('.sess-list .sess').length !== n) throw new Error('the session count changed');
      return true;`);
    await page('Delete from the right-click menu removes the session and its file after a confirmation', `
      const before = (await window.nullcode.call('sessions.list')).value.sessions.length;
      const row = $$('.sess-list .sess-row').find((r) => text(r).includes('Renamed in e2e'));
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 200 }));
      click(await until(() => byText('.menu button', /Удалить/), 'Delete'), 'Delete');
      click(await until(() => byText('.modal.confirm button', /^Удалить$/), 'the confirmation'), 'confirm');
      await until(async () => (await window.nullcode.call('sessions.list')).value.sessions.length === before - 1 && !$$('.sess-list .sess-t').some((t) => text(t) === 'Renamed in e2e'), 'the session gone from disk and the sidebar');
      return true;`);
    await page('a file picked from the "@" list goes to pi as a plain path, with its content attached', `
      click(await until(() => $('.grp-h .grp-b[aria-label^="Новая сессия в"]'), 'the group + button'), 'the group + button');
      await until(() => $('.col .empty') && text($('.c-below')).includes(${JSON.stringify(projectName)}), 'the draft in the project');
      typeInto(prompt(), 'look at @READ');
      await until(() => byText('.opt', /README\\.md/), () => 'README.md in the list; options: ' + $$('.opt').map(text).join(' | '));
      press(prompt(), 'Enter');
      await until(() => prompt().value === 'look at @README.md ', () => 'the mention in the composer: ' + JSON.stringify(prompt().value));
      await send('look at @README.md please');
      const sent = await until(async () => (await window.nullcode.call('sessions.list')).value.sessions.find((x) => /^look at/.test(x.title)), 'the session');
      if (sent.title !== 'look at README.md please') throw new Error('pi got: ' + sent.title);
      await until(() => idle() && /README\\.md/.test(text($('.col .att-row.in-msg'))), () => 'the attached file; chat: ' + $('.col').innerHTML.slice(0, 600));
      return true;`);
    await page('Delete all sessions from the group menu empties the project', `
      click($('.grp-h .grp-b[aria-label^="Действия"]'), 'the group "…" button');
      click(await until(() => byText('.menu button', /Удалить все сессии/), 'Delete all sessions'), 'Delete all sessions');
      click(await until(() => byText('.modal.confirm button', /^Удалить$/), 'the confirmation'), 'confirm');
      await until(async () => (await window.nullcode.call('sessions.list')).value.sessions.length === 0 && !$('.sess-list .sess'), 'no sessions left');
      return true;`);
    await page('a message sent while the first turn of a new session runs shows as queued, and stays after Stop', `
      click(byText('.side-acts .side-act', /Новая сессия/), 'the new-session button');
      await until(() => $('.col .empty'), 'the empty draft');
      await send('SCENARIO_HOLD a long turn');
      await until(() => $('.send.stop'), 'the running turn');
      await send('queued while it works');
      // A covered window (Windows CI) draws no frames, so the turn's events wait for one; focus applies them.
      const queued = await until(() => {
        window.dispatchEvent(new Event('focus'));
        return byText('.col .queued', /queued while it works/);
      }, () => 'the queued message; chat: ' + text($('.col')));
      if (!/В очереди/.test(text($('.queued-m', queued)))) throw new Error('marker: ' + text($('.queued-m', queued)));
      press(prompt(), 'Escape');
      await until(() => /Уйдёт со следующим сообщением/.test(text($('.col .queued .queued-m'))), 'the marker after Stop');
      click(byText('.col .queued .queued-m button', /Изменить/), 'the edit button');
      await until(() => {
        window.dispatchEvent(new Event('focus'));
        return prompt().value === 'queued while it works' && !$('.col .queued');
      }, () => 'the text back in the composer; composer: ' + JSON.stringify(prompt().value) + ', queued: ' + text($('.col .queued')) + ', toasts: ' + $$('.toast').map(text).join(' | '));
      return true;`);
    await page('connecting llama.cpp lists the models with their thinking levels, as pi reports them', `
      const r = await window.nullcode.call('llama.save', { baseUrl: ${JSON.stringify(process.env['E2E_LLAMA_URL'])} });
      if (!r.ok) throw new Error(r.error.message);
      if (r.value.catalog.llama.error) throw new Error(r.value.catalog.llama.error.message);
      const model = r.value.catalog.models.find((m) => m.ref === 'llama.cpp/qwen');
      if (String(model?.effortLevels) !== 'off,low,xhigh') throw new Error('levels: ' + model?.effortLevels);
      return true;`);
  }

  if (options.scenario === 'real') {
    await page('a real OpenCode turn answers', `
      await send('Reply with the single word: pong');
      await until(() => $$('.col .md').length > 0 && idle(), 'the reply', 120000);
      if ($('.col .err-card')) throw new Error(text($('.col .err-card')));
      return true;`);
  }

  return `${options.scenario}: ${done.filter((d) => !d.endsWith('(locate)')).length} steps`;
}
