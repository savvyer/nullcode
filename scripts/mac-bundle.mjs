/**
 * What makes a copy of Electron.app nullcode's, for packages and for the development copy.
 * scripts/dev-app.mjs rebuilds its copy when this file changes, so keep packaging-only code out.
 */
import { createHash } from 'node:crypto';
import { cp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { APP_NAME as NAME } from '../src/shared/release.ts';
import { ICON_DIR } from './build.mjs';

const MACHO_64 = 0xfeedfacf;
const HEADER_SIZE = 32;
const LC_UUID = 0x1b;

/** @param {Buffer} binary A thin 64-bit Mach-O file. @returns {Buffer} Its UUID's bytes, a view into `binary`. */
export function machUuid(binary) {
  if (binary.length < HEADER_SIZE || binary.readUInt32LE(0) !== MACHO_64) throw new Error('mac-bundle: not a thin 64-bit Mach-O file');
  const count = binary.readUInt32LE(16);
  let at = HEADER_SIZE;
  for (let i = 0; i < count; i++) {
    if (binary.readUInt32LE(at) === LC_UUID) return binary.subarray(at + 8, at + 24);
    at += binary.readUInt32LE(at + 4);
  }
  throw new Error('mac-bundle: the file has no UUID');
}

/**
 * Gives an app's main executable its own UUID. macOS finds the app behind a local network request
 * by this UUID, and Electron's is the same in every Electron app: where the user has answered for
 * another one, macOS blocks ours without asking. Made from the bundle id alone, so an update stays
 * the same app to macOS. Invalidates the signature: sign afterwards.
 * @param {string} file
 * @param {string} bundleId
 */
async function setMachUuid(file, bundleId) {
  const binary = await readFile(file);
  const uuid = createHash('sha256').update(bundleId).digest().subarray(0, 16);
  // RFC 9562 version 8 (custom) and variant bits.
  uuid.writeUInt8((uuid.readUInt8(6) & 0x0f) | 0x80, 6);
  uuid.writeUInt8((uuid.readUInt8(8) & 0x3f) | 0x80, 8);
  uuid.copy(machUuid(binary));
  await writeFile(file, binary);
}

/**
 * @param {string} file
 * @param {Record<string, string>} values
 */
export async function setPlist(file, values) {
  let text = await readFile(file, 'utf8');
  for (const [key, value] of Object.entries(values)) {
    const pattern = new RegExp(`(<key>${key}</key>\\s*<string>)[^<]*(</string>)`);
    if (pattern.test(text)) text = text.replace(pattern, `$1${value}$2`);
    else {
      const end = text.lastIndexOf('</dict>');
      text = `${text.slice(0, end)}\t<key>${key}</key>\n\t<string>${value}</string>\n${text.slice(end)}`;
    }
  }
  await writeFile(file, text);
}

/**
 * What macOS shows when it asks the user. It asks in nullcode's name for the agent's commands too,
 * and without a text here it refuses most of these (or kills the command) instead of asking.
 */
const USAGE = {
  NSMicrophoneUsageDescription: 'nullcode turns your speech into text on this Mac while you record a message.',
  NSLocalNetworkUsageDescription: 'nullcode, or a command its agent runs, wants to connect to a device on your network.',
  NSAppleEventsUsageDescription: 'A command run in nullcode wants to control another app.',
  NSContactsUsageDescription: 'A command run in nullcode wants to use your contacts.',
  // macOS 14 renamed the calendar and reminder keys; older ones read the short names.
  NSCalendarsUsageDescription: 'A command run in nullcode wants to use your calendars.',
  NSCalendarsFullAccessUsageDescription: 'A command run in nullcode wants to use your calendars.',
  NSRemindersUsageDescription: 'A command run in nullcode wants to use your reminders.',
  NSRemindersFullAccessUsageDescription: 'A command run in nullcode wants to use your reminders.',
  NSPhotoLibraryUsageDescription: 'A command run in nullcode wants to use your photos.',
  NSAppleMusicUsageDescription: 'A command run in nullcode wants to use your music and media library.',
  NSSpeechRecognitionUsageDescription: 'A command run in nullcode wants to use speech recognition.',
};

/**
 * The main executable must already have its final name; sign the bundle afterwards.
 * @param {string} contents
 * @param {{ CFBundleIdentifier: string, CFBundleExecutable: string } & Record<string, string>} plist Further Info.plist keys.
 */
export async function brandMacBundle(contents, plist) {
  await rm(path.join(contents, 'Resources', 'electron.icns'), { force: true });
  await cp(path.join(ICON_DIR, 'icon.icns'), path.join(contents, 'Resources', `${NAME}.icns`));
  await setPlist(path.join(contents, 'Info.plist'), { CFBundleName: NAME, CFBundleDisplayName: NAME, CFBundleIconFile: `${NAME}.icns`, ...USAGE, ...plist });
  await setMachUuid(path.join(contents, 'MacOS', plist.CFBundleExecutable), plist.CFBundleIdentifier);
}
