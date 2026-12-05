import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GET } from '../../app/api/health/route';

describe('/api/health', () => {
  const saved = process.env.LBV_API_TOKEN;
  beforeEach(() => {
    process.env.LBV_API_TOKEN = 'health-test-token';
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.LBV_API_TOKEN;
    else process.env.LBV_API_TOKEN = saved;
  });

  it('answers only the status to an anonymous caller', async () => {
    const body = await (await GET(new Request('http://localhost/api/health'))).json();
    expect(body).toEqual({ status: 'ok', service: 'labellevie-mcp' });
  });

  it('hides the configuration from a wrong token too', async () => {
    const res = await GET(
      new Request('http://localhost/api/health', { headers: { authorization: 'Bearer nope' } }),
    );
    expect(await res.json()).not.toHaveProperty('config');
  });

  it('shows the configuration to a caller with a valid bearer token', async () => {
    const res = await GET(
      new Request('http://localhost/api/health', { headers: { authorization: 'Bearer health-test-token' } }),
    );
    const body = await res.json();
    expect(body.config).toMatchObject({ apiToken: true });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });
});
