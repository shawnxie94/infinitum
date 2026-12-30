export async function register() {
  if (process.env.NEXT_RUNTIME !== "edge") {
    const { assertDeployableAdminCredentials } = await import("@/lib/admin/session");
    assertDeployableAdminCredentials();

    const { configureFetchProxyFromEnv } = await import("@/lib/http/proxy");
    const { initializeRuntime } = await import("@/lib/settings/runtime-service");
    configureFetchProxyFromEnv();
    const { initializeSqliteRuntimePragmas } = await import("@/lib/db");
    await initializeSqliteRuntimePragmas();
    await initializeRuntime();
  }
}
