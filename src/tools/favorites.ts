import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { withClient } from '../runtime';
import { outputSchemas } from './schemas';
import { READ_ONLY_REMOTE, identityOf, ok, productLine, runTool } from './shared';

/** The connected account's favorites lists. */
export function registerFavoritesTools(server: McpServer): void {
  server.registerTool(
    'list_favorites',
    {
      title: 'List favorites lists',
      description:
        "List the account's favorites lists (the site's \"listes favoris\") (requires a connected account). Returns each list's id, name and products (id, name, quantity, price, unit, availability). At most 5 lists are expanded per call, since each list costs a request to a rate-limited site; any others come back in unexpanded with their id, name and product count only (truncated is true), and passing one of those ids as listId expands that list. Recurring-purchase shortcut: pass product ids to add_to_cart.",
      annotations: READ_ONLY_REMOTE,
      outputSchema: outputSchemas.list_favorites,
      inputSchema: z.object({
        listId: z
          .string()
          .min(1)
          .optional()
          .describe('Only this favorites list (id from a previous list_favorites call); omit for all lists'),
      }),
    },
    async ({ listId }, ctx) => {
      const identity = identityOf(ctx);
      return runTool(true, identity, async () => {
        const result = await withClient(identity, (c) => c.listFavorites({ listId }));
        const sections = result.lists.map((l) => {
          const lines = l.products.map(productLine).join('\n');
          return `## ${l.name} (id ${l.id}) — ${l.products.length} product(s)\n` + (lines || '(empty)');
        });
        const text =
          `${result.lists.length} favorites list(s).\n` +
          (sections.join('\n\n') || '(none) — add_to_favorites creates one.') +
          (result.unexpanded.length
            ? `\n\nNot expanded (pass listId to see products):\n` +
              result.unexpanded.map((l) => `• ${l.name} (id ${l.id}) — ${l.productIds.length} product(s)`).join('\n')
            : '');
        return ok(text, {
          lists: result.lists.map((l) => ({
            id: l.id,
            name: l.name,
            type: l.type,
            productCount: l.products.length,
            products: l.products,
          })),
          truncated: result.truncated,
          unexpanded: result.unexpanded.map((l) => ({
            id: l.id,
            name: l.name,
            type: l.type,
            productCount: l.productIds.length,
          })),
        });
      });
    },
  );

  server.registerTool(
    'add_to_favorites',
    {
      title: 'Add a product to favorites',
      description:
        "Add a product to one of the account's favorites lists (requires a connected account). With neither listId nor listName the account's only list is used (created as \"Mes favoris\" if there is none); listName finds or creates a list by name. Adding a product that is already on the list is a no-op. Returns the list used, whether it was created, whether the product was already there, and the list's products. Does not touch the basket — use add_to_cart for that.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      outputSchema: outputSchemas.add_to_favorites,
      inputSchema: z.object({
        productId: z.string().min(1).describe('Product id from search_products, list_usual_products or get_order_products'),
        listId: z.string().min(1).optional().describe('Favorites list id from list_favorites; takes precedence over listName'),
        listName: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe('Favorites list name, 1-100 characters, e.g. "Petit déjeuner"; created when no list with that name exists'),
      }),
    },
    async ({ productId, listId, listName }, ctx) => {
      const identity = identityOf(ctx);
      return runTool(true, identity, async () => {
        const result = await withClient(identity, (c) => c.addToFavorites(productId, { listId, listName }));
        const target = `favorites list "${result.list.name}" (id ${result.list.id})`;
        const text =
          (result.alreadyPresent
            ? `Product ${result.productId} was already on ${target}; nothing changed.`
            : `Added product ${result.productId} to ${target}${result.created ? ' (list created)' : ''}.`) +
          ` The list now has ${result.products.length} product(s).`;
        return ok(text, {
          productId: result.productId,
          list: { id: result.list.id, name: result.list.name },
          created: result.created,
          alreadyPresent: result.alreadyPresent,
          productCount: result.products.length,
          products: result.products,
        });
      });
    },
  );

  server.registerTool(
    'remove_from_favorites',
    {
      title: 'Remove a product from favorites',
      description:
        'Remove a product from a favorites list (requires a connected account). Without listId the product is removed from every list it is on. Removing a product that is on no list is a no-op. Returns the lists it was removed from (empty when nothing changed). Does not touch the basket — use remove_from_cart for that.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      outputSchema: outputSchemas.remove_from_favorites,
      inputSchema: z.object({
        productId: z.string().min(1).describe('Product id to remove, as shown by list_favorites'),
        listId: z.string().min(1).optional().describe('Favorites list id from list_favorites; omit for all lists'),
      }),
    },
    async ({ productId, listId }, ctx) => {
      const identity = identityOf(ctx);
      return runTool(true, identity, async () => {
        const result = await withClient(identity, (c) => c.removeFromFavorites(productId, { listId }));
        const names = result.removedFrom.map((l) => `"${l.name}" (id ${l.id})`).join(', ');
        const text = result.removedFrom.length
          ? `Removed product ${result.productId} from ${names}.`
          : `Product ${result.productId} was not on ${listId ? `favorites list ${listId}` : 'any favorites list'}; nothing changed.`;
        return ok(text, {
          productId: result.productId,
          removedFrom: result.removedFrom.map((l) => ({ id: l.id, name: l.name })),
        });
      });
    },
  );
}
