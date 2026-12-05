import type { McpServer } from '@modelcontextprotocol/server';
import { registerAccountTools } from './account';
import { registerCartTools } from './cart';
import { registerCatalogTools } from './catalog';
import { registerCheckoutTools } from './checkout';
import { registerDeliveryTools } from './delivery';
import { registerFavoritesTools } from './favorites';
import { registerOrdersTools } from './orders';

export { SERVER_INSTRUCTIONS } from './instructions';
export { outputSchemas } from './schemas';

/**
 * Register every La Belle Vie tool on the MCP server. There is intentionally
 * no tool that places or pays for an order — automation stops at a ready cart.
 * Registration order is the order clients list the tools in.
 */
export function registerTools(server: McpServer): void {
  registerCatalogTools(server);
  registerCartTools(server);
  registerDeliveryTools(server);
  registerCheckoutTools(server);
  registerOrdersTools(server);
  registerFavoritesTools(server);
  registerAccountTools(server);
}
