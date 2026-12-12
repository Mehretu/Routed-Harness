import fs from "node:fs";

const dockerJiti = "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.mjs";

if (fs.existsSync(dockerJiti)) {
  const { createJiti } = await import(dockerJiti);
  const jiti = createJiti(import.meta.url, { interopDefault: true });
  await jiti.import("../tests/copperline.test.ts");
} else {
  await import("./copperline.test.ts");
}
