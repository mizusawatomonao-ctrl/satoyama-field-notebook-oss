// @ts-check
import { serwist } from "@serwist/next/config";

/**
 * Serwist "configurator" mode (Turbopack-compatible): the service worker is
 * bundled by `serwist build serwist.config.mjs` after `next build`.
 */
export default serwist({
  swSrc: "src/app/sw.ts",
  swDest: "public/sw.js",
});
