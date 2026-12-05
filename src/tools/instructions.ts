/** Server-level guidance sent to MCP clients at initialize (see app/mcp/route.ts). */
export const SERVER_INSTRUCTIONS = `This server does the groceries on labellevie.com, a French online grocery store, up to a ready-to-pay basket. It never places, books or pays for an order: the user reviews and pays on labellevie.com themselves.

Typical flow:
  1. check_postal_coverage: confirm the delivery postal code is served, with its shipping fee and free-shipping threshold.
  2. Find product ids: search_products (narrow it with a categoryId from browse_categories). For repeat shopping, list_usual_products, list_favorites, or list_recent_orders then get_order_products give ids from the account's history; reorder adds a whole past order.
  3. Build the basket with add_to_cart and remove_from_cart; view_cart shows the lines and totals.
  4. get_delivery_slots, then prepare_checkout with the postal code (and a slotKey): a ready-to-pay summary with the basket URL to give the user.
If the user means to pay for this basket, call connect_account before step 3: only a connected account's basket can be opened and paid on labellevie.com.

Accounts. Catalog, basket, coverage, slot and checkout tools work without an account, on a guest basket kept per caller. That guest basket lives only on this server: the user cannot open it in their browser, the basket URL does not show it, and it is not carried over when an account is connected. Once an account is connected, the same tools act on that account's real labellevie.com basket, which the user sees at the basket URL after signing in on labellevie.com. verify_promo, the order-history tools and the favorites tools require a connected account; without one they reply with a prompt to call connect_account. connect_account returns a one-time link (valid 10 minutes, single use, destroyed after 5 failed logins) where the user types their La Belle Vie password themselves: never ask for the password in chat. connection_status says which account is connected; disconnect_account deletes its stored credentials. Calling this server at all requires the "groceries" scope (static bearer token or an allowlisted OAuth sign-in).

Limits:
  - search_products is paginated (perPage 1-100, default 25). The text lists at most 25 products; structuredContent carries the whole page. categoryId filtering runs after the store paginates, so a filtered page can be empty while a later page matches.
  - browse_categories returns at most 80 categories, or 40 name matches.
  - list_favorites expands at most 5 lists; the others are listed by id and name only, and passing one as listId expands it.
  - empty_cart clears the whole basket and cannot be undone.
  - labellevie.com rate-limits requests. Prefer one targeted call over several, call tools one at a time rather than in parallel, and reuse results you already have. When a tool reports rate limiting, wait the time it gives before the next call and do not retry in a loop.
  - Each request is cut off after 60 seconds.

It cannot: place or pay for an order, book a delivery slot, change the delivery address, create a La Belle Vie account, or modify past orders.`;
