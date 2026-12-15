// Test-only TLS termination for the disposable loopback PostgreSQL. This keeps
// the real application's CA/hostname verification enabled, without changing the
// Supabase server or adding an insecure application configuration branch.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, createServer, type Socket } from "node:net";
import { createSecureContext, TLSSocket } from "node:tls";

export async function localDatabaseTls(databaseUrl: string) {
  const db = new URL(databaseUrl);
  if (!/^(localhost|127\.0\.0\.1)$/.test(db.hostname))
    throw new Error("disposable loopback DB required");
  const directory = await mkdtemp(join(tmpdir(), "satoyama-pr2-tls-"));
  const openssl =
    process.platform === "win32" && existsSync("C:/Program Files/Git/usr/bin/openssl.exe")
      ? "C:/Program Files/Git/usr/bin/openssl.exe"
      : "openssl";
  execFileSync(
    openssl,
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
      "-keyout",
      "key.pem",
      "-out",
      "cert.pem",
    ],
    { cwd: directory, stdio: "ignore", windowsHide: true },
  );
  const ca = await readFile(join(directory, "cert.pem"), "utf8");
  const context = createSecureContext({
    key: await readFile(join(directory, "key.pem")),
    cert: ca,
  });
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    let buffer = Buffer.alloc(0);
    const negotiate = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 8) return;
      socket.off("data", negotiate);
      if (
        buffer.length !== 8 ||
        buffer.readInt32BE(0) !== 8 ||
        buffer.readInt32BE(4) !== 80877103
      ) {
        socket.destroy();
        return;
      }
      socket.write("S");
      const tls = new TLSSocket(socket, { isServer: true, secureContext: context });
      const upstream = connect(Number(db.port || 5432), db.hostname);
      sockets.add(upstream);
      upstream.on("close", () => sockets.delete(upstream));
      upstream.on("error", () => tls.destroy());
      tls.on("error", () => upstream.destroy());
      tls.on("close", () => upstream.destroy());
      upstream.on("close", () => tls.destroy());
      tls.pipe(upstream);
      upstream.pipe(tls);
    };
    socket.on("data", negotiate);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    ca,
    port,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    },
  };
}
