/**
 * Hints of the model settings editor (pi's models.json fields, docs/models-configuration.md of pi):
 * a short one beside the line, a longer one under the editor. Both say when a newcomer would change
 * the field, not only what it is.
 */
import { T, type Tx } from '../i18n.ts';

export interface FieldHint { short: Tx; long: Tx }

const h = (short: Tx, long: Tx): FieldHint => ({ short, long });

const COMPAT = h(
  T('флаги совместимости', 'compatibility flags'),
  T('Нужны, когда сервер отклоняет запросы или не понимает размышления: так pi подстраивает формат запроса. Обычно pi угадывает сам по адресу, так что меняйте, только если сервер отвечает ошибкой.',
    'For when the server rejects requests or ignores thinking: they adjust how pi builds the request. pi usually guesses from the address, so change them only when the server answers with an error.'),
);

const LEVELS = h(
  T('какие уровни усилий давать', 'which effort levels to offer'),
  T('Какие уровни усилий показывать и что слать серверу для каждого. null прячет уровень, которого модель не умеет; xhigh и max появляются, только если им задана строка.',
    'Which effort levels to offer and what to send the server for each. null hides a level the model lacks; xhigh and max appear only when given a string.'),
);

const MODEL_FIELD: Record<string, FieldHint> = {
  name: h(T('имя в выборе моделей', 'name in the model picker'),
    T('Только для вас: как модель подписана в списке. Удобно, когда id длинный или непонятный, например имя файла GGUF.', 'Only for you: how the model is labeled in the picker. Handy when the id is long or cryptic, like a GGUF file name.')),
  contextWindow: h(T('сколько модель помнит, токенов', 'how much it remembers, tokens'),
    T('Без значения от сервера pi считает 128 000. Больше, чем на самом деле, — сервер обрежет или отклонит длинный разговор; меньше — pi начнёт сжимать контекст раньше времени. Ставьте то, с чем запущена модель.',
      'Without a value from the server pi assumes 128,000. Too high and the server cuts or rejects long conversations; too low and pi compacts too early. Use what the model runs with.')),
  maxTokens: h(T('длина ответа, токенов', 'reply length, tokens'),
    T('По умолчанию 16 384. Увеличьте, если ответы или правки файлов обрываются на середине; уменьшите, если сервер жалуется на слишком большой max_tokens.',
      'Default 16,384. Raise it when replies or file edits stop midway; lower it when the server complains that max_tokens is too large.')),
  reasoning: h(T('умеет ли модель думать', 'whether the model thinks'),
    T('true включает выбор уровня усилий и параметры размышлений в запросе. Нужно для думающих моделей (Qwen3, DeepSeek R1, gpt-oss), иначе pi не попросит их думать; false — если сервер ругается на эти параметры.',
      'true turns on the effort picker and thinking parameters. Needed for thinking models (Qwen3, DeepSeek R1, gpt-oss) or pi never asks them to think; false when the server rejects those parameters.')),
  thinkingLevelMap: LEVELS,
  input: h(T('картинки: ["text", "image"]', 'images: ["text", "image"]'),
    T('Добавьте "image", если модель понимает картинки: тогда скриншоты и приложенные изображения уйдут ей. Без него pi отправляет только текст.',
      'Add "image" when the model understands pictures: screenshots and attached images then reach it. Without it pi sends text only.')),
  compat: h(T('флаги только этой модели', 'flags of this model only'),
    T('То же, что общий compat, но только для этой модели; её значение важнее общего. Нужно, когда на одном сервере модели требуют разного, например разного формата размышлений.',
      'Like the shared compat, for this model alone; its value wins. For when models on one server need different things, such as a different thinking format.')),
  samplingParams: h(T('temperature, top_p к запросу', 'temperature, top_p per request'),
    T('Поля, которые pi добавит в каждый запрос. Авторы многих открытых моделей советуют свои temperature и top_p: без них модель может зацикливаться или путаться в коде.',
      'Fields pi adds to every request. Many open models come with a recommended temperature and top_p; without them a model may loop or fumble code.')),
  inputLimits: h(T('пределы картинок и запроса', 'image and request limits'),
    T('Нужно, если сервер отклоняет большие запросы или много картинок: pi заранее уменьшит картинки и не превысит предел.',
      'For when the server rejects large requests or many images: pi shrinks images ahead and stays under the limit.')),
  promptCache: h(T('время жизни кэша, секунд', 'cache lifetime, seconds'),
    T('Если сервер кэширует начало разговора и вы знаете, сколько живёт кэш, pi будет его поддерживать: повторные запросы станут быстрее и дешевле.',
      'If the server caches the start of the conversation and you know for how long, pi keeps it warm: repeat requests get faster and cheaper.')),
  cost: h(T('цены за 1 млн токенов, $', 'price per million tokens, $'),
    T('Только для подсчёта: по этим ценам pi показывает стоимость сессии. Для локального сервера не нужно.', 'Only for the count: pi shows the session cost at these prices. Not needed for a local server.')),
};

const COST_PART: Record<string, Tx> = {
  input: T('вход, $ за 1 млн токенов', 'input, $ per million tokens'),
  output: T('ответ, $ за 1 млн токенов', 'output, $ per million tokens'),
  cacheRead: T('чтение из кэша, $ за 1 млн', 'cache read, $ per million'),
  cacheWrite: T('запись в кэш, $ за 1 млн', 'cache write, $ per million'),
};

const SAMPLING: Record<string, Tx> = {
  temperature: T('случайность: ниже — точнее', 'randomness: lower is more precise'),
  top_p: T('отсекает маловероятные слова', 'cuts off unlikely words'),
  top_k: T('из скольких слов выбирать', 'how many words to pick from'),
  min_p: T('отсекает маловероятные слова', 'cuts off unlikely words'),
  presence_penalty: T('меньше повторов', 'fewer repeats'),
  repetition_penalty: T('меньше повторов', 'fewer repeats'),
};

/** compat fields of pi's `openai-completions` API, the one OpenAI-compatible providers use. */
const COMPAT_FIELD: Record<string, FieldHint> = {
  thinkingFormat: h(T('как просить модель думать', 'how to ask the model to think'),
    T('Если уровень усилий ничего не меняет или сервер ругается на reasoning_effort, задайте формат своего сервера: qwen, deepseek, zai, chat-template… Без поля pi угадывает по адресу и для незнакомого может ошибиться.',
      'When the effort level changes nothing or the server rejects reasoning_effort, set your server\'s format: qwen, deepseek, zai, chat-template… Without it pi guesses from the address and may miss an unknown one.')),
  maxTokensField: h(T('max_tokens или max_completion_tokens', 'max_tokens or max_completion_tokens'),
    T('Если сервер отвечает ошибкой про max_completion_tokens, поставьте "max_tokens": так ждут llama.cpp, vLLM, Ollama и большинство серверов. И наоборот.',
      'When the server errors on max_completion_tokens, set "max_tokens": llama.cpp, vLLM, Ollama and most servers expect it. And the other way round.')),
  supportsReasoningEffort: h(T('понимает ли reasoning_effort', 'whether reasoning_effort is understood'),
    T('false, если сервер отклоняет запросы с полем reasoning_effort.', 'false when the server rejects requests that carry reasoning_effort.')),
  supportsDeveloperRole: h(T('роль developer вместо system', 'developer role instead of system'),
    T('false, если сервер не знает роль developer и отклоняет запросы думающих моделей.', 'false when the server does not know the developer role and rejects thinking models\' requests.')),
  supportsStore: h(T('поле store в запросе', 'the store field'),
    T('false, если сервер ругается на незнакомое поле store.', 'false when the server complains about an unknown store field.')),
  supportsUsageInStreaming: h(T('расход токенов при потоке', 'token usage while streaming'),
    T('false, если сервер отклоняет stream_options; pi тогда не узнает расход токенов.', 'false when the server rejects stream_options; pi then does not learn the token usage.')),
  supportsStrictMode: h(T('строгие схемы инструментов', 'strict tool schemas'),
    T('true, если сервер поддерживает strict в описании инструментов: модель реже ошибается в аргументах.', 'true when the server supports strict tool definitions: the model gets arguments wrong less often.')),
  requiresThinkingAsText: h(T('размышления в истории текстом', 'thinking in history as text'),
    T('true, если сервер не принимает блоки размышлений в истории разговора: pi передаст их обычным текстом.', 'true when the server does not accept thinking blocks in the history: pi sends them as plain text.')),
  thinkingTokenBudgetField: h(T('поле бюджета размышлений', 'thinking budget field'),
    T('Ограничивает длину размышлений: "thinking_budget_tokens" для llama.cpp, "thinking_token_budget" для vLLM, "thinking_budget" для Qwen и SGLang.',
      'Caps how long the model thinks: "thinking_budget_tokens" for llama.cpp, "thinking_token_budget" for vLLM, "thinking_budget" for Qwen and SGLang.')),
  chatTemplateKwargs: h(T('параметры шаблона чата', 'chat template arguments'),
    T('Для thinkingFormat "chat-template": что передать в chat_template_kwargs, например чтобы включать размышления у модели с таким шаблоном.',
      'For thinkingFormat "chat-template": what to send as chat_template_kwargs, for instance to turn thinking on for such a model.')),
};

const MODELS = h(T('настройки по id модели', 'settings by model id'),
  T('Добавляйте модель, когда сервер сообщает о ней неверно или ничего: тогда pi берёт значения по умолчанию (контекст 128 000, ответ 16 384, без размышлений).',
    'Add a model when the server reports it wrong or not at all: pi then uses its defaults (128,000 context, 16,384 reply, no thinking).'));

const LISTED = h(T('уже в выборе моделей', 'already in the model picker'), T('Поля здесь заменяют то, что о модели известно (от сервера или из сохранённых настроек), только для неё.', 'Fields here replace what is known about the model (from the server or the saved settings), for this model only.'));
const UNLISTED = h(T('новая — появится в выборе', 'new — joins the picker'), T('Такой модели ещё нет в выборе моделей: после сохранения она появится там. Удобно, когда сервер не отдаёт список или отдаёт не всё.', 'This model is not in the model picker yet: it appears there once saved. Handy when the server lists nothing or not everything.'));

/** @param listed Model ids of the provider in the model picker: what the server lists and what saved settings added. */
export function fieldHint(path: readonly string[], listed: ReadonlySet<string>): FieldHint | null {
  const [top, id, field, sub] = path;
  if (top === 'compat') return path.length === 1 ? COMPAT : path.length === 2 ? COMPAT_FIELD[id!] ?? null : null;
  if (top !== 'models') return null;
  if (path.length === 1) return MODELS;
  if (path.length === 2) {
    return listed.has(id!) ? LISTED : UNLISTED;
  }
  if (path.length === 3) return MODEL_FIELD[field!] ?? null;
  if (path.length === 4) {
    if (field === 'compat') return COMPAT_FIELD[sub!] ?? null;
    if (field === 'thinkingLevelMap') return h(T('значение серверу; null — скрыть', 'server value; null hides it'), LEVELS.long);
    if (field === 'cost' && COST_PART[sub!]) return h(COST_PART[sub!]!, MODEL_FIELD['cost']!.long);
    if (field === 'samplingParams' && SAMPLING[sub!]) return h(SAMPLING[sub!]!, MODEL_FIELD['samplingParams']!.long);
  }
  return null;
}
