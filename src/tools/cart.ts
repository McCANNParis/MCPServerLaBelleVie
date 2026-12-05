import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { withClient } from '../runtime';
import { outputSchemas } from './schemas';
import { READ_ONLY_REMOTE, euro, identityOf, ok, runTool } from './shared';

/** The basket (guest or connected account). */
export function registerCartTools(server: McpServer): void {
  server.registerTool(
    'view_cart',
    {
      title: 'View cart',
      description:
        "Show the current basket. Returns each line (product id, name, quantity, line price), the item count, the subtotal and the amount to pay. Use it to check the basket after add_to_cart or remove_from_cart and before prepare_checkout. Without a connected account this is the caller's guest basket; with one, the account's labellevie.com basket.",
      annotations: READ_ONLY_REMOTE,
      outputSchema: outputSchemas.view_cart,
      inputSchema: z.object({}),
    },
    async (_args, ctx) => {
      const identity = identityOf(ctx);
      return runTool(false, identity, async () => {
        const cart = await withClient(identity, (c) => c.getCart());
        const lines = cart.lines.map((l) => `• ${l.quantity}× [${l.productId}] ${l.name} — ${euro(l.linePrice)}`).join('\n');
        const text =
          `Cart: ${cart.itemCount} item(s), subtotal ${euro(cart.subtotal)} (to pay ${euro(cart.finalPriceToPay ?? cart.priceToPay)}).\n` +
          (lines || '(empty)');
        return ok(text, { ...cart });
      });
    },
  );

  server.registerTool(
    'add_to_cart',
    {
      title: 'Add to cart',
      description:
        'Add a quantity of one product to the basket by product id. The quantity is added to what is already there, so calling it twice adds twice. Returns the updated cart (lines, item count, subtotal). Get product ids from search_products, list_usual_products, list_favorites or get_order_products; use reorder to add a whole past order at once.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      outputSchema: outputSchemas.add_to_cart,
      inputSchema: z.object({
        productId: z
          .string()
          .describe('Product id from search_products, list_usual_products, list_favorites or get_order_products'),
        quantity: z.number().int().min(1).optional().describe('Units to add, at least 1 (default 1)'),
      }),
    },
    async ({ productId, quantity }, ctx) => {
      const identity = identityOf(ctx);
      return runTool(false, identity, async () => {
        const cart = await withClient(identity, (c) => c.addToCart(productId, quantity ?? 1));
        return ok(`Added ${quantity ?? 1}× [${productId}]. Cart now has ${cart.itemCount} item(s), subtotal ${euro(cart.subtotal)}.`, {
          ...cart,
        });
      });
    },
  );

  server.registerTool(
    'remove_from_cart',
    {
      title: 'Remove from cart',
      description:
        'Remove units of one product from the basket by product id (default 1 unit). Returns the updated cart (lines, item count, subtotal). Use view_cart first to see the product ids and quantities in the basket; use empty_cart only when the user wants everything gone.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      outputSchema: outputSchemas.remove_from_cart,
      inputSchema: z.object({
        productId: z.string().describe('Product id of a basket line, as shown by view_cart'),
        quantity: z.number().int().min(1).optional().describe('Units to remove, at least 1 (default 1)'),
      }),
    },
    async ({ productId, quantity }, ctx) => {
      const identity = identityOf(ctx);
      return runTool(false, identity, async () => {
        const cart = await withClient(identity, (c) => c.removeFromCart(productId, quantity ?? 1));
        return ok(`Removed ${quantity ?? 1}× [${productId}]. Cart now has ${cart.itemCount} item(s).`, { ...cart });
      });
    },
  );

  server.registerTool(
    'empty_cart',
    {
      title: 'Empty cart',
      description:
        'Remove every item from the basket in one call. Irreversible: the previous contents are not saved anywhere, so they can only be rebuilt with add_to_cart or reorder. Use it only when the user explicitly asks to clear the basket; to drop single items use remove_from_cart. Returns the cart after emptying (normally 0 items).',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      outputSchema: outputSchemas.empty_cart,
      inputSchema: z.object({}),
    },
    async (_args, ctx) => {
      const identity = identityOf(ctx);
      return runTool(false, identity, async () => {
        const cart = await withClient(identity, (c) => c.emptyCart());
        return ok(`Cart emptied. ${cart.itemCount} item(s) remain.`, { ...cart });
      });
    },
  );
}
