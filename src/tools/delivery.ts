import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { withClient } from '../runtime';
import { outputSchemas } from './schemas';
import { READ_ONLY_REMOTE, euro, identityOf, ok, runTool } from './shared';

/** Delivery coverage and slots. */
export function registerDeliveryTools(server: McpServer): void {
  server.registerTool(
    'check_postal_coverage',
    {
      title: 'Check delivery coverage',
      description:
        'Check whether a French postal code is delivered to. Returns covered (true/false), the city name, the base shipping fee and the basket amount from which shipping is free. Call it first for a new address; get_delivery_slots then gives the actual delivery windows. Works without a connected account.',
      annotations: READ_ONLY_REMOTE,
      outputSchema: outputSchemas.check_postal_coverage,
      inputSchema: z.object({ postalCode: z.string().describe('French 5-digit postal code, e.g. "75011"') }),
    },
    async ({ postalCode }, ctx) => {
      const identity = identityOf(ctx);
      return runTool(false, identity, async () => {
        const coverage = await withClient(identity, (c) => c.getPostalCoverage(postalCode));
        const text = coverage.covered
          ? `${postalCode} (${coverage.cityName ?? '?'}) is served. Shipping ${euro(coverage.shippingFee)}, free from ${euro(coverage.freeShippingFrom)}.`
          : `${postalCode} does not appear to be served.`;
        return ok(text, { ...coverage });
      });
    },
  );

  server.registerTool(
    'get_delivery_slots',
    {
      title: 'Get delivery slots',
      description:
        "List the delivery windows currently offered for a postal code. Returns each slot's key, label (day and time), fee and whether it is free, plus any delivery warning from the store. It does not book anything: pass a slot key to prepare_checkout as slotKey. Use check_postal_coverage first if the code may not be served.",
      annotations: READ_ONLY_REMOTE,
      outputSchema: outputSchemas.get_delivery_slots,
      inputSchema: z.object({
        postalCode: z.string().describe('French 5-digit postal code, e.g. "75011"'),
      }),
    },
    async ({ postalCode }, ctx) => {
      const identity = identityOf(ctx);
      return runTool(false, identity, async () => {
        const { slots, deliveryWarning } = await withClient(identity, (c) => c.getSlots(postalCode));
        const lines = slots
          .map((s) => `• [${s.key}] ${s.text} — fee ${euro(s.fee)}${s.isFree ? ' (free)' : ''}`)
          .join('\n');
        const text =
          `${slots.length} delivery slot(s) for ${postalCode}${deliveryWarning ? ` — ${deliveryWarning}` : ''}.\n` +
          (lines || '(none)');
        return ok(text, { slots, deliveryWarning });
      });
    },
  );
}
