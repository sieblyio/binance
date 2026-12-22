/* eslint-disable @typescript-eslint/no-explicit-any */
import axios, {
  AxiosError,
  AxiosRequestConfig,
  AxiosResponse,
  Method,
} from 'axios';
// NOTE: https.Agent is Node.js-only and not available in browser environments
// Browser builds (via webpack) exclude this module - see webpack.config.js fallback settings
import https from 'https';

import { BinanceBaseUrlKey } from '../types/shared';
import Beautifier from './beautifier';
import {
  assertCustomFetchFnParamsSupported,
  CustomFetchFnResult,
  generateNewOrderId,
  GenericAPIResponse,
  getOrderIdPrefix,
  getRestBaseUrl,
  getRESTRequestSignature,
  getTestnetBaseUrlKey,
  RestClientOptions,
  sendCustomFetchFn,
  serialiseParams,
} from './requestUtils';
//import { checkWebCryptoAPISupported } from './webCryptoAPI';

type ApiLimitHeader =
  | 'x-mbx-used-weight'
  | 'x-mbx-used-weight-1m'
  | 'x-sapi-used-ip-weight-1m'
  | 'x-mbx-order-count-1s'
  | 'x-mbx-order-count-10s'
  | 'x-mbx-order-count-1m'
  | 'x-mbx-order-count-1h'
  | 'x-mbx-order-count-1d';

export default abstract class BaseRestClient {
  private timeOffset: number = 0;

  private syncTimePromise: null | Promise<void>;

  private options: RestClientOptions;

  private baseUrl: string;

  private globalRequestOptions: AxiosRequestConfig;

  private key: string | undefined;

  private secret: string | undefined;

  private baseUrlKey: BinanceBaseUrlKey;

  private beautifier: Beautifier | undefined;

  public apiLimitTrackers: Record<ApiLimitHeader, number>;

  public apiLimitLastUpdated: number;

  constructor(
    baseUrlKey: BinanceBaseUrlKey,
    options: RestClientOptions = {},
    requestOptions: AxiosRequestConfig = {},
  ) {
    this.options = {
      recvWindow: 5000,
      // how often to sync time drift with binance servers
      syncIntervalMs: 3600000,
      // if true, we'll throw errors if any params are undefined
      strictParamValidation: false,
      // disable the time sync mechanism by default
      disableTimeSync: true,
      // throw exceptions by default. If this is set to false, they are simply returned
      // throwExceptions: true,
      ...options,

      api_key: options?.api_key?.replace(/\\n/g, '\n'),
      api_secret: options?.api_secret?.replace(/\\n/g, '\n'),
    };

    const hasCustomFetchFn = typeof this.options.customFetchFn === 'function';
    this.globalRequestOptions = {
      // in ms == 5 minutes by default
      timeout: 1000 * 60 * 5,
      headers: {
        // 'content-type': 'application/x-www-form-urlencoded';
      },
      // custom request options based on axios specs - see: https://github.com/axios/axios#request-config
      // With customFetchFn, axios-only settings are ignored, except timeout.
      ...(hasCustomFetchFn
        ? { timeout: requestOptions.timeout ?? 1000 * 60 * 5 }
        : requestOptions),
    };

    // If enabled, configure a https agent with keepAlive enabled
    // NOTE: This is Node.js-only functionality. In browser environments, this code is skipped
    // as the 'https' module is excluded via webpack fallback configuration.
    // Browser connection pooling is handled automatically by the browser itself.
    if (this.options.keepAlive && !hasCustomFetchFn) {
      // Extract existing https agent parameters, if provided, to prevent the keepAlive flag from overwriting an existing https agent completely
      const existingHttpsAgent = this.globalRequestOptions.httpsAgent as
        | https.Agent
        | undefined;
      const existingAgentOptions = existingHttpsAgent?.options || {};

      // For more advanced configuration, raise an issue on GitHub or use the "networkOptions"
      // parameter to define a custom httpsAgent with the desired properties
      this.globalRequestOptions.httpsAgent = new https.Agent({
        ...existingAgentOptions,
        keepAlive: true,
        keepAliveMsecs: this.options.keepAliveMsecs,
      });
    }

    this.key = this.options.api_key;
    this.secret = this.options.api_secret;

    if (this.key) {
      if (!this.globalRequestOptions.headers) {
        this.globalRequestOptions.headers = {};
      }
      this.globalRequestOptions.headers['X-MBX-APIKEY'] = this.key;
    }

    const derivedBaseUrlKey = this.options.baseUrlKey || baseUrlKey;
    this.baseUrlKey = options.testnet
      ? getTestnetBaseUrlKey(derivedBaseUrlKey)
      : derivedBaseUrlKey;

    this.baseUrl = getRestBaseUrl(this.baseUrlKey, this.options);

    if (this.key && !this.secret) {
      throw new Error(
        'API Key & Secret are both required for private enpoints',
      );
    }

    //  WebCryptoAPI feature
    /*
    if (this.key && this.secret) {
      // Provide a user friendly error message if the user is using an outdated Node.js version (where Web Crypto API is not available).
      // A few users have been caught out by using the end-of-life Node.js v18 release.
      checkWebCryptoAPISupported();
    } */

    if (this.options.disableTimeSync !== true) {
      this.syncTime();
      setInterval(this.syncTime.bind(this), +this.options.syncIntervalMs!);
    }

    if (this.options.beautifyResponses) {
      this.beautifier = new Beautifier({ warnKeyMissingInMap: false });
    }

    this.syncTimePromise = null;

    this.apiLimitTrackers = {
      'x-mbx-used-weight': 0,
      'x-mbx-used-weight-1m': 0,
      'x-sapi-used-ip-weight-1m': 0,
      'x-mbx-order-count-1s': 0,
      'x-mbx-order-count-10s': 0,
      'x-mbx-order-count-1m': 0,
      'x-mbx-order-count-1h': 0,
      'x-mbx-order-count-1d': 0,
    };
  }

  abstract getServerTime(
    baseUrlKeyOverride?: BinanceBaseUrlKey,
  ): Promise<number>;

  public getBaseUrlKey(): BinanceBaseUrlKey {
    return this.baseUrlKey;
  }

  /**
   * Get the correct prefix for this product group (e.g. spot, margin, futures) to be used when generating a custom order ID (e.g. `newClientOrderId`).
   *
   * @returns The prefix that should be used when any custom order ID is included with an order (e.g. `newClientOrderId`). The prefix will always be 10 characters long.
   */
  public getOrderIdPrefix(): string {
    return `x-${getOrderIdPrefix(this.getBaseUrlKey(), 'v3')}`;
  }

  /**
   * @returns A randomly generated custom order ID that can be used when sending an order to the API. Typically used with the custom order ID parameter, such as `newClientOrderId`.
   */
  public generateNewOrderId(): string {
    return generateNewOrderId(this.getBaseUrlKey());
  }

  public getRateLimitStates(): Record<ApiLimitHeader, number> & {
    lastUpdated: number;
  } {
    return {
      ...this.apiLimitTrackers,
      lastUpdated: this.apiLimitLastUpdated,
    };
  }

  /**
   * Return time sync offset, automatically set if time sync is enabled. A higher offset means system clock is behind server time.
   */
  public getTimeOffset(): number {
    return this.timeOffset;
  }

  public setTimeOffset(value: number) {
    this.timeOffset = value;
  }

  public get(endpoint: string, params?: any): GenericAPIResponse {
    return this._call('GET', endpoint, params);
  }

  public getForBaseUrl(
    endpoint: string,
    baseUrlKey: BinanceBaseUrlKey,
    params?: any,
  ): GenericAPIResponse {
    const baseUrl = getRestBaseUrl(baseUrlKey, {});
    return this._call('GET', endpoint, params, false, baseUrl);
  }

  public getPrivate(endpoint: string, params?: any): GenericAPIResponse {
    return this._call('GET', endpoint, params, true);
  }

  public post(endpoint: string, params?: any): GenericAPIResponse {
    return this._call('POST', endpoint, params);
  }

  public postPrivate(endpoint: string, params?: any): GenericAPIResponse {
    return this._call('POST', endpoint, params, true);
  }

  public put(endpoint: string, params?: any): GenericAPIResponse {
    return this._call('PUT', endpoint, params);
  }

  public putPrivate(endpoint: string, params?: any): GenericAPIResponse {
    return this._call('PUT', endpoint, params, true);
  }

  public delete(endpoint: string, params?: any): GenericAPIResponse {
    return this._call('DELETE', endpoint, params);
  }

  public deletePrivate(endpoint: string, params?: any): GenericAPIResponse {
    return this._call('DELETE', endpoint, params, true);
  }

  /**
   * @private Make a HTTP request to a specific endpoint. Private endpoints are automatically signed.
   */
  public async _call(
    method: Method,
    endpoint: string,
    params?: any,
    isPrivate?: boolean,
    baseUrlOverride?: string,
  ): GenericAPIResponse {
    const timestamp = Date.now() + (this.getTimeOffset() || 0);

    if (isPrivate && (!this.key || !this.secret)) {
      throw new Error(
        'Private endpoints require api and private keys to be set',
      );
    }

    // Validate before signing/serialisation can coerce binary values into strings.
    if (typeof this.options.customFetchFn === 'function') {
      assertCustomFetchFnParamsSupported(params);
    }

    // Handles serialisation of params into query string (url?key1=value1&key2=value2), handles encoding of values, adds timestamp and signature to request.
    const { serialisedParams, signature, requestBody } =
      await getRESTRequestSignature(
        params,
        this.options,
        this.key,
        this.secret,
        timestamp,
      );

    const baseUrl = baseUrlOverride || this.baseUrl;

    const options: AxiosRequestConfig & { url: string; json: boolean } = {
      ...this.globalRequestOptions,
      url: [baseUrl, endpoint].join('/'),
      method: method,
      json: true,
    };

    if (isPrivate) {
      options.url +=
        '?' + [serialisedParams, 'signature=' + signature].join('&');
    } else if (method === 'GET' || method === 'DELETE') {
      options.params = params;
    } else {
      options.data = serialiseParams(
        requestBody,
        this.options.strictParamValidation,
        true,
      );
    }

    // console.log(
    //   'sending request: ',
    //   JSON.stringify(
    //     {
    //       serialisedParams,
    //       requestBody,
    //       signature,
    //       reqOptions: options,
    //       reqParams: params,
    //     },
    //     null,
    //     2,
    //   ),
    // );

    let request: Promise<CustomFetchFnResult | AxiosResponse>;
    if (typeof this.options.customFetchFn === 'function') {
      const fetchFn = this.options.customFetchFn;
      const headers = { ...options.headers };
      if (
        options.data !== undefined &&
        !Object.entries(headers).some(
          ([key, value]) =>
            key.toLowerCase() === 'content-type' && value != null,
        )
      ) {
        // Binance bodies are serialised to a form-encoded string (axios would default to the same).
        headers['content-type'] =
          typeof options.data === 'string'
            ? 'application/x-www-form-urlencoded'
            : 'application/json';
      }

      // Await fetch outside the parsing catch so caller-supplied errors retain identity.
      const response = await sendCustomFetchFn(fetchFn, {
        url: axios.getUri({ url: options.url, params: options.params }),
        method: options.method,
        headers,
        data: options.data,
        timeout: options.timeout,
      });
      if (response.status < 200 || response.status >= 300) {
        this.parseException(
          {
            response,
            message: `Request failed with status code ${response.status}`,
          } as AxiosError<{ code: string; msg: string }>,
          options.url,
        );
      }
      request = Promise.resolve(response);
    } else {
      request = axios(options);
    }
    return request
      .then((response) => {
        this.updateApiLimitState(response.headers);
        if (response.status == 200) {
          return response.data;
        }

        throw response;
      })
      .then((response) => {
        if (!this.options.beautifyResponses || !this.beautifier) {
          return response;
        }

        // Fallback to original response if beautifier fails
        try {
          return this.beautifier.beautify(response, endpoint) || response;
        } catch (e) {
          console.error(
            'BaseRestClient response beautify failed: ',
            JSON.stringify({ response: response, error: e }),
          );
        }
        return response;
      })
      .catch((e) => this.parseException(e, options.url));
  }

  /**
   * @private generic handler to parse request exceptions
   */
  private parseException(
    e: AxiosError<{ code: string; msg: string }>,
    url: string,
  ): unknown {
    const { response, request, message } = e;

    if (response && response.headers) {
      this.updateApiLimitState(response.headers);
    }

    if (this.options.parseExceptions === false) {
      throw e;
    }

    // Something happened in setting up the request that triggered an Error
    if (!response) {
      if (!request) {
        throw message;
      }

      // Preserve non-Axios values thrown by response processing.
      if (!axios.isAxiosError(e)) {
        throw e;
      }

      // request made but no response received.
      // Throw a fresh AxiosError so axios.isAxiosError() still holds, without
      // the original config, request or cause (signed headers, keys, URLs).
      const redactedError = new AxiosError(e.message, e.code);
      redactedError.stack = e.stack;
      throw Object.assign(redactedError, {
        requestOptions: this.getDiagnosticRequestOptions(),
      });
    }

    // The request was made and the server responded with a status code
    // that falls out of the range of 2xx
    throw {
      code: response.data?.code,
      message: response.data?.msg,
      body: response.data,
      headers: response.headers,
      requestUrl: url,
      requestBody: request?.body,
      requestOptions: {
        ...this.options,
        api_key: undefined,
        api_secret: undefined,
      },
    };
  }

  private getDiagnosticRequestOptions() {
    // Only include known diagnostic settings. Credentials, custom signers,
    // URLs (which may contain credentials), and unknown options must not leak.
    return {
      testnet: this.options.testnet,
      demoTrading: this.options.demoTrading,
      recvWindow: this.options.recvWindow,
      disableTimeSync: this.options.disableTimeSync,
      keepAlive: this.options.keepAlive,
      keepAliveMsecs: this.options.keepAliveMsecs,
      syncIntervalMs: this.options.syncIntervalMs,
      strictParamValidation: this.options.strictParamValidation,
      parseExceptions: this.options.parseExceptions,
      beautifyResponses: this.options.beautifyResponses,
      filterUndefinedParams: this.options.filterUndefinedParams,
    };
  }

  private updateApiLimitState(responseHeaders: Record<string, any>) {
    const delta: Record<string, any> = {};
    for (const headerKey in this.apiLimitTrackers) {
      const headerValue = responseHeaders[headerKey];
      const value = parseInt(headerValue);
      if (headerValue !== undefined && !isNaN(value)) {
        // TODO: track last seen by key? insetad of all? some keys not returned by some endpoints more useful in estimating whether reset should've happened
        this.apiLimitTrackers[headerKey] = value;
        delta[headerKey] = {
          updated: true,
          valueParsed: value,
          valueRaw: headerValue,
        };
      } else {
        delta[headerKey] = {
          updated: false,
          valueParsed: value,
          valueRaw: headerValue,
        };
      }
    }
    // console.log('responseHeaders: ', requestedUrl);
    // console.table(responseHeaders);
    // console.table(delta);
    this.apiLimitLastUpdated = new Date().getTime();
  }

  /**
   * Trigger time sync and store promise
   */
  public syncTime(): Promise<void> {
    if (this.options.disableTimeSync === true) {
      return Promise.resolve();
    }

    if (this.syncTimePromise !== null) {
      return this.syncTimePromise;
    }

    this.syncTimePromise = this.fetchTimeOffset().then((offset) => {
      this.timeOffset = offset;
      this.syncTimePromise = null;
    });

    return this.syncTimePromise;
  }

  /**
   * Estimate drift based on client<->server latency
   */
  async fetchTimeOffset(): Promise<number> {
    try {
      const start = Date.now();
      const serverTime = await this.getServerTime();
      const end = Date.now();

      const avgDrift = (end - start) / 2;
      return Math.ceil(serverTime - end + avgDrift);
    } catch (e) {
      console.error('Failed to fetch get time offset: ', e);
      return 0;
    }
  }
}
