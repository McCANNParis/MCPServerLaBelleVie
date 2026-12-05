import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { saveConnection } from '../../src/connections';
import { STATIC_TOKEN_IDENTITY } from '../../src/identity';
import { parsePromo } from '../../src/lbv/promo';
import { setSessionStore } from '../../src/session';

// A fake LbvClient with just the methods the exercised tools call. Defined via
// vi.hoisted so the vi.mock factory below can close over it.
const { fakeClient } = vi.hoisted(() => {
  const cart = {
    itemCount: 1,
    lines: [{ productId: '49135', name: 'Banane BIO', quantity: 1, linePrice: 0.49, source: 'search' }],
    subtotal: 0.49,
    priceToPay: 0.49,
    finalPriceToPay: 0.49,
    credits: 0,
    creditsUsed: 0,
    selectedDay: null,
  };
  const favoriteProduct = {
    productId: '49135',
    name: 'Banane BIO',
    quantity: 1,
    price: 0.49,
    unit: 'kg',
    available: true,
  };
  const favoriteList = { id: '7', name: 'Mes favoris', type: 'first', order: 0, productIds: ['49135'] };
  return {
    fakeClient: {
      listRecentOrders: async () => [{ id: '1001', date: '2025-03-03', total: null, itemCount: 24 }],
      listUsualProducts: async () => [{ ...favoriteProduct, category: 'Le primeur' }],
      getOrder: async (orderId: string) => ({
        id: orderId,
        status: 'received',
        orderedAt: '2025-03-03T09:12:41+01:00',
        deliveredAt: '2025-03-03T18:00:00+01:00',
        total: 15.74,
        products: [
          favoriteProduct,
          { productId: '424242', name: 'Produit retiré', quantity: 2, price: null, unit: null, available: false },
        ],
      }),
      listFavorites: async () => ({
        lists: [{ ...favoriteList, products: [favoriteProduct] }],
        truncated: false,
        unexpanded: [] as (typeof favoriteList)[],
      }),
      addToFavorites: async (productId: string) => ({
        productId,
        list: favoriteList,
        created: true,
        alreadyPresent: false,
        products: [favoriteProduct],
      }),
      removeFromFavorites: async (productId: string) => ({ productId, removedFrom: [favoriteList] }),
      searchProducts: async () => ({
        found: 119,
        page: 1,
        perPage: 10,
        totalPages: 12,
        products: [
          {
            id: '49135',
            name: 'Banane BIO',
            price: 0.49,
            packPrice: null,
            unitPrice: 0.49,
            unitNotation: 'kg',
            brand: null,
            bio: true,
            onSale: false,
            saleRate: null,
            inStock: true,
            stockQuantity: null,
            sellingMethod: null,
            maxQuantityByOrder: null,
            picture: null,
            categoryIds: [74, 547],
            categories: ['Fruits exotiques', 'Fruits BIO'],
          },
        ],
        categoryId: null,
        categoryName: null,
        filteredCount: null,
        scannedCount: null,
      }),
      browseCategories: async () => ({
        mode: 'roots',
        parent: null,
        items: [
          { id: 71, name: 'Primeur', productCount: 208, hasChildren: true },
          { id: 4441, name: 'Epicerie sucrée', productCount: 250, hasChildren: true },
        ],
        totalCount: 59,
        truncated: false,
        hint: 'Pass an id as parentId to see subcategories, or use it as categoryId in search_products.',
      }),
      getCart: async () => cart,
      prepareCheckout: async (postalCode: string) => ({
        cart,
        coverage: {
          covered: true,
          cityName: 'Paris',
          postalCode,
          shippingFee: 3.9,
          freeShippingFrom: 50,
          paidShippingFrom: 25,
        },
        recommendedSlot: {
          key: 'dqp',
          timestamp: null,
          text: 'Dès que possible',
          shortText: null,
          fee: 3.9,
          initialFee: 3.9,
          minFreeFee: 50,
          minPaidFee: 25,
          isSpeed: false,
          isFree: false,
          cashAllowed: false,
          maxDeliveryTime: 265,
          reachesFreeShipping: false,
        },
        availableSlots: [],
        stockWarnings: null,
        basketUrl: 'https://www.labellevie.com/panier',
        paymentExecuted: false,
        notes: ['Payment is not automated: review and pay for the order yourself on labellevie.com.'],
      }),
    },
  };
});

vi.mock('../../src/runtime', () => ({
  withClient: (_identity: string, fn: (c: unknown) => Promise<unknown>) => fn(fakeClient),
}));

// Imported after vi.mock so registerTools binds to the mocked runtime.
const { registerTools, outputSchemas } = await import('../../src/tools');

// The contract runs against the in-memory store, even when Redis env vars are set.
const KV_VARS = ['KV_REST_API_URL', 'KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'];
const savedKv = Object.fromEntries(KV_VARS.map((k) => [k, process.env[k]]));

const EXPECTED_TOOLS = [
  'search_products',
  'browse_categories',
  'view_cart',
  'add_to_cart',
  'remove_from_cart',
  'empty_cart',
  'check_postal_coverage',
  'get_delivery_slots',
  'verify_promo',
  'list_recent_orders',
  'list_usual_products',
  'reorder',
  'get_order_products',
  'list_favorites',
  'add_to_favorites',
  'remove_from_favorites',
  'prepare_checkout',
  'connect_account',
  'connection_status',
  'disconnect_account',
];

async function connect() {
  const server = new McpServer(
    { name: 'labellevie-mcp', version: '0.2.0' },
    { capabilities: { tools: {} } },
  );
  registerTools(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'contract-test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

describe('MCP tool contract', () => {
  let client: Client;
  let tools: Awaited<ReturnType<Client['listTools']>>['tools'];

  beforeAll(async () => {
    for (const k of KV_VARS) delete process.env[k];
    // The `connect`-gated tools check for a stored connection before touching the
    // (mocked) client, so give the static-token identity one in the in-memory store.
    setSessionStore(null);
    await saveConnection(STATIC_TOKEN_IDENTITY, {
      lbvEmail: 'shopper@example.com',
      creds: { iv: 'aa', tag: 'bb', ciphertext: 'cc' },
      jar: { cookies: [] },
      connectedAt: 1700000000000,
      lastUsedAt: 1700000000000,
    });
    client = await connect();
    tools = (await client.listTools()).tools;
  });

  afterAll(() => {
    setSessionStore(null);
    for (const k of KV_VARS) {
      if (savedKv[k] === undefined) delete process.env[k];
      else process.env[k] = savedKv[k];
    }
  });

  it('exposes exactly the expected tool set', () => {
    expect(tools.map((t) => t.name).sort()).toEqual([...EXPECTED_TOOLS].sort());
  });

  it('exposes NO tool that places or pays for an order (guardrail)', () => {
    for (const t of tools) {
      expect(t.name).not.toMatch(/pay|place[_-]?order|submit[_-]?order|checkout[_-]?pay/i);
    }
  });

  it('documents that prepare_checkout does not pay', () => {
    const checkout = tools.find((t) => t.name === 'prepare_checkout');
    expect(checkout?.description ?? '').toMatch(/does NOT (place or )?pay/i);
  });

  it('annotates every tool, flagging read-only and destructive ones', () => {
    for (const t of tools) {
      expect(t.annotations, t.name).toBeDefined();
      expect(typeof t.annotations?.readOnlyHint, t.name).toBe('boolean');
    }
    const readOnly = tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name).sort();
    expect(readOnly).toEqual(
      [
        'browse_categories',
        'check_postal_coverage',
        'connection_status',
        'get_delivery_slots',
        'get_order_products',
        'list_favorites',
        'list_recent_orders',
        'list_usual_products',
        'prepare_checkout',
        'search_products',
        'verify_promo',
        'view_cart',
      ].sort(),
    );
    const destructive = tools.filter((t) => t.annotations?.destructiveHint).map((t) => t.name).sort();
    expect(destructive).toEqual(['disconnect_account', 'empty_cart', 'remove_from_cart', 'remove_from_favorites']);
  });

  it('gives every tool a JSON-Schema object input', () => {
    for (const t of tools) {
      expect(t.inputSchema.type).toBe('object');
    }
    const search = tools.find((t) => t.name === 'search_products');
    expect(search?.inputSchema.properties).toHaveProperty('query');
    expect(search?.inputSchema.properties).toHaveProperty('categoryId');
    expect(search?.inputSchema.required).toContain('query');
    expect(search?.inputSchema.required ?? []).not.toContain('categoryId');
    const browse = tools.find((t) => t.name === 'browse_categories');
    expect(browse?.inputSchema.properties).toHaveProperty('parentId');
    expect(browse?.inputSchema.properties).toHaveProperty('query');
    expect(browse?.inputSchema.required ?? []).not.toContain('parentId');
    expect(browse?.inputSchema.required ?? []).not.toContain('query');
    const add = tools.find((t) => t.name === 'add_to_cart');
    expect(add?.inputSchema.properties).toHaveProperty('productId');
    const order = tools.find((t) => t.name === 'get_order_products');
    expect(order?.inputSchema.required).toContain('orderId');
    const favorites = tools.find((t) => t.name === 'list_favorites');
    expect(favorites?.inputSchema.properties).toHaveProperty('listId');
    expect(favorites?.inputSchema.required ?? []).not.toContain('listId');
    const favorite = tools.find((t) => t.name === 'add_to_favorites');
    expect(favorite?.inputSchema.required).toContain('productId');
    expect(favorite?.inputSchema.required ?? []).not.toContain('listId');
    expect(favorite?.inputSchema.required ?? []).not.toContain('listName');
    const unfavorite = tools.find((t) => t.name === 'remove_from_favorites');
    expect(unfavorite?.inputSchema.required).toContain('productId');
    expect(unfavorite?.inputSchema.required ?? []).not.toContain('listId');
  });

  it('declares an output schema for every tool, so clients can read structuredContent', () => {
    for (const t of tools) {
      expect(t.outputSchema, t.name).toBeDefined();
      expect(t.outputSchema?.type, t.name).toBe('object');
    }
    const checkout = tools.find((t) => t.name === 'prepare_checkout');
    expect(checkout?.outputSchema?.properties).toHaveProperty('paymentExecuted');
    const search = tools.find((t) => t.name === 'search_products');
    expect(search?.outputSchema?.properties).toHaveProperty('products');
  });

  it('accepts a valid promo whose answer has no message (message: null)', () => {
    const promo = parsePromo('BIENVENUE', { valid: true, discount: 5 });
    expect(promo.message).toBeNull();
    expect(outputSchemas.verify_promo.safeParse(promo).success).toBe(true);
  });

  it('answers a gated tool with connected:false (not an output-validation error) when no account is linked', async () => {
    setSessionStore(null);
    try {
      const res = await client.callTool({ name: 'list_favorites', arguments: {} });
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent).toMatchObject({ connected: false });
      expect(JSON.stringify(res.content)).not.toContain('validation');
    } finally {
      await saveConnection(STATIC_TOKEN_IDENTITY, {
        lbvEmail: 'shopper@example.com',
        creds: { iv: 'aa', tag: 'bb', ciphertext: 'cc' },
        jar: { cookies: [] },
        connectedAt: 1700000000000,
        lastUsedAt: 1700000000000,
      });
    }
  });

  it('list_recent_orders reports item counts and points at get_order_products', async () => {
    const res = await client.callTool({ name: 'list_recent_orders', arguments: {} });
    expect(res.isError).toBeFalsy();
    const text = JSON.stringify(res.content);
    expect(text).toContain('[1001] 2025-03-03 — 24 product(s)');
    expect(text).toContain('get_order_products');
    expect(res.structuredContent).toMatchObject({ orders: [{ id: '1001', itemCount: 24 }] });
  });

  it('list_usual_products shows price, unit and aisle', async () => {
    const res = await client.callTool({ name: 'list_usual_products', arguments: {} });
    expect(res.isError).toBeFalsy();
    expect(JSON.stringify(res.content)).toContain('[49135] Banane BIO — €0.49 / kg (Le primeur)');
  });

  it('get_order_products flags unavailable products', async () => {
    const res = await client.callTool({ name: 'get_order_products', arguments: { orderId: '1001' } });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ orderId: '1001', count: 2, unavailableCount: 1, total: 15.74 });
    const text = JSON.stringify(res.content);
    expect(text).toContain('[49135] Banane BIO ×1 — €0.49 / kg');
    expect(text).toContain('[424242] Produit retiré ×2 — — — UNAVAILABLE');
  });

  it('list_favorites returns every list with its products', async () => {
    const res = await client.callTool({ name: 'list_favorites', arguments: {} });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      truncated: false,
      lists: [{ id: '7', name: 'Mes favoris', productCount: 1 }],
    });
    expect(JSON.stringify(res.content)).toContain('Banane BIO');
  });

  it('list_favorites gives the id of every list beyond the 10 it expands', async () => {
    vi.spyOn(fakeClient, 'listFavorites').mockResolvedValueOnce({
      lists: [],
      truncated: true,
      unexpanded: [{ id: '42', name: 'Apéro', type: 'default', order: 11, productIds: ['1', '2'] }],
    });
    const res = await client.callTool({ name: 'list_favorites', arguments: {} });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      truncated: true,
      unexpanded: [{ id: '42', name: 'Apéro', type: 'default', productCount: 2 }],
    });
    expect(JSON.stringify(res.content)).toContain('Apéro (id 42) — 2 product(s)');
  });

  it('add_to_favorites reports the list it used and whether it created it', async () => {
    const res = await client.callTool({ name: 'add_to_favorites', arguments: { productId: '49135' } });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      productId: '49135',
      list: { id: '7', name: 'Mes favoris' },
      created: true,
      alreadyPresent: false,
      productCount: 1,
    });
    expect(JSON.stringify(res.content)).toContain('list created');
  });

  it('remove_from_favorites lists the affected lists', async () => {
    const res = await client.callTool({ name: 'remove_from_favorites', arguments: { productId: '49135' } });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ productId: '49135', removedFrom: [{ id: '7' }] });
    const [first] = res.content as { type: string; text?: string }[];
    expect(first.text).toContain('Removed product 49135 from "Mes favoris" (id 7)');
  });

  it('search_products returns structured results', async () => {
    const res = await client.callTool({ name: 'search_products', arguments: { query: 'banane' } });
    expect(res.structuredContent).toMatchObject({ found: 119, perPage: 10 });
    expect(res.isError).toBeFalsy();
  });

  it('browse_categories returns the taxonomy listing', async () => {
    const res = await client.callTool({ name: 'browse_categories', arguments: {} });
    expect(res.structuredContent).toMatchObject({ mode: 'roots', totalCount: 59 });
    expect(JSON.stringify(res.content)).toContain('Primeur');
    expect(res.isError).toBeFalsy();
  });

  it('prepare_checkout returns paymentExecuted:false and a non-payment notice', async () => {
    const res = await client.callTool({ name: 'prepare_checkout', arguments: { postalCode: '75011' } });
    expect(res.structuredContent).toMatchObject({ paymentExecuted: false });
    expect(JSON.stringify(res.content)).toContain('Payment is not automated');
  });
});
