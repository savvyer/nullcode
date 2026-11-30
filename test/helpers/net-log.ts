/**
 * Preloaded into pi (`node --import`, helpers/harness.ts `netLog`): appends every outgoing
 * connection and DNS lookup of the process to `NETLOG_FILE`, before it is attempted, so a host
 * that is unreachable is logged too. The variable has no `NULLCODE_` prefix because `buildPiEnv`
 * drops those.
 */
import dns from 'node:dns';
import { appendFileSync } from 'node:fs';
import net from 'node:net';

const file = process.env['NETLOG_FILE'];
if (file) {
  const log = (line: string): void => appendFileSync(file, `${line}\n`);

  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    // `net.connect` and `tls.connect` pass their normalized arguments as one array.
    const [first, second] = Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
    if (typeof first === 'number') log(`connect ${typeof second === 'string' ? second : 'localhost'}:${first}`);
    else if (first && typeof first === 'object') {
      const { host, port, path } = first as { host?: string; port?: number; path?: string };
      if (!path) log(`connect ${host ?? 'localhost'}:${port}`);
    }
    return Reflect.apply(connect, this, args);
  } as typeof connect;

  const lookup = dns.lookup;
  dns.lookup = function (hostname: string, ...rest: unknown[]) {
    log(`lookup ${hostname}`);
    return Reflect.apply(lookup, dns, [hostname, ...rest]);
  } as typeof lookup;

  const lookupPromise = dns.promises.lookup;
  dns.promises.lookup = function (hostname: string, ...rest: unknown[]) {
    log(`lookup ${hostname}`);
    return Reflect.apply(lookupPromise, dns.promises, [hostname, ...rest]);
  } as typeof lookupPromise;
}
