/**
 * What the `browser` tool's actions take: their usage lines and `help` texts for the model
 * (pi-package/extensions/browser.ts) and the argument names the main process accepts. Apart from
 * src/shared/browser.ts, which the renderer loads too.
 */
import { COLOR_SCHEMES, CPU_RATES, DEVICES, MAX_VIEWPORT, MIN_VIEWPORT, NETWORKS, type BrowserAction } from './browser.ts';

/** An argument as [type as the usage line shows it, description for `help`]. */
export type Arg = readonly [type: string, description?: string];
export interface ActionDef { name: BrowserAction; description: string; required?: Record<string, Arg>; optional?: Record<string, Arg> }

const ref: Arg = ['string', 'Ref from snapshot.'];
const snapshot: Arg = ['boolean', 'Also return a new snapshot.'];
const viewport: Arg = [`${MIN_VIEWPORT}..${MAX_VIEWPORT} CSS px`];

/**
 * pi does not check the arguments (the tool's schema leaves `args` open): the main process
 * refuses names that are not here and misses of `required` (src/main/browser/tools.ts), and
 * checks the values itself.
 */
export const ACTION_DEFS: readonly ActionDef[] = [
  {
    name: 'tabs',
    description: 'Tabs of the built-in browser, which the user sees in the app. The other actions work on your tab, marked "agent"; a tab you open or select becomes yours. The list also shows the tabs the user opened; select one when the user asks you to work in it.',
    required: { action: ['list|new|select|close'] },
    optional: { url: ['http(s) URL', 'For new.'], tab: ['tab id', 'For select and close.'] },
  },
  {
    name: 'navigate',
    description: 'Open an http(s) URL (local dev servers too) in your tab, or go back, forward, reload. Opens a new tab if you have none, never one the user opened (tabs select takes those). Waits for the load (at most 30 s); returns the final URL, HTTP status and title.',
    required: { url: ['http(s) URL|back|forward|reload'] },
  },
  {
    name: 'snapshot',
    description: 'The page as an accessibility tree in text: role, name, states, value and a ref (e12) per element. Take one before acting: the element actions need its refs, which work while their element exists. Prefer it to a screenshot for finding and reading things. After the page changes, take a new one, or pass snapshot: true to the action. Iframe content is left out.',
  },
  {
    name: 'click',
    description: 'Scroll an element into view and click its center with a real mouse event (a tap when emulating a phone or tablet). If another element covers that point, it gets the click; the reply says so.',
    required: { ref },
    optional: { double: ['boolean', 'Double-click.'], button: ['left|right|middle'], snapshot },
  },
  {
    name: 'hover',
    description: 'Move the mouse over an element (menus, tooltips).',
    required: { ref },
    optional: { snapshot },
  },
  {
    name: 'type',
    description: 'Focus an editable element and insert text (input events, no key events; for keys use press).',
    required: { ref, text: ['string'] },
    optional: { clear: ['boolean', 'Replace the content.'], submit: ['boolean', 'Press Enter after.'], snapshot },
  },
  {
    name: 'fill_form',
    description: 'Fill several fields: text fields get value in place of their content, selects the option with that value or label, checkboxes "true" or "false", radios only "true" (set another option to change it).',
    required: { fields: ['[{ref,value}] with string values, "true"|"false" for a checkbox', 'At most 50.'] },
    optional: { snapshot },
  },
  {
    name: 'select',
    description: 'Select options of a <select> by value or label; several only in a multiple select.',
    required: { ref, values: ['string[]'] },
    optional: { snapshot },
  },
  {
    name: 'press',
    description: 'Press a key or combination in the focused element: Enter, Escape, Tab, ArrowDown, F5, a, Shift+Tab, Control+A, Meta+ArrowLeft.',
    required: { key: ['key such as Enter, a, Control+A'] },
    optional: { snapshot },
  },
  {
    name: 'dialog',
    description: 'Answer the alert, confirm or prompt the page opened; until then, other actions on the page fail.',
    required: { accept: ['boolean'] },
    optional: { text: ['string', 'For a prompt; default: its default text.'] },
  },
  {
    name: 'wait',
    description: 'Wait until the page shows text and/or a ref or text is gone; with timeout alone, just pause that long.',
    optional: { text: ['string', 'Must appear.'], gone: ['string', 'Ref or text that must go.'], timeout: ['0.1..30 seconds', 'Default 10.'] },
  },
  {
    name: 'screenshot',
    description: 'A picture of the viewport, the whole page (fullPage, top 10000 px) or one element, for layout and visual checks; not for finding things. Needs a model that accepts images.',
    optional: { ref: ['string', 'Only this element.'], fullPage: ['boolean'] },
  },
  {
    name: 'console',
    description: 'Console messages and uncaught errors of your tab since the last call (all: every kept one, across loads).',
    optional: { all: ['boolean'], level: ['all|error|warning', 'warning includes errors. Default all.'] },
  },
  {
    name: 'network',
    description: 'Requests of your tab since the page loaded: id, method, URL, status, type. Static files (images, fonts, styles, scripts) only with all. With id: headers and response body of one request.',
    optional: { filter: ['URL substring'], failed: ['boolean', 'Only failures and statuses >= 400.'], all: ['boolean'], id: ['string'] },
  },
  {
    name: 'evaluate',
    description: 'Run JavaScript in the page, as in the DevTools console: several statements and top-level await work. Returns the value of the last expression as JSON, a promise awaited. For what other actions do not cover: app state, storage, computed styles.',
    required: { expression: ['string'] },
  },
  {
    name: 'emulate',
    description: 'Emulate a device or viewport, color scheme, network and CPU for your tab; omitted fields stay. Phones and tablets get touch input.',
    optional: {
      device: [`responsive|custom|${DEVICES.map((d) => d.id).join('|')}`, 'responsive fills the panel; custom takes width and height.'],
      width: viewport,
      height: viewport,
      landscape: ['boolean'],
      colorScheme: [COLOR_SCHEMES.join('|')],
      network: [NETWORKS.join('|')],
      cpu: [CPU_RATES.join('|'), 'Slowdown factor.'],
    },
  },
  {
    name: 'mock',
    description: 'Replace responses to your tab\'s requests to test error, empty and slow states. add: matching requests get status, body and headers, or fail with abort, after delayMs; delayMs alone delays the real response; same pattern replaces. remove: pattern, or all. The user sees active mocks.',
    required: { action: ['add|remove|list'] },
    optional: {
      pattern: ['URL glob such as http://localhost:3000/api/*; remove takes the same one', 'Matches the whole URL; * and ? are wildcards.'],
      status: ['100..599', 'Default 200 with body.'],
      body: ['string'],
      contentType: ['string', 'Default: JSON if body starts with { or [, else text.'],
      headers: ['object', 'Header names to string values.'],
      delayMs: ['0..60000 ms'],
      abort: ['boolean'],
    },
  },
  {
    name: 'cookies',
    description: 'Cookies of the built-in browser, httpOnly too: list (all, or by url or domain), set, delete (by name), clear (all). url defaults to your tab\'s page for set and delete. Shared by all sessions, in memory until the app quits.',
    required: { action: ['list|set|delete|clear'] },
    optional: {
      url: ['http(s) URL'],
      domain: ['string'],
      name: ['string'],
      value: ['string'],
      path: ['string'],
      httpOnly: ['boolean'],
      secure: ['boolean'],
      sameSite: ['lax|strict|no_restriction'],
      expires: ['Unix time in seconds', 'Omitted: a session cookie.'],
    },
  },
];

/** `click ref:string [double:boolean] [button:left|right|middle] [snapshot:boolean]` */
export function usage(def: ActionDef): string {
  const required = Object.entries(def.required ?? {}).map(([name, [type]]) => `${name}:${type}`);
  const optional = Object.entries(def.optional ?? {}).map(([name, [type]]) => `[${name}:${type}]`);
  return [def.name, ...required, ...optional].join(' ');
}

export const actionDef = (action: unknown): ActionDef | undefined => ACTION_DEFS.find((d) => d.name === action);

/** The long text of one action, or of all when `action` names none. */
export function help(action?: unknown): string {
  const one = actionDef(action);
  if (!one) return ACTION_DEFS.map((d) => help(d.name)).join('\n\n');
  const args = Object.entries({ ...one.required, ...one.optional }).flatMap(([name, [, description]]) => (description ? [`  ${name}: ${description}`] : []));
  return [usage(one), `  ${one.description}`, ...args].join('\n');
}
