// Seed default model API config and prompt configs into the database.
// Called after db:setup to ensure defaults exist before first runtime use.

import { initializeRuntime } from "../src/lib/settings/runtime-service";

async function main() {
  await initializeRuntime();
  console.log("Default settings seeded.");
}

main();
