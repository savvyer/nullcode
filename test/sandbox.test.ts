/**
 * Sandboxed sessions. The first tests need no Docker: pi runs on the host and only its place is the
 * sandbox's. Those in a real container run where Docker runs Linux containers, and build the image.
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { llamaLister } from '../src/main/catalog/llama.ts';
import { isPathInside } from '../src/main/fs-util.ts';
import { appResources, dataPaths } from '../src/main/paths.ts';
import { Docker, findTool } from '../src/main/sandbox/docker.ts';
import { Forwards } from '../src/main/sandbox/forwards.ts';
import { guestPath, hostPath } from '../src/main/sandbox/guest-path.ts';
import { containerLauncher } from '../src/main/sandbox/launcher.ts';
import { Places, projectFolders, sandboxName, type SandboxGit } from '../src/main/sandbox/places.ts';
import { mountArgs, SandboxService } from '../src/main/sandbox/service.ts';
import { git } from '../src/main/worktrees.ts';
import { ADDED_PROVIDERS_FILE, LLAMA_CPP } from '../src/shared/api.ts';
import { AppFailure } from '../src/shared/errors.ts';
import { messageText } from '../src/shared/pi-types.ts';
import { hostUrls, loopbackPort } from '../src/shared/sandbox.ts';
import { fakeModelsJson, startFakeOpenAI, type FakeServer } from './helpers/fake-openai.ts';
import { freePort } from './helpers/free-port.ts';
import { gitSync, makeRepo } from './helpers/git.ts';
import { nodeLauncher, startHarness, type Harness } from './helpers/harness.ts';
import { tempDir } from './helpers/temp.ts';
import { until } from './helpers/until.ts';

let harness: Harness;
let inDocker: Harness | null = null;
let containers: SandboxService | null = null;
let server: FakeServer;
// Registered before `tempDir`, whose removal is also an `after` hook (see test/subagents.test.ts).
after(async () => {
  await harness?.close();
  if (inDocker) {
    await inDocker.close();
    for (const place of inDocker.places.all()) if (place.sandbox) await containers!.reset(place.sandbox);
  }
  await server?.close();
});
const tmp = await realpath(await tempDir('nullcode-sandbox-'));
const docker = new Docker(process.env);
const noDocker = (await docker.status()) === 'ready' ? false : 'Docker with Linux containers is not running';
/** What the model's last tool call answered, by session prompt. */
const answers: string[] = [];
const requests: Array<{ system: string; prompt: string }> = [];
let failPrepare: AppFailure | null = null;
/** Holds the fake container's preparation, as building the image does. */
let slowPrepare: Promise<void> | null = null;

before(async () => {
  server = await startFakeOpenAI((req, out) => {
    const last = req.messages.at(-1);
    const prompt = messageText(req.messages.findLast((m) => m.role === 'user')?.content);
    requests.push({ system: req.system, prompt });
    if (last?.role === 'user' && prompt.startsWith('RUN ')) return void out.call('bash', { command: prompt.slice(4) });
    if (last?.role === 'tool') answers.push(messageText(last.content));
    out.text('ok');
  });
  harness = await startHarness({
    root: path.join(tmp, 'a'),
    modelsJson: fakeModelsJson(server.url),
    apiKey: () => 'test-key',
    launch: (options) => nodeLauncher(process.execPath)(options.container ? { ...options, env: { PATH: process.env['PATH'] ?? '', HOME: tmp, ...options.env } } : options),
    sandbox: ({ resources }) => ({
      prepare: async (place) => {
        if (failPrepare) throw failPrepare;
        await slowPrepare;
        await writeFile(path.join(place.agentDir, 'models.json'), fakeModelsJson(server.url));
        return { container: 'fake', entry: resources.piEntry, piPackage: resources.piPackage, agentDir: place.agentDir, reach: (text) => text };
      },
      reset: async () => {},
      githubToken: async () => 'gh-token',
    }),
  });
  await harness.settings.update({ defaultModel: 'opencode-go/nc-test', defaultEffort: 'off' });
});

async function turn(h: Harness, sessionId: string, text: string, move: { worktree?: boolean; sandbox?: boolean } = {}): Promise<void> {
  const from = requests.length;
  await h.service.prompt(sessionId, text, [], move);
  await until(() => requests.length > from && h.service.status(sessionId) === 'idle', `the turn "${text}"`);
}

test('paths on Windows, names, mounts and addresses', () => {
  assert.equal(guestPath('C:\\Users\\me\\my app', 'win32'), '/c/Users/me/my app');
  assert.equal(guestPath('D:\\', 'win32'), '/d/');
  assert.equal(hostPath('/c/Users/me/my app', 'win32'), 'C:\\Users\\me\\my app');
  assert.equal(hostPath('/home/agent/x', 'win32'), '/home/agent/x');
  assert.equal(guestPath('/Users/me/app', 'darwin'), '/Users/me/app');
  assert.match(sandboxName(path.join(tmp, 'Мой App!')), /^app-[0-9a-f]{10}$/);
  assert.notEqual(sandboxName(path.join(tmp, 'x', 'app')), sandboxName(path.join(tmp, 'y', 'app')));
  assert.deepEqual(mountArgs([{ src: '/a,b "c"', dst: '/a b' }, { src: '/r', dst: '/o', readonly: true }]), ['--mount', 'type=bind,"src=/a,b ""c""",dst=/a b', '--mount', 'type=bind,src=/r,dst=/o,readonly']);

  assert.equal(hostUrls('{"baseUrl":"http://127.0.0.1:8080/v1","b":"https://localhost","c":"http://[::1]:1/","d":"http://localhost.example.com/"}'), '{"baseUrl":"http://host.docker.internal:8080/v1","b":"https://host.docker.internal","c":"http://host.docker.internal:1/","d":"http://localhost.example.com/"}');
  assert.deepEqual(['http://localhost:5173/x', 'ws://127.0.0.1:81', 'https://app.localhost/', 'http://example.com:80/', 'file:///x', 'nope'].map(loopbackPort), [5173, 81, 443, null, null, null]);
  assert.equal(findTool('definitely-not-a-program', process.env), null);
});

test('a container gets the whole repository of a project, never the home folder', async () => {
  const repo = await makeRepo(path.join(tmp, 'mono'));
  assert.deepEqual(await projectFolders(path.join(repo, 'sub'), []), [repo]);
  gitSync(repo, 'worktree', 'add', '-q', '-b', 'linked', path.join(tmp, 'linked'));
  assert.deepEqual(await projectFolders(path.join(tmp, 'linked'), []), [path.join(tmp, 'linked'), path.join(repo, '.git')]);
  // A repository around the home folder or the app's data is not mounted.
  assert.deepEqual(await projectFolders(path.join(repo, 'sub'), [path.join(tmp, 'home'), path.join(repo, 'data')]), [path.join(repo, 'sub')]);
  await assert.rejects(projectFolders(repo, [path.join(repo, 'data')]), /would see all of it/);
});

const onHost: SandboxGit = (_place, cwd, args) => git(cwd, args);

test('what an agent writes into its sandbox does not choose the folders of the next container', async () => {
  const root = path.join(tmp, 'pinned');
  const paths = dataPaths(path.join(root, 'userData'));
  await mkdir(paths.agentDir, { recursive: true });
  const piPackage = path.join(root, 'package');
  await mkdir(piPackage);
  await writeFile(path.join(piPackage, 'x.js'), '');
  const repo = await makeRepo(path.join(root, 'repo'));
  const outside = path.join(root, 'outside');
  await mkdir(outside);

  let created: string[] = [];
  let stopped = '';
  const fake = {
    status: async () => (stopped ? 'stopped' : 'ready'),
    isNative: async () => true,
    run: async () => ({ code: 1, stdout: '', stderr: stopped || 'no such container' }),
    must: async (args: string[]) => { if (args[1] === 'create') created = args; return ''; },
  } as unknown as Docker;
  const { piPackageDir } = appResources({ outDir: root, resourcesDir: root });
  const service = () => new SandboxService({ docker: fake, host: { on: () => {}, processes: [] } as unknown as Harness['host'], paths, resources: { piPackageDir, piPackage } });
  const mounts = () => created.flatMap((arg, i) => (created[i - 1] === '--mount' ? [arg] : []));

  const place = await new Places(paths, onHost).sandboxOf(repo);
  let sandboxes = service();
  await sandboxes.prepare(place);
  const first = mounts();
  assert.equal(first.length, 5);
  for (const folder of [repo, place.sessionsDir, place.worktrees.dir]) assert.ok(first.some((m) => m.includes(`src=${folder},`) && !m.includes('readonly')), folder);
  for (const folder of [place.agentDir, paths.sandboxRuntimeDir]) assert.ok(first.some((m) => m.includes(`src=${folder},`) && m.endsWith(',readonly')), folder);
  assert.ok(!first.some((m) => m.includes(`src=${place.sandbox!.root},`)), 'the sandbox\'s own record is out of its sight');

  // Its container runs, though the image of this name is not there (an app update changed it).
  await assert.rejects(sandboxes.git(place, repo, ['status']), (error) => !(error instanceof AppFailure));
  await assert.rejects(service().git(place, repo, ['status']), /image of the sandbox is not built/);
  // Docker stopped under a running container: not git's own refusal, after which a worktree's record would go.
  for (stopped of ['failed to connect to the docker API at unix:///x', 'Cannot connect to the Docker daemon at unix:///x', 'Error response from daemon: container x is not running']) {
    await sandboxes.git(place, repo, ['status']).then(() => assert.fail(), (error) => assert.equal(error.error?.code, 'docker-unavailable', stopped));
    stopped = '';
    await sandboxes.prepare(place);
  }

  // The same after the app starts again: the folders are recorded.
  gitSync(repo, 'config', 'core.worktree', outside);
  const again = new Places(paths, onHost).of(place.sessionsDir);
  assert.deepEqual(again.sandbox!.folders, [repo]);
  sandboxes = service();
  created = [];
  await assert.rejects(sandboxes.prepare(again), (error) => error instanceof AppFailure && error.error.code === 'sandbox-moved' && error.message.includes(outside));
  assert.deepEqual(created, []);
  // The user allows what the refusal named, whatever git says by then.
  await sandboxes.reset(again.sandbox!);
  assert.deepEqual(again.sandbox!.folders, [outside, path.join(repo, '.git')]);
  gitSync(repo, 'config', '--unset', 'core.worktree');
  await assert.rejects(sandboxes.prepare(again), /now names/);

  // A folder another sandbox replaced with a link.
  const inner = path.join(root, 'inner');
  await mkdir(inner);
  const linked = await new Places(paths, onHost).sandboxOf(inner);
  await rename(inner, `${inner}-old`);
  await symlink(outside, inner, 'junction');
  await assert.rejects(sandboxes.prepare(linked), /is now a link/);

  // A record under another sandbox's name.
  await writeFile(path.join(place.sandbox!.root, 'sandbox.json'), JSON.stringify({ project: outside }));
  assert.equal(new Places(paths, onHost).of(place.sessionsDir).sandbox, null);
});

test('worktree records of a sandbox reach only the project\'s own nullcode branches, and wait for Docker', async () => {
  const root = path.join(tmp, 'records');
  const paths = dataPaths(path.join(root, 'userData'));
  const repo = await makeRepo(path.join(root, 'repo'));
  const other = await makeRepo(path.join(root, 'other'));
  gitSync(other, 'branch', 'nullcode/b');
  let down = false;
  const ran: string[] = [];
  const inContainer: SandboxGit = async (_place, cwd, args) => {
    if (down) throw new AppFailure('docker-unavailable', 'Docker is not running');
    ran.push(cwd);
    return git(cwd, args);
  };
  const place = await new Places(paths, inContainer).sandboxOf(repo);
  const { dir } = place.worktrees;
  await writeFile(path.join(dir, 'a.worktree'), JSON.stringify({ repo, branch: 'main' }));
  await writeFile(path.join(dir, 'b.worktree'), JSON.stringify({ repo: other, branch: 'nullcode/b' }));
  assert.deepEqual(new Places(paths, inContainer).allWorktrees(), []);

  const cwd = await place.worktrees.add(repo, repo, 'mine-a1b2c3', 'main');
  // Its git data now names another repository: git must not be led there.
  // Removed first: git for Windows hides the file, and a hidden file cannot be overwritten.
  await rm(path.join(cwd, '.git'));
  await writeFile(path.join(cwd, '.git'), `gitdir: ${path.join(other, '.git')}\n`);
  const later = new Places(paths, inContainer);
  const [ref] = later.allWorktrees();
  assert.equal(ref?.branch, 'nullcode/mine-a1b2c3');
  down = true;
  await later.removeWorktree(ref!);
  assert.equal(existsSync(cwd), false);
  assert.equal(later.allWorktrees().length, 1, 'the record stays for the next start');
  down = false;
  await later.removeWorktree(ref!);
  assert.deepEqual(later.allWorktrees(), []);
  assert.equal(gitSync(repo, 'branch', '--list', 'nullcode/*'), '');
  assert.match(gitSync(other, 'branch', '--list', 'nullcode/*'), /nullcode\/b/);
  assert.ok(ran.every((where) => where === repo));
});

test('a forward takes both loopback addresses, and gives the port back once the container\'s server ends', async () => {
  /** Stands in for a container's relay (src/main/sandbox/image.ts) with one server behind it. */
  const container = async (name: string) => {
    const state = { name, alive: true, port: 0, close: () => relay.close() };
    const relay = net.createServer((socket) => {
      socket.once('data', () => {
        if (!state.alive) return socket.destroy();
        socket.write(Buffer.from([1]));
        socket.write(`hello from ${name}`);
      });
      socket.on('error', () => {});
    }).listen(0, '127.0.0.1');
    await once(relay, 'listening');
    state.port = (relay.address() as net.AddressInfo).port;
    return state;
  };
  const a = await container('a');
  const b = await container('b');
  const port = await freePort();
  const forwards = new Forwards();
  assert.deepEqual(await Promise.all([forwards.ensure('a', a.port, port), forwards.ensure('a', a.port, port)]), ['ok', 'ok']);
  assert.equal(await forwards.ensure('b', b.port, port), 'busy');
  const read = async (host: string) => {
    const socket = net.connect(port, host);
    const [data] = await Promise.race([once(socket, 'data'), once(socket, 'close')]);
    socket.destroy();
    return String(data);
  };
  assert.equal(await read('127.0.0.1'), 'hello from a');
  const interfaces = os.networkInterfaces();
  if (Object.values(interfaces).some((list) => list?.some((a) => a.address === '::1'))) {
    assert.equal(await read('::1'), 'hello from a');
    const taken = net.createServer().listen(0, '::1');
    await once(taken, 'listening');
    assert.equal(await forwards.ensure('a', a.port, (taken.address() as net.AddressInfo).port), 'busy');
    taken.close();
  }
  a.alive = false;
  assert.equal(await forwards.ensure('b', b.port, port), 'ok', 'another sandbox gets the port once its owner\'s server ended');
  assert.equal(await read('127.0.0.1'), 'hello from b');
  b.alive = false;
  assert.ok(!(await read('127.0.0.1')).startsWith('hello'));
  const own = net.createServer().listen(port, '127.0.0.1');
  await once(own, 'listening');
  own.close();
  forwards.close();
  a.close();
  b.close();
});

test('the first prompt moves a session into its project\'s sandbox; forks and restarts stay there', { skip: process.platform === 'win32' && 'pi runs on the host here, with a container\'s paths' }, async () => {
  const repo = await makeRepo(path.join(tmp, 'project'));
  const { sessionId } = await harness.service.create(repo);
  const summary = () => harness.service.list().find((s) => s.id === sessionId)!;
  assert.equal(summary().sandbox, false);

  failPrepare = new AppFailure('docker-unavailable', 'no Docker');
  await assert.rejects(harness.service.prompt(sessionId, 'hi', [], { sandbox: true, worktree: true }), /no Docker/);
  assert.deepEqual([summary().sandbox, summary().worktree], [false, null], 'without Docker the session stays where it was');
  failPrepare = null;

  await turn(harness, sessionId, 'Fix it', { sandbox: true, worktree: true });
  await harness.index.refresh();
  const place = harness.places.all().find((p) => p.sandbox?.project === repo)!;
  assert.ok(place, 'the project has a sandbox');
  const saved = harness.index.get(sessionId)!;
  assert.equal(path.dirname(saved.file), place.sessionsDir);
  assert.equal(path.dirname(saved.worktree!.root), place.worktrees.dir);
  assert.deepEqual([summary().sandbox, summary().project], [true, repo]);
  const proc = harness.service.processOf(sessionId)!;
  assert.equal(proc.options.container, 'fake');
  assert.equal(proc.options.env['HOME'], undefined, 'nothing of the host\'s environment');
  assert.equal(proc.options.env['PI_CODING_AGENT_DIR'], place.agentDir);
  assert.equal(proc.options.env['GH_TOKEN'], undefined, 'no GitHub token unless allowed');

  const { entries } = await harness.service.entries(sessionId);
  const fork = await harness.service.fork(sessionId, entries.findLast((e) => e.type === 'message')!.id);
  await turn(harness, fork.sessionId, 'in the fork');
  assert.equal(harness.service.sandboxOf(fork.sessionId), place.sandbox);

  await harness.settings.updateAgent({ sandboxGithub: true });
  await until(() => harness.service.processOf(fork.sessionId)?.options.env['GH_TOKEN'] === 'gh-token', 'the restart with the token');
  await harness.settings.updateAgent({ sandboxGithub: false });

  // A session on the host in the same project is untouched, and a new app finds both.
  const host = await harness.service.create(repo);
  await turn(harness, host.sessionId, 'on the host');
  assert.equal(harness.service.sandboxOf(host.sessionId), null);
  assert.equal(new Places(harness.paths, onHost).all().filter((p) => p.sandbox?.project === repo).length, 1);

  await harness.service.resetSandbox(fork.sessionId);
  assert.equal(harness.service.status(fork.sessionId), 'stopped');
  await harness.service.delete([sessionId, fork.sessionId]);
  assert.ok(!existsSync(saved.file) && !existsSync(saved.worktree!.root), 'deleting removes the files and the worktree in the sandbox');
  assert.equal(harness.service.status(host.sessionId), 'idle');
});

test('a session survives a settings change while its sandbox is prepared, and leaves a host worktree behind', { skip: process.platform === 'win32' && 'pi runs on the host here, with a container\'s paths' }, async () => {
  const repo = await makeRepo(path.join(tmp, 'slow-project'));
  const { sessionId } = await harness.service.create(repo);
  // The first prompt makes the worktree, then fails: nothing is saved.
  await assert.rejects(harness.service.prompt(sessionId, 'x', [{ kind: 'upload', token: 'gone' }], { worktree: true }), /expired/);
  const left = harness.service.list().find((s) => s.id === sessionId)!.worktree!;
  assert.ok(existsSync(left.root));

  let prepared = () => {};
  slowPrepare = new Promise((resolve) => { prepared = resolve; });
  const prompted = turn(harness, sessionId, 'hi', { sandbox: true });
  await harness.settings.updateAgent({ maxRetries: 2 });
  await new Promise((resolve) => setTimeout(resolve, 200));
  prepared();
  slowPrepare = null;
  await prompted;
  await harness.index.refresh();
  const { sandbox, worktree } = harness.index.get(sessionId)!;
  assert.ok(sandbox && worktree && isPathInside(harness.service.sandboxOf(sessionId)!.root, worktree.root));
  assert.ok(!existsSync(left.root), 'the unused worktree is gone');
  const { agentDir } = harness.places.all().find((p) => p.sandbox === harness.service.sandboxOf(sessionId))!;
  assert.equal(JSON.parse(await readFile(path.join(agentDir, 'settings.json'), 'utf8')).retry.maxRetries, 2);
  await harness.settings.updateAgent({ maxRetries: 3 });
});

test('in a container: pi works, the host is out of sight, packages stay, ports and the host\'s servers are reachable', { skip: noDocker, timeout: 15 * 60_000 }, async () => {
  inDocker = await startHarness({
    root: path.join(tmp, 'b'),
    modelsJson: fakeModelsJson(server.url),
    apiKey: () => 'test-key',
    launch: (options) => (options.container ? containerLauncher(docker) : nodeLauncher(process.execPath))(options),
    sandbox: ({ host, paths, resources }) => {
      containers = new SandboxService({ docker, host, paths, resources });
      return containers;
    },
  });
  const h = inDocker;
  await h.settings.update({ defaultModel: 'opencode-go/nc-test', defaultEffort: 'off' });
  const repo = await makeRepo(path.join(tmp, 'docker-project'));
  const secret = path.join(tmp, 'secret.txt');
  await writeFile(secret, 'SECRET');
  await writeFile(path.join(h.paths.sessionsDir, 'other.jsonl'), 'OTHER CHAT');
  await mkdir(path.join(h.paths.agentDir, 'skills', 'app-skill'), { recursive: true });
  await writeFile(path.join(h.paths.agentDir, 'skills', 'app-skill', 'SKILL.md'), '---\nname: app-skill\ndescription: A test skill\n---\n');
  await writeFile(path.join(h.paths.agentDir, 'AGENTS.md'), 'IN-APP');
  const { sessionId } = await h.service.create(repo);
  const run = async (command: string, move = {}) => {
    await turn(h, sessionId, `RUN ${command}`, move);
    return answers.at(-1)!;
  };

  const first = await run('uname -s; id -u; pwd; cat /proc/self/status | grep Umask; env | grep -c -E "test-key|OPENCODE" ; true', { sandbox: true, worktree: true });
  const { system } = requests.at(-1)!;
  assert.ok(system.includes('IN-APP') && system.includes('app-skill'), 'what the user put into the app\'s pi folder');
  await h.index.refresh();
  const { cwd, worktree } = h.index.get(sessionId)!;
  assert.match(first, /^Linux$/m);
  assert.match(first, /Umask:\s+0022/);
  assert.match(first, /^0$/m, 'the key is not in the environment of commands');
  assert.ok(first.includes(guestPath(cwd)), first);
  if (process.platform !== 'win32') assert.match(first, new RegExp(`^${os.userInfo().uid}$`, 'm'));

  const seen = await run(`cat ${guestPath(secret)} ${guestPath(h.paths.sessionsDir)}/other.jsonl ${guestPath(h.paths.appSettingsFile)} 2>&1; ls /Users /home; touch /opt/nullcode/x 2>&1`);
  assert.ok(!/SECRET|OTHER CHAT/.test(seen) && seen.includes('Read-only file system'), seen);

  const committed = await run('echo from-vm > made.txt && git add . && git commit -qm "from the container" && git log --format=%s -1; gh --version; rg --version; sudo -n true && echo SUDO');
  assert.match(committed, /from the container[\s\S]*gh version[\s\S]*ripgrep[\s\S]*SUDO/);
  assert.equal(gitSync(repo, 'log', '--format=%s', '-1', worktree!.branch), 'from the container');
  const made = await stat(path.join(cwd, 'made.txt'));
  if (process.platform !== 'win32') assert.deepEqual([made.uid, made.mode & 0o777], [os.userInfo().uid, 0o644]);

  assert.match(await run('pkill -f "[n]ode"; sleep 1; echo alive'), /alive/, 'ending its own servers leaves the container running');

  // The app's git for this project runs in the container, with the hooks the agent left there.
  const marker = path.join(repo, 'hook-ran');
  await run(`printf '#!/bin/sh\\nuname -s > "${guestPath(marker)}"\\n' > "${guestPath(repo)}/.git/hooks/post-checkout"; chmod +x "${guestPath(repo)}/.git/hooks/post-checkout"`);
  const hooked = await h.service.create(repo);
  await turn(h, hooked.sessionId, 'hi', { sandbox: true, worktree: true });
  assert.equal((await readFile(marker, 'utf8')).trim(), 'Linux');
  await rm(path.join(repo, '.git', 'hooks', 'post-checkout'));
  await h.index.refresh();
  const second = h.index.get(hooked.sessionId)!.worktree!;
  await h.service.delete([hooked.sessionId]);
  assert.ok(!existsSync(second.root));
  assert.equal(gitSync(repo, 'branch', '--list', second.branch), '');

  const hidden = await run(`cat "${guestPath(h.service.sandboxOf(sessionId)!.root)}/sandbox.json" 2>&1; touch /opt/nullcode-pi/x 2>&1; ls -A ~/.nullcode/pi`);
  assert.match(hidden, /No such file[\s\S]*Read-only file system/);
  assert.ok(hidden.includes('skills') && !hidden.includes('.new.'), hidden);

  // A server in the container, on this machine's port of the same number.
  const free = await freePort();
  const sandbox = h.service.sandboxOf(sessionId)!;
  // With the host's network there is nothing to forward.
  const native = await docker.isNative();
  assert.equal(await containers!.forward(sandbox, `http://localhost:${free}/`), native ? null : 'none');
  await run(`(setsid node -e 'require("http").createServer((q,r)=>r.end("HELLO "+q.url+" "+"x".repeat(300000))).listen(${free},"127.0.0.1")' >/dev/null 2>&1 &) ; sleep 1; echo started`);
  assert.equal(await containers!.forward(sandbox, `http://localhost:${free}/a`), native ? null : 'ok');
  const pages = await Promise.all(Array.from({ length: 8 }, (_, i) => fetch(`http://127.0.0.1:${free}/${i}`).then((r) => r.text())));
  pages.forEach((page, i) => assert.ok(page.startsWith(`HELLO /${i} `) && page.length > 300_000));
  if (!native) {
    const taken = net.createServer().listen(0, '127.0.0.1');
    await once(taken, 'listening');
    const busy = (taken.address() as net.AddressInfo).port;
    await run(`(setsid node -e 'require("http").createServer((q,r)=>r.end("x")).listen(${busy},"127.0.0.1")' >/dev/null 2>&1 &) ; sleep 1; echo started`);
    assert.equal(await containers!.forward(sandbox, `http://localhost:${busy}/`), 'busy');
    taken.close();
  }

  // What was installed outlives the container's stop, and a reset drops it.
  await run('echo tool > ~/.local/bin/mine');
  const name = containers!.container(sandbox);
  await h.service.close(sessionId);
  await docker.must(['container', 'stop', '-t', '1', name]);
  assert.match(await run('cat ~/.local/bin/mine'), /^tool/);
  await h.service.resetSandbox(sessionId);
  assert.match(await run('cat ~/.local/bin/mine 2>&1; git log --format=%s -1'), /No such file[\s\S]*from the container/);

  // llama.cpp on the host's loopback: pi knows its models only from the list the app had it fetch.
  const router = server.url.replace(/\/v1$/, '');
  const { piEntry, piPackage } = appResources({ outDir: path.join(tmp, 'b', 'out'), resourcesDir: tmp });
  const list = llamaLister({ launch: nodeLauncher(process.execPath), piEntry, piPackage, env: { base: { PATH: process.env['PATH'] ?? '', HOME: tmp }, agentDir: h.paths.agentDir, sessionsDir: h.paths.sessionsDir, worktreesDir: h.paths.worktreesDir, platform: process.platform } });
  assert.equal((await list(router, null)).length, 1);
  await writeFile(path.join(h.paths.agentDir, ADDED_PROVIDERS_FILE), JSON.stringify({ [LLAMA_CPP]: { baseUrl: router } }));
  const local = await h.service.create(repo, { model: `${LLAMA_CPP}/qwen`, effort: 'low' });
  const asked = server.requests.length;
  await turn(h, local.sessionId, 'hi', { sandbox: true });
  assert.equal(server.requests[asked]?.model, 'qwen');
  assert.equal(h.service.sandboxOf(local.sessionId), sandbox);

  // Without a folder: the same container for all such sessions.
  const loose = await h.service.createNoFolder();
  await turn(h, loose.sessionId, 'RUN pwd', { sandbox: true });
  assert.ok(answers.at(-1)!.includes(guestPath(h.paths.noFolderDir)), answers.at(-1));
  assert.ok(!(await docker.must(['container', 'inspect', '--format', '{{json .Config.Env}}', name])).includes('test-key'));
  assert.ok((await readFile(h.index.get(sessionId)!.file, 'utf8')).includes('from the container'));
});
