import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect, useLayoutEffect, useState } from 'preact/hooks';
import { SPEECH_LANGUAGE_CHOICES, type MicrophoneChoice, type SpeechLanguageChoice } from '../../shared/speech.ts';
import { reg, svc } from '../ctx.ts';
import { L, T, tx, type Tx } from '../i18n.ts';
import { checkDictationKey, pressedCombo } from '../logic/keys.ts';
import { listMicrophones } from '../microphone.ts';
import type { ComposerSlotProps } from '../types.ts';
import { Button, Field, IC, IconButton, useEscape } from './kit/index.ts';
import { comboLabel, MOD } from './state.ts';

const MAC = MOD === '⌘';

/** `metaright` is "right ⌘"; a shortcut as `comboLabel` writes it. */
function keyLabel(combo: string): string {
  const [, name, side] = /^(meta|alt|control)(left|right)$/.exec(combo) ?? [];
  if (!name) return comboLabel(combo);
  const sign = { meta: '⌘', alt: '⌥', control: 'Ctrl' }[name];
  return side === 'right' ? L(`правый ${sign}`, `right ${sign}`) : L(`левый ${sign}`, `left ${sign}`);
}

export function VoiceButton({ s, api }: ComposerSlotProps): VNode {
  const voice = svc('voice');
  const state = voice.state.value;
  const phase = state?.view === s ? state.phase : null;
  const on = phase === 'starting' || phase === 'listening';
  const key = svc('app').settings.value?.dictationKey;
  const toggle = () => voice.toggle(s);
  useEscape(() => void voice.stop().then(api.focus), on);
  // Another chat: the text stays in the one it was said in.
  useEffect(() => () => { if (voice.state.peek()?.view === s) void voice.stop(); }, [s]);
  const label = on ? L('Закончить запись', 'Stop recording') : L('Голосовой ввод', 'Voice input');
  return html`<${IconButton} icon=${IC.mic} cls=${`voice${phase === 'listening' ? ' listening' : ''}`} aria-pressed=${on} disabled=${phase === 'finishing'}
    label=${label} tip=${on ? `${label} (Esc)` : key ? `${label} (${keyLabel(key)})` : label} onClick=${toggle} />`;
}

const LANGUAGE_NAMES: Record<SpeechLanguageChoice, Tx> = { auto: T('Авто', 'Auto'), en: T('Английский', 'English'), ru: T('Русский', 'Russian'), uk: T('Украинский', 'Ukrainian') };

export function VoiceSettings(): VNode {
  const app = svc('app');
  const settings = app.settings.value;
  return html`<section class="set-sec"><h4 class="set-h">${L('Голосовой ввод', 'Voice input')}</h4>
    <${MicrophonePicker} chosen=${settings?.microphone ?? null} onChange=${(microphone: MicrophoneChoice | null) => void app.setSettings({ microphone })} />
    <${Field} id="speech-language" label=${L('Язык речи', 'Spoken language')}
      hint=${L('Авто различает русский и английский в каждом предложении. Украинский нужно выбрать здесь. Речь распознаётся на этом компьютере.', 'Auto tells English and Russian apart in every sentence. Ukrainian has to be chosen here. Speech is recognized on this computer.')}>
      <select id="speech-language" class="sel" value=${settings?.speechLanguage ?? 'auto'} onChange=${(e: Event) => void app.setSettings({ speechLanguage: (e.target as HTMLSelectElement).value as SpeechLanguageChoice })}>
        ${SPEECH_LANGUAGE_CHOICES.map((l) => html`<option value=${l}>${tx(LANGUAGE_NAMES[l])}</option>`)}
      </select><//>
    <${KeyPicker} combo=${settings?.dictationKey ?? ''} onChange=${(dictationKey: string) => void app.setSettings({ dictationKey })} />
  </section>`;
}

function MicrophonePicker({ chosen, onChange }: { chosen: MicrophoneChoice | null; onChange: (m: MicrophoneChoice | null) => void }): VNode {
  const [list, setList] = useState<MicrophoneChoice[] | null>(null);
  useEffect(() => {
    const read = () => void listMicrophones().then(setList, () => setList([]));
    read();
    navigator.mediaDevices.addEventListener('devicechange', read);
    return () => navigator.mediaDevices.removeEventListener('devicechange', read);
  }, []);
  const known = list ?? [];
  const missing = chosen && !known.some((m) => m.id === chosen.id) ? chosen : null;
  // The names are empty where the system hides them from an app without access to the microphone.
  const named = known.map((m, i) => ({ id: m.id, name: m.name || L(`Микрофон ${i + 1}`, `Microphone ${i + 1}`) }));
  return html`<${Field} id="microphone" label=${L('Микрофон', 'Microphone')} hint=${L('Если выбранный не подключён, запись идёт с системного.', 'When the chosen one is not connected, the system\'s default records.')}>
    <select id="microphone" class="sel mic-sel" value=${chosen?.id ?? ''} onChange=${(e: Event) => onChange(named.find((m) => m.id === (e.target as HTMLSelectElement).value) ?? null)}>
      <option value="">${L('Системный', 'System default')}</option>
      ${missing && html`<option value=${missing.id}>${missing.name}${list && L(' (не подключён)', ' (not connected)')}</option>`}
      ${named.map((m) => html`<option key=${m.id} value=${m.id}>${m.name}</option>`)}
    </select><//>`;
}

/** Takes the next key or shortcut pressed while it waits for one. */
function KeyPicker({ combo, onChange }: { combo: string; onChange: (combo: string) => void }): VNode {
  const [waiting, setWaiting] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const finish = () => {
    setWaiting(false);
    setRefused(null);
  };
  useEscape(finish, waiting);
  // Layout effect: listens before the user can press a key after the click.
  useLayoutEffect(() => {
    if (!waiting) return;
    /** A modifier that went down on its own, to be taken when it is let go so. */
    let alone: string | null = null;
    const offer = (pressed: string) => {
      const check = checkDictationKey(pressed, reg('ui.keys').list().map(([, k]) => k.combo), MAC);
      if (check === 'ok') {
        finish();
        onChange(pressed);
      } else {
        setRefused(check === 'taken' ? L(`${keyLabel(pressed)} уже занято`, `${keyLabel(pressed)} is taken`) : MAC
          ? L('Подходят ⌘ или ⌥ сами по себе, буква или цифра с ⌘, F1–F12 вместе с fn', 'Use ⌘ or ⌥ on its own, a letter or digit with ⌘, or F1–F12 together with fn')
          : L('Подходят Ctrl сам по себе, буква или цифра с Ctrl, F1–F12', 'Use Ctrl on its own, a letter or digit with Ctrl, or F1–F12'));
      }
    };
    const onUp = (e: KeyboardEvent) => {
      if (alone === e.code) offer(alone.toLowerCase());
      alone = null;
    };
    // Capture: the app's own shortcuts wait too. Esc and Tab keep their meaning.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === 'Tab') return;
      e.preventDefault();
      e.stopPropagation();
      const pressed = pressedCombo(e);
      alone = pressed || [e.metaKey, e.ctrlKey, e.altKey, e.shiftKey].filter(Boolean).length > 1 ? null : e.code;
      if (pressed) offer(pressed);
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('keyup', onUp, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('keyup', onUp, true);
    };
  }, [waiting]);
  return html`<${Field} id="dictation-key" label=${L('Клавиша диктовки', 'Dictation key')} hint=${refused ?? (waiting && MAC ? L('Например, правый ⌘. F1–F12 нажимайте вместе с fn: без неё Mac посылает яркость, диктовку и другие свои клавиши.', 'For example the right ⌘. Press F1–F12 together with fn: without it the Mac sends brightness, dictation and other keys of its own.') : L('Нажмите, чтобы начать запись, и ещё раз, чтобы закончить. Или держите, пока говорите. Работает, когда окно nullcode активно.', 'Press it to start recording and again to stop, or hold it while you speak. Works while the nullcode window is in front.'))}>
    <${Button} id="dictation-key" small aria-live="polite" onClick=${() => (waiting ? finish() : setWaiting(true))} onBlur=${finish}>${waiting ? L('Нажмите клавиши…', 'Press the keys…') : combo ? keyLabel(combo) : L('Задать', 'Set')}<//>
    ${combo && html`<${IconButton} small icon=${IC.x} label=${L('Убрать клавишу', 'Remove the key')} onClick=${() => onChange('')} />`}<//>`;
}
