import { createJiti } from "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.mjs";

const jiti = createJiti(import.meta.url, {
  interopDefault: true,
});

await jiti.import("../tests/copperline.test.ts");
