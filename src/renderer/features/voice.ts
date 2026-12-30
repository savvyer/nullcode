import { signal } from '@preact/signals';
import { errorMessage, type AppError } from '../../shared/errors.ts';
import { DETECTED_LANGUAGES, MAX_SPEECH_PUSH_BYTES, MAX_SPEECH_SECONDS, SAMPLE_RATE, type DetectedLanguage, type SpeechText } from '../../shared/speech.ts';
import { call } from '../bridge.ts';
import { L, locale } from '../i18n.ts';
import type { Context } from '../kernel.ts';
import { DictationKey } from '../logic/dictation-key.ts';
import { placeText, takePieces } from '../logic/voice.ts';
import { openMicrophone, type Microphone } from '../microphone.ts';
import { store } from '../store.ts';
import type { SessionView, VoiceState } from '../types.ts';
import { openDialogs } from '../ui/kit/index.ts';
import { composer, toast } from '../ui/state.ts';
import { VoiceButton } from '../ui/voice.ts';

const LAST_LANGUAGE = 'nc.speechLanguage';

interface Recording {
  view: SessionView;
  before: string;
  after: string;
  /** The draft as this recording wrote it last: any other was edited by the user. */
  written: string;
  microphone: Microphone | null;
  pieces: Float32Array[];
  samples: number;
  /** The push that is under way; the pieces that come meanwhile go together in the next. */
  pushing: Promise<void> | null;
  /** Set by the first stop; every caller waits for the same one. */
  stopping: Promise<void> | null;
}

export function voice(ctx: Context): void {
  const app = ctx.need('app');
  const sessions = ctx.need('sessions');
  const state = signal<VoiceState | null>(null);
  let current: Recording | null = null;

  const lastLanguage = (): DetectedLanguage => {
    const saved = store.get<string>(LAST_LANGUAGE, locale.peek());
    return DETECTED_LANGUAGES.find((l) => l === saved) ?? 'en';
  };

  /** Ends the recording where it is, keeping the text that is there. */
  const drop = (r: Recording) => {
    r.microphone?.close();
    if (current !== r) return;
    current = null;
    state.value = null;
    void call('speech.cancel');
  };
  const fail = (r: Recording, error: AppError | string) => {
    if (current !== r) return;
    drop(r);
    toast(error);
  };

  const show = (r: Recording, { text, detected }: SpeechText) => {
    if (detected && detected !== lastLanguage()) store.set(LAST_LANGUAGE, detected);
    if (current !== r) return;
    if (r.view.draft.peek() !== r.written) return drop(r);
    r.written = placeText(r.before, text, r.after);
    r.view.draft.value = r.written;
  };

  const pump = (r: Recording) => {
    if (r.pushing || r.pieces.length === 0 || current !== r) return;
    const audio = takePieces(r.pieces, MAX_SPEECH_PUSH_BYTES);
    r.pushing = call('speech.push', { audio }).then((result) => {
      r.pushing = null;
      if (!result.ok) return fail(r, result.error);
      show(r, result.value);
      pump(r);
    });
  };

  const stop = (): Promise<void> => {
    const r = current;
    if (!r) return Promise.resolve();
    // Not listening yet: there is nothing to wait for.
    if (!r.microphone) return Promise.resolve(drop(r));
    return (r.stopping ??= (async () => {
      state.value = { view: r.view, phase: 'finishing' };
      r.microphone?.close();
      while (r.pushing) await r.pushing;
      if (current !== r) return;
      const result = await call('speech.finish');
      if (!result.ok) return fail(r, result.error);
      show(r, result.value);
      if (current !== r) return;
      current = null;
      state.value = null;
    })());
  };

  const start = async (view: SessionView, caret: number) => {
    const draft = view.draft.peek();
    const r: Recording = { view, before: draft.slice(0, caret), after: draft.slice(caret), written: draft, microphone: null, pieces: [], samples: 0, pushing: null, stopping: null };
    current = r;
    state.value = { view, phase: 'starting' };
    const problem = (error: unknown) => {
      if (current !== r || r.stopping) return;
      toast(microphoneProblem(error));
      // Silence may only be a pause before the first word.
      if (!(error instanceof DOMException) || error.name !== 'SilentError') void stop();
    };
    // The model loads while the user already speaks: the pieces wait for it.
    r.pushing = call('speech.start', { guess: lastLanguage() }).then((result) => {
      r.pushing = null;
      if (!result.ok) return fail(r, result.error);
      pump(r);
    });
    try {
      const chosen = app.settings.peek()?.microphone ?? null;
      const onAudio = (piece: Float32Array) => {
        r.pieces.push(piece);
        r.samples += piece.length;
        pump(r);
        if (r.samples >= MAX_SPEECH_SECONDS * SAMPLE_RATE) {
          void stop();
          toast(L(`Запись остановлена: не больше ${MAX_SPEECH_SECONDS / 60} минут за раз`, `Recording stopped: at most ${MAX_SPEECH_SECONDS / 60} minutes at a time`));
        }
      };
      const microphone = await openMicrophone(chosen?.id ?? null, onAudio, problem).catch((error: unknown) => {
        if (!chosen || !(error instanceof DOMException) || error.name !== 'OverconstrainedError') throw error;
        if (current === r) toast(L(`Микрофон «${chosen.name}» не подключён: запись идёт с системного`, `The microphone "${chosen.name}" is not connected: recording from the system's default`));
        return openMicrophone(null, onAudio, problem);
      });
      if (current !== r) return microphone.close();
      r.microphone = microphone;
      state.value = { view, phase: 'listening' };
    } catch (error) {
      fail(r, microphoneProblem(error));
    }
  };

  const cancel = () => {
    const r = current;
    if (!r) return;
    drop(r);
    if (r.view.draft.peek() === r.written) r.view.draft.value = r.before + r.after;
  };
  const begin = (view: SessionView) => { if (!state.peek()) void start(view, composer.api?.caret() ?? view.draft.peek().length); };
  const recording = (view: SessionView) => state.peek()?.view === view && state.peek()?.phase !== 'finishing';
  /** The caret goes behind the dictated text: writing the draft moved it to the end. */
  const end = () => {
    const r = current;
    void stop().then(() => composer.api?.focus(r && r.view.draft.peek() === r.written ? r.written.length - r.after.length : undefined));
  };

  ctx.provide('voice', {
    state,
    toggle: (view) => (recording(view) ? end() : begin(view)),
    stop,
  });

  const key = new DictationKey({
    combo: () => app.settings.peek()?.dictationKey ?? '',
    recording: () => recording(sessions.active.peek()),
    start: () => begin(sessions.active.peek()),
    stop: end,
    cancel,
    after: (ms, run) => {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    },
  });
  // Capture: a key that something else acts on still tells that a held modifier is not on its own.
  window.addEventListener('keydown', (e) => {
    // Under a dialog it would record out of sight.
    if (e.isComposing || !composer.api || openDialogs() > 0) return;
    if (key.down(e)) e.preventDefault();
  }, true);
  window.addEventListener('keyup', (e) => key.up(e), true);
  window.addEventListener('pointerdown', () => key.other(), true);
  window.addEventListener('blur', () => key.blur());
  ctx.register('ui.composer', 'voice', { place: 'right', component: VoiceButton });
}

function microphoneProblem(error: unknown): string {
  switch (error instanceof DOMException ? error.name : '') {
    case 'NotAllowedError': return L('Нет доступа к микрофону. Разрешите его для nullcode в настройках системы.', 'No access to the microphone. Allow it for nullcode in the system settings.');
    case 'DisconnectedError': return L('Микрофон отключился, запись остановлена', 'The microphone was disconnected, recording stopped');
    case 'NotFoundError': return L('Микрофон не найден', 'No microphone found');
    case 'SilentError': return L('Микрофон не передаёт звук: проверьте, что он включён, или выберите другой в настройках', 'The microphone gives no sound: check that it is on, or choose another in Settings');
    default: return L('Не удалось включить микрофон: ', 'Could not open the microphone: ') + errorMessage(error);
  }
}
