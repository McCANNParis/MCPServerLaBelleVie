import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { withClient } from '../runtime';
import { outputSchemas } from './schemas';
import { READ_ONLY_REMOTE, euro, identityOf, ok, productLine, runTool } from './shared';

/** The connected account's order history. */
export function registerOrdersTools(server: McpServer): void {
  server.registerTool(
    'list_recent_orders',
    {
      title: 'List recent orders',
      description:
        "List the account's recent orders — the starting point for rebuilding a basket from past purchases (requires a connected account). Returns each order's id, date, number of products and total when the store provides them. Pass an id to get_order_products to see what it contained, or to reorder to add all of it to the basket.",
      annotations: READ_ONLY_REMOTE,
      outputSchema: outputSchemas.list_recent_orders,
      inputSchema: z.object({}),
    },
    async (_args, ctx) => {
      const identity = identityOf(ctx);
      return runTool(true, identity, async () => {
        const orders = await withClient(identity, (c) => c.listRecentOrders());
        const lines = orders
          .map((o) => {
            const count = o.itemCount === null ? '' : ` — ${o.itemCount} product(s)`;
            const total = o.total === null ? '' : ` — ${euro(o.total)}`;
            return `• [${o.id}] ${o.date ?? '?'}${count}${total}`;
          })
          .join('\n');
        const hint = orders.length
          ? '\nUse get_order_products <id> to list the items, or reorder <id> to add them all to the basket.'
          : '';
        return ok(`${orders.length} recent order(s).\n` + (lines || '(none)') + hint, { orders });
      });
    },
  );

  server.registerTool(
    'list_usual_products',
    {
      title: 'List usual products',
      description:
        "List the account's most frequently ordered products (requires a connected account). Returns each product's id, name, price, unit and aisle. Recurring-purchase shortcut: use it instead of search_products when the user wants \"the usual\", then pass ids to add_to_cart or add_to_favorites.",
      annotations: READ_ONLY_REMOTE,
      outputSchema: outputSchemas.list_usual_products,
      inputSchema: z.object({}),
    },
    async (_args, ctx) => {
      const identity = identityOf(ctx);
      return runTool(true, identity, async () => {
        const products = await withClient(identity, (c) => c.listUsualProducts());
        const lines = products
          .map((p) => {
            const unit = p.unit ? ` / ${p.unit}` : '';
            const category = p.category ? ` (${p.category})` : '';
            return `• [${p.productId}] ${p.name ?? '(unnamed)'} — ${euro(p.price)}${unit}${category}`;
          })
          .join('\n');
        return ok(`${products.length} usual product(s).\n` + (lines || '(none)'), { products });
      });
    },
  );

  server.registerTool(
    'reorder',
    {
      title: 'Reorder a past order',
      description:
        'Add every product from a past order into the current basket, at the quantities ordered then, on top of what is already there (requires a connected account). Returns the products requested, added and failed (with the reason), and the updated cart. Sends one request per product; if the site starts rate-limiting it stops and returns the products not added yet. Use list_recent_orders to find an order id, and get_order_products to preview its items first. Does not place or pay for the order.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      outputSchema: outputSchemas.reorder,
      inputSchema: z.object({ orderId: z.string().describe('Order id exactly as returned by list_recent_orders') }),
    },
    async ({ orderId }, ctx) => {
      const identity = identityOf(ctx);
      return runTool(true, identity, async () => {
        const result = await withClient(identity, (c) => c.reorder(orderId));
        const text =
          `Reordered order ${orderId}: added ${result.added.length}/${result.requested.length} product(s)` +
          (result.failed.length ? `, ${result.failed.length} failed` : '') +
          (result.cart
            ? `. Cart subtotal ${euro(result.cart.subtotal)}.`
            : result.cartNote
              ? `. Cart not re-read: ${result.cartNote}`
              : '. (Cart not re-read; use view_cart.)') +
          (result.stoppedReason
            ? `\nStopped early, ${result.notAttempted.length} product(s) not added yet: ${result.stoppedReason}` +
              `\nNot added: ${result.notAttempted.map((p) => `${p.name ?? p.productId} (id ${p.productId}, qty ${p.quantity})`).join('; ')}`
            : '');
        return ok(text, { ...result });
      });
    },
  );

  server.registerTool(
    'get_order_products',
    {
      title: 'Get the products of a past order',
      description:
        "List every product of one past order (requires a connected account). Returns the order's status, dates and total, and for each product its id, name, quantity, current price, unit and whether it can still be ordered. Use list_recent_orders to find the order id, then add_to_cart for the products you want — or reorder to take the whole order.",
      annotations: READ_ONLY_REMOTE,
      outputSchema: outputSchemas.get_order_products,
      inputSchema: z.object({
        orderId: z.string().min(1).describe('Order id exactly as returned by list_recent_orders'),
      }),
    },
    async ({ orderId }, ctx) => {
      const identity = identityOf(ctx);
      return runTool(true, identity, async () => {
        const order = await withClient(identity, (c) => c.getOrder(orderId));
        const unavailableCount = order.products.filter((p) => p.available === false).length;
        const header =
          `Order ${order.id || orderId}` +
          (order.status ? ` (${order.status})` : '') +
          (order.orderedAt ? `, ordered ${order.orderedAt}` : '') +
          ` — ${order.products.length} product(s)` +
          (unavailableCount ? `, ${unavailableCount} currently unavailable` : '') +
          `, total ${euro(order.total)}.`;
        const lines = order.products.map(productLine).join('\n');
        return ok(`${header}\n` + (lines || '(no products)'), {
          orderId: order.id || orderId,
          status: order.status,
          orderedAt: order.orderedAt,
          deliveredAt: order.deliveredAt,
          total: order.total,
          count: order.products.length,
          unavailableCount,
          products: order.products,
        });
      });
    },
  );
}
