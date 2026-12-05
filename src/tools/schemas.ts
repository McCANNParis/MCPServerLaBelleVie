import { z } from 'zod';

/**
 * outputSchemas for the tools' structuredContent. Nested types follow the
 * parsers in src/lbv exactly (null where a parser can return null). Every
 * top-level field is optional and two shared fields are allowed, because any
 * tool can also answer "connect your account first" with
 * { connected: false, message } instead of its data. Unknown extra fields are
 * accepted, so adding a field to a parser never breaks a tool.
 */
function result<T extends z.ZodRawShape>(shape: T) {
  return z
    .object(shape)
    .partial()
    .extend({
      connected: z.boolean().optional().describe('false when the account must be connected first'),
      // Nullable: some results (verify_promo) carry their own message, null when absent.
      message: z.string().nullable().optional().describe('What to do next when the tool could not run'),
    });
}

const num = z.number().nullable();
const str = z.string().nullable();

const product = z.object({
  id: z.string(),
  name: z.string(),
  price: num,
  packPrice: num,
  unitPrice: num,
  unitNotation: str,
  brand: str,
  bio: z.boolean(),
  onSale: z.boolean(),
  saleRate: num,
  inStock: z.boolean(),
  stockQuantity: num,
  sellingMethod: str,
  maxQuantityByOrder: num,
  picture: str,
  categoryIds: z.array(z.number()),
  categories: z.array(z.string()),
});

/** A product line from an order, a favorites list or the usual products. */
const productLine = z.object({
  productId: z.string(),
  name: str,
  quantity: z.number(),
  price: num,
  unit: str,
  available: z.boolean().nullable(),
});

const cartLine = z.object({
  productId: z.string(),
  name: z.string(),
  quantity: z.number(),
  linePrice: num,
  source: str,
});

const cartShape = {
  itemCount: z.number(),
  lines: z.array(cartLine),
  subtotal: num,
  priceToPay: num,
  finalPriceToPay: num,
  credits: num,
  creditsUsed: num,
  selectedDay: z.unknown(),
};
const cart = z.object(cartShape);

const coverageShape = {
  covered: z.boolean(),
  cityName: str,
  postalCode: z.string(),
  shippingFee: num,
  freeShippingFrom: num,
  paidShippingFrom: num,
};

const slot = z.object({
  key: z.string(),
  timestamp: num,
  text: z.string(),
  shortText: str,
  fee: num,
  initialFee: num,
  minFreeFee: num,
  minPaidFee: num,
  isSpeed: z.boolean(),
  isFree: z.boolean(),
  cashAllowed: z.boolean(),
  maxDeliveryTime: num,
});

const category = z.object({
  id: z.number(),
  name: z.string(),
  productCount: z.number(),
  hasChildren: z.boolean(),
  path: z.array(z.string()).optional(),
});

const listRef = z.object({ id: z.string(), name: z.string() });
const namedQuantity = z.object({ productId: z.string(), name: str, quantity: z.number() });

export const outputSchemas = {
  search_products: result({
    found: z.number(),
    page: z.number(),
    perPage: z.number(),
    totalPages: z.number(),
    products: z.array(product),
    categoryId: num,
    categoryName: str,
    filteredCount: num,
    scannedCount: num,
  }),
  browse_categories: result({
    mode: z.enum(['roots', 'children', 'search']),
    parent: category.nullable(),
    items: z.array(category),
    totalCount: z.number(),
    truncated: z.boolean(),
    hint: z.string(),
  }),
  view_cart: result(cartShape),
  add_to_cart: result(cartShape),
  remove_from_cart: result(cartShape),
  empty_cart: result(cartShape),
  check_postal_coverage: result(coverageShape),
  get_delivery_slots: result({ slots: z.array(slot), deliveryWarning: z.unknown() }),
  verify_promo: result({ code: z.string(), valid: z.boolean(), message: str, discount: num, raw: z.unknown() }),
  list_recent_orders: result({
    orders: z.array(z.object({ id: z.string(), date: str, total: num, itemCount: num })),
  }),
  list_usual_products: result({ products: z.array(productLine.extend({ category: str })) }),
  reorder: result({
    orderId: z.string(),
    requested: z.array(productLine),
    added: z.array(namedQuantity),
    failed: z.array(z.object({ productId: z.string(), name: str, reason: z.string() })),
    notAttempted: z.array(namedQuantity),
    stoppedReason: str,
    cart: cart.nullable(),
    cartNote: str,
  }),
  get_order_products: result({
    orderId: z.string(),
    status: str,
    orderedAt: str,
    deliveredAt: str,
    total: num,
    count: z.number(),
    unavailableCount: z.number(),
    products: z.array(productLine),
  }),
  list_favorites: result({
    lists: z.array(
      z.object({ id: z.string(), name: z.string(), type: str, productCount: z.number(), products: z.array(productLine) }),
    ),
    truncated: z.boolean(),
    unexpanded: z.array(z.object({ id: z.string(), name: z.string(), type: str, productCount: z.number() })),
  }),
  add_to_favorites: result({
    productId: z.string(),
    list: listRef,
    created: z.boolean(),
    alreadyPresent: z.boolean(),
    productCount: z.number(),
    products: z.array(productLine),
  }),
  remove_from_favorites: result({ productId: z.string(), removedFrom: z.array(listRef) }),
  prepare_checkout: result({
    cart,
    coverage: z.object(coverageShape),
    recommendedSlot: slot.extend({ reachesFreeShipping: z.boolean() }).nullable(),
    availableSlots: z.array(slot),
    stockWarnings: z.unknown(),
    basketUrl: z.string(),
    paymentExecuted: z.literal(false),
    notes: z.array(z.string()),
  }),
  connect_account: result({ url: z.string(), expiresAt: z.number() }),
  connection_status: result({ lbvEmail: z.string(), connectedAt: z.number(), lastUsedAt: z.number() }),
  disconnect_account: result({ disconnected: z.boolean() }),
} as const;

export type ToolName = keyof typeof outputSchemas;
