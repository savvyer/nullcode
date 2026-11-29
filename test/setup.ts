/**
 * Loaded into every test process (`node --import ./test/setup.ts --test`, package.json and
 * scripts/gate.mjs) before any test file.
 *
 * git, whether a test or the app code under test runs it, reads only the repository's own config
 * and this file: never the machine's system or user config. Without this, a test sees what that
 * machine sets (Git for Windows: `core.autocrlf`, which checks files out with CRLF; a developer:
 * hooks, signing, another default branch) and passes on one machine but not on another. The app
 * code inherits it through `process.env`, as its git calls pass the environment on.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(os.tmpdir(), 'nullcode-git-config-'));
const config = path.join(dir, 'gitconfig');
writeFileSync(config, '[user]\n\tname = nullcode-test\n\temail = test@example.invalid\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n');
process.env['GIT_CONFIG_NOSYSTEM'] = '1';
process.env['GIT_CONFIG_GLOBAL'] = config;
process.env['GIT_TERMINAL_PROMPT'] = '0';
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
