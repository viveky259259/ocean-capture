/**
 * Loaded with `--import` into a CLI run by test/offline.test.ts. Any outgoing connection or fetch is written to the
 * file named by CAPTURE_TEST_NETWORK_LOG and then fails, so a test can tell that a command stayed offline.
 */
import { appendFileSync } from "node:fs";
import net from "node:net";

const log = process.env["CAPTURE_TEST_NETWORK_LOG"] ?? "";

function record(what: string): Error {
  if (log.length > 0) appendFileSync(log, `${what}\n`);
  return new Error(`network use in an offline test: ${what}`);
}

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]): net.Socket {
  const first = args[0];
  const target = typeof first === "object" && first !== null ? JSON.stringify(first) : String(first);
  // A local unix socket (git's own helpers, for example) is not the network; anything with a port is.
  if (typeof first === "object" && first !== null && "path" in first && !("port" in first)) return Reflect.apply(connect, this, args) as net.Socket;
  throw record(`connect ${target}`);
} as typeof net.Socket.prototype.connect;

globalThis.fetch = (async (url: unknown) => {
  throw record(`fetch ${String(url)}`);
}) as typeof globalThis.fetch;
