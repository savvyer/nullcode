import type { AppError, AppErrorCode } from '../../shared/errors.ts';
import { T, type Tx } from '../i18n.ts';

export type ErrorAction = 'open-keys' | 'restart' | 'install-git-bash' | 'retry-models' | null;

export interface ErrorText { title: Tx; hint: Tx | null; action: ErrorAction }

/** Every code has Russian and English text (test/renderer-logic.test.ts checks both). */
export const ERROR_TEXT: Record<AppErrorCode, ErrorText> = {
  'invalid-argument': { title: T('Неверный запрос', 'Invalid request'), hint: null, action: null },
  'not-found': { title: T('Не найдено', 'Not found'), hint: null, action: null },
  'no-api-key': {
    title: T('Подключите провайдера моделей', 'Connect a model provider'),
    hint: T('Добавьте ключ своей подписки или API, чтобы модель могла отвечать.', 'Add the key of your subscription or API so the model can answer.'),
    action: 'open-keys',
  },
  'model-not-found': {
    title: T('Модель недоступна', 'The model is unavailable'),
    hint: T('pi не знает эту модель или для её провайдера нет ключа. Выберите другую модель или добавьте ключ.', 'pi does not know this model or its provider has no key. Pick another model or add a key.'),
    action: 'open-keys',
  },
  busy: { title: T('Агент занят', 'The agent is busy'), hint: T('Дождитесь конца хода и работы субагентов или остановите их (субагентов — кнопкой на их карточке).', 'Wait for the turn and the subagents to finish, or stop them (a subagent with the button on its card).'), action: null },
  'folder-missing': { title: T('Папки этой сессии больше нет', 'The folder of this session is gone'), hint: T('Чат можно читать. Чтобы продолжить его, верните папку на место; или начните новую сессию.', 'You can read the chat. To go on with it, put the folder back; or start a new session.'), action: null },
  'pi-exited': { title: T('Процесс pi завершился', 'The pi process exited'), hint: T('История сессии сохранена. Перезапустите pi, чтобы продолжить.', 'The session history is saved. Restart pi to continue.'), action: 'restart' },
  'pi-start-failed': { title: T('Не удалось запустить pi', 'pi failed to start'), hint: null, action: 'restart' },
  'pi-error': { title: T('Ошибка pi', 'pi error'), hint: null, action: null },
  'provider-error': { title: T('Модель не ответила', 'The model did not answer'), hint: T('Провайдер вернул ошибку, или связь с ним оборвалась. Отправьте сообщение ещё раз или выберите другую модель.', 'The provider returned an error or the connection broke. Send the message again or pick another model.'), action: null },
  'provider-auth': { title: T('Провайдер не принял ключ', 'The provider refused the key'), hint: T('Проверьте ключ: возможно, он отозван, введён с ошибкой или не даёт доступа к этой модели.', 'Check the key: it may be revoked, mistyped or without access to this model.'), action: 'open-keys' },
  timeout: { title: T('pi не ответил вовремя', 'pi did not answer in time'), hint: T('Попробуйте ещё раз; если не поможет — перезапустите pi.', 'Try again; if it persists, restart pi.'), action: 'restart' },
  'git-bash-missing': {
    title: T('Нужен Git Bash', 'Git Bash is required'),
    hint: T('В Windows агент выполняет команды через Git Bash из Git for Windows. Установите его и перезапустите приложение.', 'On Windows the agent runs commands through Git Bash from Git for Windows. Install it and restart the app.'),
    action: 'install-git-bash',
  },
  'worktree-failed': { title: T('Не удалось создать worktree', 'Could not create the worktree'), hint: T('git не смог создать копию репозитория (подробности — в сообщении ошибки). Снимите флажок Worktree, чтобы работать в папке проекта.', 'git could not create the copy of the repository (see the error message). Clear the Worktree checkbox to work in the project folder.'), action: null },
  'docker-unavailable': { title: T('Нужен запущенный Docker', 'Docker must be running'), hint: T('Сессии в песочнице работают в контейнере Docker. Установите Docker Desktop, OrbStack или Docker Engine и запустите его.', 'Sandboxed sessions run in a Docker container. Install Docker Desktop, OrbStack or Docker Engine and start it.'), action: null },
  'sandbox-failed': { title: T('Не удалось запустить песочницу', 'Could not start the sandbox'), hint: null, action: null },
  'sandbox-moved': { title: T('Git-данные проекта указывают на другие папки', 'The project\'s git data names other folders'), hint: T('Если репозиторий перенесли вы, разрешите новые папки: значок Sandbox в чате этого проекта → «Сбросить песочницу». Если нет, это мог сделать агент: проверьте .git проекта.', 'If you moved the repository, allow the new folders: the Sandbox mark in a chat of this project → "Reset the sandbox". If not, an agent may have done it: check the project\'s .git.'), action: null },
  'github-login': { title: T('Нет входа в GitHub', 'Not logged in to GitHub'), hint: T('Установите GitHub CLI и войдите: gh auth login.', 'Install the GitHub CLI and log in: gh auth login.'), action: null },
  'tool-missing': { title: T('Нет встроенных файлов', 'Bundled files are missing'), hint: T('Сборка без встроенных утилит или модели речи: выполните pnpm fetch-tools.', 'The build lacks the bundled tools or the speech model: run pnpm fetch-tools.'), action: null },
  'too-large': { title: T('Файл слишком большой', 'The file is too large'), hint: null, action: null },
  'unsupported-file': { title: T('Этот файл нельзя приложить', 'This file cannot be attached'), hint: T('Подходят текстовые файлы и изображения PNG, JPEG, GIF, WebP.', 'Text files and PNG, JPEG, GIF, WebP images work.'), action: null },
  'outside-project': { title: T('Путь вне папки проекта', 'The path is outside the project'), hint: null, action: null },
  'encryption-unavailable': {
    title: T('Системное хранилище секретов недоступно', 'The OS secret store is unavailable'),
    hint: T('Ключ нельзя сохранить в зашифрованном виде. В Linux установите GNOME Keyring или KWallet.', 'The key cannot be saved encrypted. On Linux install GNOME Keyring or KWallet.'),
    action: null,
  },
  network: {
    title: T('Список моделей не обновился', 'The model list was not updated'),
    hint: T('Нет связи с opencode.ai. Используется сохранённый или встроенный список.', 'opencode.ai is unreachable. The saved or built-in list is used.'),
    action: 'retry-models',
  },
  conflict: { title: T('Файл изменился после правки', 'The file changed after the edit'), hint: T('Откат перезапишет эти изменения.', 'Reverting overwrites those changes.'), action: null },
  cancelled: { title: T('Отменено', 'Cancelled'), hint: null, action: null },
  internal: { title: T('Внутренняя ошибка', 'Internal error'), hint: null, action: null },
};

export function errorText(error: AppError): ErrorText {
  return ERROR_TEXT[error.code] ?? ERROR_TEXT.internal;
}

/** What a refused number or program path of Settings must be; null when the error is about something else. */
export function refusedValue({ code, detail }: AppError): Tx | null {
  if (code !== 'invalid-argument') return null;
  if (detail?.['max'] === undefined) return T('нужен полный путь к исполняемому файлу или пустое поле. Осталось прежнее значение.', 'enter the full path of an executable file, or leave it empty. The old value is kept.');
  const { min, max } = detail;
  const n = (v: unknown, language: string) => Number(v).toLocaleString(language);
  return T(`нужно целое число от ${n(min, 'ru')} до ${n(max, 'ru')}. Осталось прежнее значение.`, `enter a whole number from ${n(min, 'en')} to ${n(max, 'en')}. The old value is kept.`);
}

/** Whether the raw English message adds information beyond the localized title (shown small). */
export function showsDetail(error: AppError): boolean {
  return !['no-api-key', 'git-bash-missing', 'busy', 'cancelled', 'encryption-unavailable'].includes(error.code) && error.message.trim().length > 0;
}
