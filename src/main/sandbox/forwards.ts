/**
 * Loopback ports of containers on this machine's loopback, at the same numbers, so
 * `http://localhost:5173` of a sandboxed dev server opens in the built-in browser and the user's own.
 */
import net from 'node:net';

const CONNECT_TIMEOUT_MS = 5_000;

/** `none`: nothing in the container listens there; `busy`: another program here has the port. */
export type ForwardResult = 'ok' | 'none' | 'busy';

/** A connection to `port` inside the container (src/main/sandbox/image.ts `RELAY`), or null when nothing accepts there. */
function connect(relayPort: number, port: number): Promise<net.Socket | null> {
  return new Promise((resolve) => {
    const socket = net.connect({ port: relayPort, host: '127.0.0.1', allowHalfOpen: true });
    const give = (value: net.Socket | null) => {
      clearTimeout(timer);
      socket.off('close', onClose);
      socket.off('end', onClose);
      socket.off('readable', onReadable);
      if (!value) socket.destroy();
      resolve(value);
    };
    const onClose = () => give(null);
    const onReadable = () => {
      // The relay's one byte; what follows is the server's.
      if (socket.read(1) !== null) give(socket);
    };
    const timer = setTimeout(() => give(null), CONNECT_TIMEOUT_MS);
    socket.on('error', () => {});
    socket.on('close', onClose);
    // The relay hangs up; a half-open socket does not close by itself then.
    socket.on('end', onClose);
    socket.on('readable', onReadable);
    socket.write(`${port}\n`);
  });
}

interface Forward { container: string; relayPort: number; servers: net.Server[]; ready: Promise<boolean> }

/** Resolves to false when another program has the port, and to null when this machine lacks the address (no IPv6). */
function listen(server: net.Server, port: number, host: string): Promise<boolean | null> {
  return new Promise((resolve) => {
    server.once('error', (error: NodeJS.ErrnoException) => resolve(error.code === 'EADDRNOTAVAIL' || error.code === 'EAFNOSUPPORT' ? null : false));
    server.listen({ port, host, ipv6Only: true }, () => resolve(true));
  });
}

export class Forwards {
  /** By port. */
  readonly #open = new Map<number, Forward>();

  async ensure(container: string, relayPort: number, port: number): Promise<ForwardResult> {
    const result = async (forward: Forward): Promise<ForwardResult> => (forward.container === container && (await forward.ready) ? 'ok' : 'busy');
    const open = this.#open.get(port);
    if (open?.container === container) return result(open);
    const probe = await connect(relayPort, port);
    if (!probe) return 'none';
    probe.destroy();
    const other = this.#open.get(port);
    if (other && other.container !== container) {
      const alive = await connect(other.relayPort, port);
      if (alive) alive.destroy();
      else this.#remove(port, other);
    }
    return result(this.#open.get(port) ?? this.#add(container, relayPort, port));
  }

  #add(container: string, relayPort: number, port: number): Forward {
    // Both addresses: `localhost` is either, and a program on the other one would be shown instead.
    const servers = ['127.0.0.1', '::1'].map(() => net.createServer({ allowHalfOpen: true }, (client) => {
      client.on('error', () => client.destroy());
      void connect(relayPort, port).then((inner) => {
        if (!inner) {
          // The server in the container ended: the port is the user's again.
          this.#remove(port, forward);
          client.destroy();
          return;
        }
        inner.on('error', () => inner.destroy());
        // What one side sent before it closed still reaches the other.
        inner.on('close', () => client.destroySoon());
        client.on('close', () => inner.destroySoon());
        client.pipe(inner);
        inner.pipe(client);
      });
    }));
    const ready = Promise.all([listen(servers[0]!, port, '127.0.0.1'), listen(servers[1]!, port, '::1')]).then(([v4, v6]) => {
      const listening = v4 === true && v6 !== false;
      if (!listening) this.#remove(port, forward);
      return listening;
    });
    const forward: Forward = { container, relayPort, servers, ready };
    this.#open.set(port, forward);
    return forward;
  }

  #remove(port: number, forward: Forward): void {
    for (const server of forward.servers) server.close();
    if (this.#open.get(port) === forward) this.#open.delete(port);
  }

  /** Ends the forwards of a container, or all. */
  close(container?: string): void {
    for (const [port, forward] of this.#open) if (container === undefined || forward.container === container) this.#remove(port, forward);
  }
}
