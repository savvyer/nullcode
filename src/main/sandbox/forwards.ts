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
    socket.on('readable', onReadable);
    socket.write(`${port}\n`);
  });
}

export class Forwards {
  /** By port. */
  readonly #open = new Map<number, { container: string; server: net.Server }>();

  async ensure(container: string, relayPort: number, port: number): Promise<ForwardResult> {
    if (this.#open.get(port)?.container === container) return 'ok';
    const probe = await connect(relayPort, port);
    if (!probe) return 'none';
    probe.destroy();
    const existing = this.#open.get(port);
    if (existing) return existing.container === container ? 'ok' : 'busy';
    const server = net.createServer({ allowHalfOpen: true }, (client) => {
      client.on('error', () => client.destroy());
      void connect(relayPort, port).then((inner) => {
        if (!inner) return client.destroy();
        inner.on('error', () => inner.destroy());
        inner.on('close', () => client.destroy());
        client.on('close', () => inner.destroy());
        client.pipe(inner);
        inner.pipe(client);
      });
    });
    this.#open.set(port, { container, server });
    const listening = await new Promise<boolean>((resolve) => {
      server.once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => resolve(true));
    });
    if (listening) return 'ok';
    this.#open.delete(port);
    return 'busy';
  }

  /** Ends the forwards of a container, or all. */
  close(container?: string): void {
    for (const [port, f] of this.#open) {
      if (container !== undefined && f.container !== container) continue;
      f.server.close();
      this.#open.delete(port);
    }
  }
}
