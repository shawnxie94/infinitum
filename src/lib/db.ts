import path from "node:path";

import { PrismaClient } from "@prisma/client";

declare global {
  var __prisma__: PrismaClient | undefined;
}

const DEFAULT_SQLITE_CONNECTION_LIMIT = "1";
const DEFAULT_SQLITE_SOCKET_TIMEOUT_SECONDS = "20";

function addSqliteConnectionOptions(databaseUrl: string) {
  if (!databaseUrl.startsWith("file:")) {
    return databaseUrl;
  }

  const [baseUrl, rawQuery = ""] = databaseUrl.split("?");
  const params = new URLSearchParams(rawQuery);

  if (!params.has("connection_limit")) {
    params.set("connection_limit", process.env.SQLITE_PRISMA_CONNECTION_LIMIT || DEFAULT_SQLITE_CONNECTION_LIMIT);
  }

  if (!params.has("socket_timeout")) {
    params.set(
      "socket_timeout",
      process.env.SQLITE_PRISMA_SOCKET_TIMEOUT_SECONDS || DEFAULT_SQLITE_SOCKET_TIMEOUT_SECONDS,
    );
  }

  return `${baseUrl}?${params.toString()}`;
}

function resolveDatabaseUrl() {
  const configuredUrl = process.env.DATABASE_URL;

  if (!configuredUrl) {
    return addSqliteConnectionOptions(
      `file:${path.join(/* turbopackIgnore: true */ process.cwd(), "prisma", "dev.db")}`,
    );
  }

  if (configuredUrl.startsWith("file:./")) {
    const relativeUrl = configuredUrl.slice("file:./".length);
    const [relativePath, rawQuery = ""] = relativeUrl.split("?");
    const resolvedPath = path.join(/* turbopackIgnore: true */ process.cwd(), relativePath);

    return addSqliteConnectionOptions(
      rawQuery ? `file:${resolvedPath}?${rawQuery}` : `file:${resolvedPath}`,
    );
  }

  return addSqliteConnectionOptions(configuredUrl);
}

const databaseUrl = resolveDatabaseUrl();

export const prisma =
  globalThis.__prisma__ ??
  new PrismaClient({
    datasources: {
      db: {
        url: databaseUrl,
      },
    },
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
  });

if (process.env.NODE_ENV !== "production") {
  globalThis.__prisma__ = prisma;
}

// Session-local settings. Prisma has no per-connection hook, so leave pools
// to the URL options. A physical reconnect also needs explicit reinitialization.
export async function initializeSqliteRuntimePragmas() {
  await prisma.$connect();
  if (!databaseUrl.startsWith("file:")) return;
  const params = new URLSearchParams(databaseUrl.split("?")[1]);
  if (params.get("connection_limit") !== "1") return;

  const timeout = Number(params.get("socket_timeout")) * 1000;
  const cacheKiB = Number(process.env.SQLITE_PRISMA_CACHE_KIB ?? 8192);
  if (!Number.isSafeInteger(cacheKiB) || cacheKiB < 1024 || cacheKiB > 65536) {
    throw new Error("SQLITE_PRISMA_CACHE_KIB must be an integer between 1024 and 65536");
  }
  // Preserve explicit disabled/out-of-range timeouts as configured by Prisma.
  if (Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 2147483647) {
    await prisma.$queryRawUnsafe(`PRAGMA busy_timeout = ${timeout}`);
    const [row] = await prisma.$queryRaw<{ timeout: bigint }[]>`PRAGMA busy_timeout`;
    if (Number(row.timeout) !== timeout) throw new Error("SQLite busy_timeout mismatch");
  }
  await prisma.$executeRawUnsafe(`PRAGMA cache_size = -${cacheKiB}`);
  const [row] = await prisma.$queryRaw<{ cache_size: bigint }[]>`PRAGMA cache_size`;
  if (Number(row.cache_size) !== -cacheKiB) throw new Error("SQLite cache_size mismatch");
}
