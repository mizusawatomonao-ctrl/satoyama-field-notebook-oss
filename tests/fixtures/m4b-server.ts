import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { admin } from "./m4-delivery";
import { DATABASE_URL } from "../rls/config";
import { createDeliveryDb, deliveryDbConfig } from "../../src/lib/media/delivery/db";

export async function dedicatedDeliveryCaller(
  fixtureAdmin = admin,
  databaseUrl = process.env.RLS_M4_DATABASE_URL ?? DATABASE_URL,
) {
  const role = `m4b_${randomUUID().replaceAll("-", "")}`;
  const password = randomUUID();
  const url = new URL(databaseUrl);
  if (!["127.0.0.1", "localhost"].includes(url.hostname))
    throw new Error("loopback test DB required");
  const tls = url.searchParams.get("sslmode") === "verify-full";
  url.search = "";
  url.username = role;
  url.password = password;
  await fixtureAdmin.query(
    `create role ${role} login noinherit password '${password}'; grant media_delivery_server to ${role}`,
  );
  const config = tls
    ? deliveryDbConfig({
        MEDIA_DELIVERY_DATABASE_URL: url.toString(),
        MEDIA_DELIVERY_DATABASE_CA: readFileSync(process.env.NODE_EXTRA_CA_CERTS!, "utf8"),
      })
    : { connectionString: url.toString() };
  return {
    db: createDeliveryDb(config),
    config,
    role,
    client: () => new Client(config),
    close: () => fixtureAdmin.query(`drop role ${role}`),
  };
}
