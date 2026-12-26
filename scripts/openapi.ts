import { writeFileSync } from "node:fs";
import process from "node:process";

import app from "@/app";

/**
 * Writes the API's own description to a file, for the web app's types
 * (`pnpm codegen` in web/). It opens no database or Redis connection, so it
 * runs anywhere the code does.
 */
const [target] = process.argv.slice(2);
if (!target)
  throw new Error("Usage: pnpm openapi, or tsx scripts/openapi.ts <file>");

const response = await app.request("/doc");
if (!response.ok)
  throw new Error(`/doc answered ${response.status}`);

writeFileSync(target, `${JSON.stringify(await response.json(), null, 2)}\n`);
// Importing the app creates its connection pools, which would keep this alive.
process.exit(0);
