import axios from 'axios';

import { MainClient, USDMClient } from '../src';
import type { ExchangeInfoParams } from '../src/types/spot';

describe.each(['axios', 'custom fetch'])(
  'getExchangeInfo (%s)',
  (transport) => {
    const makeClient = () => {
      const urls: URL[] = [];
      const client = new MainClient(
        {
          disableTimeSync: true,
          ...(transport === 'custom fetch' && {
            customFetchFn: async (url: string) => {
              urls.push(new URL(url));
              return new Response('{}', { status: 200 });
            },
          }),
        },
        {
          adapter: async (config) => {
            urls.push(new URL(axios.getUri(config)));
            return {
              data: {},
              status: 200,
              statusText: 'OK',
              headers: {},
              config,
            };
          },
        },
      );
      return { client, urls };
    };

    const cases: Array<
      [string, ExchangeInfoParams | undefined, Record<string, string>]
    > = [
      ['no params', undefined, {}],
      ['single symbol', { symbol: 'BTCUSDT' }, { symbol: 'BTCUSDT' }],
      [
        'multiple symbols',
        { symbols: ['BTCUSDT', 'ETHUSDT'] },
        { symbols: '["BTCUSDT","ETHUSDT"]' },
      ],
      [
        'single symbol takes precedence',
        {
          symbol: 'BTCUSDT',
          symbols: ['ETHUSDT'],
          permissions: ['SPOT'],
          symbolStatus: 'TRADING',
          showPermissionSets: false,
        },
        { symbol: 'BTCUSDT', showPermissionSets: 'false' },
      ],
      [
        'multiple symbols suppress incompatible filters',
        {
          symbols: ['BTCUSDT'],
          permissions: 'SPOT',
          symbolStatus: 'HALT',
          showPermissionSets: true,
        },
        { symbols: '["BTCUSDT"]', showPermissionSets: 'true' },
      ],
      [
        'empty symbol falls back to symbols',
        { symbol: '', symbols: ['BTCUSDT'] },
        { symbols: '["BTCUSDT"]' },
      ],
      ['permission string', { permissions: 'SPOT' }, { permissions: 'SPOT' }],
      [
        'permission array and status',
        {
          permissions: ['MARGIN', 'LEVERAGED'],
          symbolStatus: 'TRADING',
          showPermissionSets: false,
        },
        {
          permissions: '["MARGIN","LEVERAGED"]',
          symbolStatus: 'TRADING',
          showPermissionSets: 'false',
        },
      ],
    ];

    it.each(cases)('%s', async (_label, params, expectedQuery) => {
      const { client, urls } = makeClient();
      await client.getExchangeInfo(params);
      expect(urls).toHaveLength(1);
      expect(urls[0].pathname).toBe('/api/v3/exchangeInfo');
      expect(Object.fromEntries(urls[0].searchParams)).toEqual(expectedQuery);
    });
  },
);

describe('USDM user order rate limits and force orders', () => {
  it('keeps the original rate limit method as an alias and force orders separate', async () => {
    const client = new USDMClient({ disableTimeSync: true });
    const rateLimits = [
      {
        rateLimitType: 'ORDERS',
        interval: 'MINUTE',
        intervalNum: 1,
        limit: 1200,
      },
    ];
    const getPrivate = jest
      .spyOn(client, 'getPrivate')
      .mockResolvedValue(rateLimits);

    await expect(client.getUserOrderRateLimits()).resolves.toEqual(rateLimits);
    expect(getPrivate).toHaveBeenLastCalledWith('fapi/v1/rateLimit/order');
    await expect(client.getUserForceOrders()).resolves.toEqual(rateLimits);
    expect(getPrivate).toHaveBeenLastCalledWith('fapi/v1/rateLimit/order');
    getPrivate.mockResolvedValue([]);
    await expect(client.getForceOrders({ symbol: 'BTCUSDT' })).resolves.toEqual(
      [],
    );
    expect(getPrivate).toHaveBeenLastCalledWith('fapi/v1/forceOrders', {
      symbol: 'BTCUSDT',
    });
  });
});
