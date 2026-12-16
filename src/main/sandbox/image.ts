/** The containers' image, built on the user's machine so its user matches theirs. */
import { createHash } from 'node:crypto';

/** The agent's user in the image. The container's main process is root's, so the agent does not end it with its own (`pkill -f node`). */
export const AGENT_USER = 'agent';

/** pi's agent dir in a container: its own copy of `CONFIG_MOUNT`, which the launcher makes. */
export const AGENT_DIR = '/home/agent/.nullcode/pi';

/** The host's pi configuration for the sandbox, read-only. */
export const CONFIG_MOUNT = '/opt/nullcode-pi';

/**
 * What the user may have put into the agent dir. The rest stays out: pi keeps credentials there too.
 * A pattern for JavaScript and for the container's `find`, case-insensitive.
 */
export const USER_FILES = '((AGENTS(\\.override)?|CLAUDE|SYSTEM|APPEND_SYSTEM)\\.md|skills|prompts)';

/** The port `RELAY` listens on inside a container. */
export const RELAY_PORT = 3999;

/**
 * The container's main process. A connection names a loopback port in its first line; the relay
 * answers with one byte once that port accepted, and passes bytes both ways. So one published port
 * reaches every server the agent starts, whatever ports they choose later.
 */
export const RELAY = `
const net = process.getBuiltinModule('node:net');
net.createServer({ allowHalfOpen: true }, (client) => {
  client.on('error', () => client.destroy());
  let head = Buffer.alloc(0);
  const onData = (chunk) => {
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf(10);
    if (end < 0) { if (head.length > 16) client.destroy(); return; }
    client.off('data', onData);
    client.pause();
    const port = Number(head.subarray(0, end).toString());
    if (!(port > 0 && port < 65536)) return client.destroy();
    const server = net.connect({ port, host: 'localhost', allowHalfOpen: true }, () => {
      client.write(Buffer.from([1]));
      server.write(head.subarray(end + 1));
      client.pipe(server);
      server.pipe(client);
    });
    server.on('error', () => client.destroy());
    server.on('close', () => client.destroySoon());
    client.on('close', () => server.destroySoon());
  };
  client.on('data', onData);
}).listen(${RELAY_PORT}, '0.0.0.0');
`;

/**
 * The agent's user has the host user's ids: on Linux files it makes in the project belong to them.
 * It installs packages with sudo. A large file LFS cannot fetch (no login in the container) stays a
 * pointer instead of failing the worktree.
 * @param node Node's version: the app's own, which pi is tested with.
 */
export function dockerfile(node: string, uid: number, gid: number): string {
  return `FROM node:${node}-bookworm-slim
RUN apt-get update \\
  && apt-get install -y --no-install-recommends ca-certificates curl fd-find gh git git-lfs less openssh-client procps python3 ripgrep sudo unzip xz-utils \\
  && rm -rf /var/lib/apt/lists/* \\
  && git lfs install --system --skip-repo \\
  && git config --system lfs.skipdownloaderrors true
RUN userdel -r node \\
  && (getent group ${gid} || groupadd -g ${gid} agent) \\
  && useradd -o -l -m -u ${uid} -g ${gid} -s /bin/bash agent \\
  && echo 'agent ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/agent \\
  && chmod 0440 /etc/sudoers.d/agent
ENV LANG=C.UTF-8 PATH=/home/agent/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin NPM_CONFIG_PREFIX=/home/agent/.local
USER agent
RUN mkdir -p /home/agent/.local/bin
WORKDIR /home/agent
`;
}

/** Named by content, so a changed Dockerfile or user is another image. */
export function imageName(file: string): string {
  return `nullcode-sandbox:${createHash('sha256').update(file).digest('hex').slice(0, 12)}`;
}
