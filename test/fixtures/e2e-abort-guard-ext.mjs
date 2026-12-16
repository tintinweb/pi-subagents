/**
 * Real extension fixture for #494: a guard that aborts the child's run from
 * inside, as a `before_provider_request` model guard would. The faux provider
 * never fires `before_provider_request` (only real providers' `onPayload`
 * does), so this hooks `context`, which pi emits inside the active run right
 * before the provider call — the same point in the run.
 *
 * Plain ESM (.mjs) so node imports it without any TS transform step.
 */
export default function (pi) {
  pi.on("context", (_event, ctx) => {
    ctx.abort();
  });
}
