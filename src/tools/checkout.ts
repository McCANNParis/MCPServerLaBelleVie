import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { withClient } from '../runtime';
import { outputSchemas } from './schemas';
import { READ_ONLY_REMOTE, euro, identityOf, ok, runTool } from './shared';

/** Promo codes and the ready-to-pay summary. */
export function registerCheckoutTools(server: McpServer): void {
  server.registerTool(
    'verify_promo',
    {
      title: 'Verify promo code',
      description:
        "Check whether a promo code is valid for the connected account (requires a connected account; use connect_account first). Returns valid (true/false), the discount when the store reports one, and the store's message when the code is refused.",
      annotations: READ_ONLY_REMOTE,
      outputSchema: outputSchemas.verify_promo,
      inputSchema: z.object({ code: z.string().min(1).describe('Promo code exactly as the user gave it, e.g. "BIENVENUE10"') }),
    },
    async ({ code }, ctx) => {
      const identity = identityOf(ctx);
      return runTool(true, identity, async () => {
        const result = await withClient(identity, (c) => c.verifyPromo(code));
        const text = result.valid
          ? `Promo "${code}" is valid${result.discount !== null ? ` (discount ${result.discount})` : ''}.`
          : `Promo "${code}" is not valid${result.message ? `: ${result.message}` : ''}.`;
        return ok(text, { ...result });
      });
    },
  );

  server.registerTool(
    'prepare_checkout',
    {
      title: 'Prepare checkout (ready-to-pay summary)',
      description:
        'Assemble a ready-to-pay summary for the current basket — the last step, after view_cart and get_delivery_slots. Returns the cart totals, delivery coverage, a recommended delivery slot (the requested slotKey, else the earliest available), all available slots, a stock check, notes and the basket URL to give the user. The basket URL is the generic labellevie.com basket page: it shows this basket only for a connected account (after the user signs in on the site), never a guest basket, so connect_account first if the user is to pay. IMPORTANT: this does NOT place or pay for the order and does not book the slot — the user completes payment themselves on labellevie.com.',
      annotations: READ_ONLY_REMOTE,
      outputSchema: outputSchemas.prepare_checkout,
      inputSchema: z.object({
        postalCode: z.string().describe('Delivery postal code, French 5 digits, e.g. "75011"'),
        slotKey: z
          .string()
          .optional()
          .describe('Preferred delivery slot key from get_delivery_slots; omit to get the earliest available slot'),
      }),
    },
    async ({ postalCode, slotKey }, ctx) => {
      const identity = identityOf(ctx);
      return runTool(false, identity, async () => {
        const s = await withClient(identity, (c) => c.prepareCheckout(postalCode, slotKey));
        const slot = s.recommendedSlot
          ? `${s.recommendedSlot.text} (fee ${euro(s.recommendedSlot.fee)}${s.recommendedSlot.reachesFreeShipping ? ', qualifies for free delivery' : ''})`
          : 'none available';
        const text = [
          `Ready-to-pay summary:`,
          `• Items: ${s.cart.itemCount}, subtotal ${euro(s.cart.subtotal)} (to pay ${euro(s.cart.finalPriceToPay ?? s.cart.priceToPay)})`,
          `• Delivery to ${postalCode}: ${s.coverage.covered ? 'served' : 'NOT served'}`,
          `• Recommended slot: ${slot}`,
          `• Basket: ${s.basketUrl}`,
          ...s.notes.map((n) => `• ${n}`),
        ].join('\n');
        return ok(text, { ...s });
      });
    },
  );
}
