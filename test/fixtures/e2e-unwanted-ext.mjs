/**
 * Records that its factory ran. Used by the isolated-child test to prove
 * globally configured optional extensions do not initialize in a child that
 * only loads required policy handlers.
 */
import { writeFileSync } from "node:fs";

export default function () {
  if (process.env.PI_SUBAGENT_UNWANTED_MARKER) {
    writeFileSync(process.env.PI_SUBAGENT_UNWANTED_MARKER, "initialized");
  }
}
