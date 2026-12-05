import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { LbvClient } from '../../src/lbv/client';
import { LbvBudgetError } from '../../src/lbv/errors';
import {
  buildCreateListPayload,
  buildFavoriteListPath,
  buildFavoriteListProductPath,
  buildFavoriteListProductsPath,
  buildFavoriteProductPayload,
  describeLists,
  findListByName,
  normalizeListName,
  parseFavoriteListProducts,
  parseFavoriteLists,
} from '../../src/lbv/favorites';

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8'));

const listsJson = fixture('favorites-lists.json');
const listProductsJson = fixture('favorites-list-products.json');

describe('favorites paths and payloads', () => {
  it('builds the Backbone resource paths', () => {
    expect(buildFavoriteListPath(501)).toBe('/favorites-lists/501');
    expect(buildFavoriteListProductsPath('501')).toBe('/favorites-lists/501/products');
    expect(buildFavoriteListProductPath(501, 19967)).toBe('/favorites-lists/501/products/19967');
    expect(buildFavoriteListProductPath('a/b', 'c d')).toBe('/favorites-lists/a%2Fb/products/c%20d');
  });

  it('sends numeric ids as numbers, like the browser', () => {
    expect(buildFavoriteProductPayload('501', '19967')).toEqual({ id: 501, product_id: 19967 });
    expect(buildFavoriteProductPayload('abc', 5)).toEqual({ id: 'abc', product_id: 5 });
    expect(buildCreateListPayload('Courses', 2)).toEqual({ name: 'Courses', order: 2 });
  });
});

describe('parseFavoriteLists', () => {
  it('reads the captured /favorites-lists payload', () => {
    const lists = parseFavoriteLists(listsJson);
    expect(lists).toHaveLength(2);
    expect(lists[0]).toEqual({
      id: '501',
      name: 'Mes favoris',
      type: 'first',
      order: 0,
      productIds: ['19967', '81991', '97457', '39495'],
    });
    expect(lists[1].name).toBe('Courses de la semaine');
    expect(lists[1].productIds).toEqual(['19967', '81991']);
  });

  it('accepts a { lists: [...] } container and skips rows without an id', () => {
    expect(parseFavoriteLists({ lists: [{ id: 9, name: 'X' }, { name: 'no id' }] })).toEqual([
      { id: '9', name: 'X', type: null, order: null, productIds: [] },
    ]);
    expect(parseFavoriteLists('<html>')).toEqual([]);
  });
});

describe('parseFavoriteListProducts', () => {
  it('reads the captured /favorites-lists/{id}/products payload', () => {
    const products = parseFavoriteListProducts(listProductsJson);
    expect(products).toHaveLength(4);
    expect(products[0]).toEqual({
      productId: '19967',
      name: 'Comté râpé AOP au lait cru BIO, 34 % MG, Lait Plaisirs (140 g)',
      quantity: 1,
      price: 4.85,
      unit: null,
      available: true,
    });
  });

  it('accepts bare rows without an expanded product', () => {
    expect(parseFavoriteListProducts([{ list_id: 1, product_id: 42, quantity: 2 }])).toEqual([
      { productId: '42', name: null, quantity: 2, price: null, unit: null, available: null },
    ]);
  });

  it('flags a withdrawn product (product: null) as unavailable', () => {
    const [row] = parseFavoriteListProducts({
      products: [{ product_id: 7, selling_name: 'Ancien produit', product: null }],
    });
    expect(row).toEqual({
      productId: '7',
      name: 'Ancien produit',
      quantity: 1,
      price: null,
      unit: null,
      available: false,
    });
  });
});

describe('list name matching', () => {
  it('normalizes case, accents and whitespace', () => {
    expect(normalizeListName('  Mes   Favoris ')).toBe('mes favoris');
    expect(normalizeListName('Épicerie sucrée')).toBe('epicerie sucree');
  });

  it('finds a list by its normalized name', () => {
    const lists = parseFavoriteLists(listsJson);
    expect(findListByName(lists, 'mes favoris')?.id).toBe('501');
    expect(findListByName(lists, 'COURSES DE LA SEMAINE ')?.id).toBe('502');
    expect(findListByName(lists, 'Noël')).toBeUndefined();
  });

  it('describes lists for error messages', () => {
    expect(describeLists([])).toBe('none');
    expect(describeLists(parseFavoriteLists(listsJson))).toBe(
      'Mes favoris (id 501), Courses de la semaine (id 502)',
    );
  });
});

describe('LbvClient.listFavorites', () => {
  const list = (n: number) => ({ id: String(n), name: `L${n}`, type: 'default', order: n, productIds: [String(n)] });

  it('expands the first 5 lists and returns the rest by id, without fetching their products', async () => {
    const client = new LbvClient();
    vi.spyOn(client, 'listFavoriteLists').mockResolvedValue(Array.from({ length: 7 }, (_, i) => list(i + 1)));
    const fetchProducts = vi.spyOn(client, 'getFavoriteListProducts').mockResolvedValue([]);

    const result = await client.listFavorites();

    expect(result.lists.map((l) => l.id)).toEqual(['1', '2', '3', '4', '5']);
    expect(result.truncated).toBe(true);
    expect(result.unexpanded.map((l) => l.id)).toEqual(['6', '7']);
    expect(fetchProducts).toHaveBeenCalledTimes(5);
  });

  it('reports nothing unexpanded at or under the cap', async () => {
    const client = new LbvClient();
    vi.spyOn(client, 'listFavoriteLists').mockResolvedValue([list(1), list(2)]);
    vi.spyOn(client, 'getFavoriteListProducts').mockResolvedValue([]);

    expect(await client.listFavorites()).toMatchObject({ truncated: false, unexpanded: [] });
  });
});

describe('LbvClient.removeFromFavorites out of time part-way', () => {
  it('names the lists it already changed and the one whose outcome is unknown', async () => {
    const client = new LbvClient();
    const both = [
      { id: '1', name: 'Courses', type: 'default', order: 0, productIds: ['9'] },
      { id: '2', name: 'Apéro', type: 'default', order: 1, productIds: ['9'] },
    ];
    vi.spyOn(client, 'listFavoriteLists').mockResolvedValue(both);
    const http = (client as unknown as { http: { sendJson: (...a: unknown[]) => Promise<unknown> } }).http;
    vi.spyOn(http, 'sendJson')
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new LbvBudgetError(buildFavoriteListProductPath('2', '9'), 50_000, true));

    const err = await client.removeFromFavorites('9').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LbvBudgetError);
    expect((err as Error).message).toContain('Already removed from: "Courses" (id 1)');
    expect((err as Error).message).toContain('"Apéro" (id 2) may or may not have gone through');
  });
});

describe('LbvClient.removeFromFavorites before sending', () => {
  it('says the next list was not attempted when the deadline came before sending', async () => {
    const client = new LbvClient();
    vi.spyOn(client, 'listFavoriteLists').mockResolvedValue([
      { id: '1', name: 'Courses', type: 'default', order: 0, productIds: ['9'] },
      { id: '2', name: 'Apéro', type: 'default', order: 1, productIds: ['9'] },
    ]);
    const http = (client as unknown as { http: { sendJson: (...a: unknown[]) => Promise<unknown> } }).http;
    vi.spyOn(http, 'sendJson')
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new LbvBudgetError(buildFavoriteListProductPath('2', '9'), 50_000, false));
    const err = await client.removeFromFavorites('9').catch((e: unknown) => e);
    expect((err as Error).message).toContain('Already removed from: "Courses" (id 1)');
    expect((err as Error).message).toContain('"Apéro" (id 2) was not attempted');
  });
});

describe('LbvClient.removeFromFavorites when a re-login runs out of time', () => {
  it('does not claim the DELETE was unsent when the unsent request was the login', async () => {
    const client = new LbvClient();
    vi.spyOn(client, 'listFavoriteLists').mockResolvedValue([
      { id: '1', name: 'Courses', type: 'default', order: 0, productIds: ['9'] },
      { id: '2', name: 'Apéro', type: 'default', order: 1, productIds: ['9'] },
    ]);
    const http = (client as unknown as { http: { sendJson: (...a: unknown[]) => Promise<unknown> } }).http;
    vi.spyOn(http, 'sendJson')
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new LbvBudgetError('/connexion', 50_000, false));
    const err = await client.removeFromFavorites('9').catch((e: unknown) => e);
    expect((err as Error).message).toContain('"Apéro" (id 2) may or may not have gone through');
  });
});
