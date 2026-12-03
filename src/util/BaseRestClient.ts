/* eslint-disable @typescript-eslint/no-explicit-any */
import axios, { AxiosError, AxiosRequestConfig, Method } from 'axios';
// NOTE: https.Agent is Node.js-only and not available in browser environments
// Browser builds (via webpack) exclude this module - see webpack.config.js fallback settings
import https from 'https';

import { BinanceBaseUrlKey } from '../types/shared';
import Beautifier from './beautifier';
import {
  CustomFetchRequestInit,
  generateNewOrderId,
  GenericAPIResponse,
  getOrderIdPrefix,
  getRestBaseUrl,
  getRESTRequestSignature,
  getTestnetBaseUrlKey,
  RestClientOptions,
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

    this.globalRequestOptions = {
      // in ms == 5 minutes by default
      timeout: 1000 * 60 * 5,
      headers: {
        // 'content-type': 'application/x-www-form-urlencoded';
      },
      // custom request options based on axios specs - see: https://github.com/axios/axios#request-config
      ...requestOptions,
    };

    // If enabled, configure a https agent with keepAlive enabled
    // NOTE: This is Node.js-only functionality. In browser environments, this code is skipped
    // as the 'https' module is excluded via webpack fallback configuration.
    // Browser connection pooling is handled automatically by the browser itself.
    if (this.options.keepAlive) {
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

  public getRateLimitStates() {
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
  ) {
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
    if (this.options.customFetch) {
      this.validateCustomFetchParams(params);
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
      ...(this.options.customFetch
        ? {
            timeout: this.globalRequestOptions.timeout,
            headers: this.key ? { 'X-MBX-APIKEY': this.key } : {},
          }
        : this.globalRequestOptions),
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

    // Fetch/network errors must reach the caller unchanged, outside parseException.
    const responsePromise = this.options.customFetch
      ? Promise.resolve(await this.fetchRequest(options))
      : axios(options);
    return responsePromise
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

  private validateCustomFetchParams(params: any, seen = new Set<object>()) {
    if (!params || typeof params !== 'object' || seen.has(params)) {
      return;
    }

    if (
      (typeof Buffer !== 'undefined' && Buffer.isBuffer(params)) ||
      (typeof Blob !== 'undefined' && params instanceof Blob) ||
      (typeof FormData !== 'undefined' && params instanceof FormData) ||
      params instanceof ArrayBuffer ||
      ArrayBuffer.isView(params) ||
      typeof params.pipe === 'function' ||
      typeof params.getReader === 'function' ||
      typeof params[Symbol.asyncIterator] === 'function'
    ) {
      throw new Error(
        'customFetch does not support binary/multipart request bodies; use the default axios transport for this endpoint',
      );
    }

    seen.add(params);
    for (const value of Object.values(params)) {
      this.validateCustomFetchParams(value, seen);
    }
  }

  private async fetchRequest(options: AxiosRequestConfig) {
    const headers: Record<string, string> = {
      Accept: 'application/json, text/plain, */*',
    };
    for (const [key, value] of Object.entries(options.headers || {})) {
      if (value !== undefined && value !== null && value !== false) {
        headers[key] = String(value);
      }
    }
    const body =
      typeof options.data === 'string'
        ? options.data
        : options.data === undefined
          ? undefined
          : JSON.stringify(options.data);
    if (
      !Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')
    ) {
      if (options.data !== undefined && typeof options.data !== 'string') {
        headers['content-type'] = 'application/json';
      } else if (['POST', 'PUT', 'PATCH'].includes(options.method!)) {
        headers['content-type'] = 'application/x-www-form-urlencoded';
      }
    }
    const init: CustomFetchRequestInit = {
      method: options.method!,
      headers,
      ...(body === undefined ? {} : { body }),
    };
    if (
      options.timeout &&
      typeof AbortSignal !== 'undefined' &&
      typeof AbortSignal.timeout === 'function'
    ) {
      init.signal = AbortSignal.timeout(options.timeout);
    }
    const fetchFn = this.options.customFetch!;
    const res = await fetchFn(axios.getUri(options), init);
    const text = await res.text();
    let data: any = text;
    try {
      data = JSON.parse(text);
    } catch {
      // Match axios: non-JSON responses remain strings.
    }
    const responseHeaders: Record<string, string> = {};
    res.headers.forEach((value, key) => {
      responseHeaders[key.toLowerCase()] = value;
    });
    const response = {
      data,
      status: res.status,
      statusText: res.statusText,
      headers: responseHeaders,
    };
    if (res.status < 200 || res.status >= 300) {
      this.parseException(
        {
          response,
          message: `Request failed with status code ${res.status}`,
        } as AxiosError<{ code: string; msg: string }>,
        options.url!,
      );
    }
    return response;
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

      // request made but no response received
      throw Object.assign(new Error(e.message), {
        code: e.code,
        name: e.name,
        stack: e.stack,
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
