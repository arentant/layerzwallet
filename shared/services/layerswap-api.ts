/** Layerswap v2 API. Numeric JSON tokens are retained as strings to avoid rounding money. */
export type LayerswapDecimal = string | number;

export interface LayerswapToken {
  symbol: string;
  display_asset?: string;
  logo?: string;
  price_in_usd?: LayerswapDecimal;
  asset?: string;
  contract?: string | null;
  decimals: LayerswapDecimal;
  status?: string;
}

export interface LayerswapNetwork {
  name: string;
  display_name: string;
  logo?: string;
  type: string;
  chain_id?: string | null;
  token?: LayerswapToken;
  tokens: LayerswapToken[];
  deposit_methods?: string[];
}

export interface LayerswapRoute {
  source_network: string;
  source_token: string;
  destination_network: string;
  destination_token: string;
  use_deposit_address: boolean;
  source_address?: string;
  destination_address?: string;
  slippage?: string;
}

export interface LayerswapQuote {
  requested_amount: LayerswapDecimal;
  receive_amount: LayerswapDecimal;
  min_receive_amount: LayerswapDecimal;
  total_fee: LayerswapDecimal;
  slippage: LayerswapDecimal;
  avg_completion_time: string;
}

/** Decimal values are source-token units or USD, never base units. Time is milliseconds. */
export interface LayerswapDetailedQuoteTier {
  min_amount: LayerswapDecimal;
  max_amount: LayerswapDecimal;
  min_amount_in_usd: LayerswapDecimal;
  max_amount_in_usd: LayerswapDecimal;
  fee_amount_for_min: LayerswapDecimal;
  fee_amount_for_max: LayerswapDecimal;
  total_percentage_fee: LayerswapDecimal;
  total_fixed_fee_in_usd: LayerswapDecimal;
  total_fixed_fee_in_source: LayerswapDecimal;
  avg_completion_milliseconds: LayerswapDecimal;
  path: {
    id: LayerswapDecimal;
    provider_name: string;
    order: LayerswapDecimal;
    service_fee_in_source: LayerswapDecimal;
    service_fee_in_usd: LayerswapDecimal;
    service_fee_percentage: LayerswapDecimal;
    expense_in_source: LayerswapDecimal;
    expense_fee_in_usd: LayerswapDecimal;
    expense_fee_percentage: LayerswapDecimal;
    fee_in_source: LayerswapDecimal;
    fee_in_usd: LayerswapDecimal;
    avg_completion_milliseconds: LayerswapDecimal;
  }[];
}

export interface LayerswapDepositAction {
  type?: string | null;
  step?: string;
  expires_at?: string | null;
  status?: string;
  order?: LayerswapDecimal | null;
  to_address?: string | null;
  amount_in_base_units?: string | null;
  call_data?: string | null;
  network?: LayerswapNetwork;
  token?: LayerswapToken;
}

export interface LayerswapSwapResponse {
  swap: {
    id: string;
    status: string;
    created_date: string;
    close_date?: string | null;
    destination_address: string;
    source_address?: string | null;
    requested_amount?: LayerswapDecimal;
    use_deposit_address?: boolean;
    source_network: LayerswapNetwork;
    source_token: LayerswapToken;
    destination_network: LayerswapNetwork;
    destination_token: LayerswapToken;
    metadata?: { reference_id?: string | null };
    fail_reason?: string | null;
    transactions?: {
      type: string;
      transaction_hash: string;
      to?: string;
      status?: string;
      amount?: LayerswapDecimal;
      network?: LayerswapNetwork;
      token?: LayerswapToken;
      confirmations?: LayerswapDecimal;
      max_confirmations?: LayerswapDecimal;
    }[];
  };
  quote?: LayerswapQuote;
  deposit_actions?: LayerswapDepositAction[];
}

export class LayerswapApiError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code?: string,
    public readonly retryAfterSeconds?: number
  ) {
    super(message);
    this.name = 'LayerswapApiError';
  }
}

/** Match strings first so digits inside addresses, strings and escaped quotes are untouched. */
export function parseLayerswapJson(text: string): unknown {
  return JSON.parse(text.replace(/"(?:\\.|[^"\\])*"|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g, (match, numeric: string | undefined) => (numeric ? JSON.stringify(numeric) : match)));
}

export class LayerswapApi {
  constructor(
    private readonly apiKey: string,
    private readonly fetcher: typeof fetch = globalThis.fetch.bind(globalThis)
  ) {}

  private async request<T>(path: string, params: Record<string, string | boolean | undefined> = {}, body?: object): Promise<T> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value !== undefined) query.set(key, String(value));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      // The API expects a JSON number for amount; preserve its original decimal lexeme.
      const json = body ? JSON.stringify(body).replace(/"amount":"(\d+(?:\.\d+)?)"/g, '"amount":$1') : undefined;
      const response = await this.fetcher(`https://api.layerswap.io/api/v2${path}${query.size ? `?${query}` : ''}`, {
        method: body ? 'POST' : 'GET',
        headers: { 'X-LS-APIKEY': this.apiKey, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: json,
        signal: controller.signal,
      });
      const text = await response.text();
      let payload: { data?: T; error?: { code?: string; message?: string } } | undefined;
      try {
        payload = text ? (parseLayerswapJson(text) as typeof payload) : undefined;
      } catch {
        throw new LayerswapApiError(`Layerswap returned an invalid response (${response.status})`, response.status);
      }
      if (!response.ok || payload?.error) {
        const retryAfter = Number(response.headers.get('Retry-After'));
        throw new LayerswapApiError(
          payload?.error?.message || (response.status === 429 ? 'Layerswap is busy. Please try again shortly.' : `Layerswap API error (${response.status})`),
          response.status,
          payload?.error?.code,
          retryAfter > 0 ? retryAfter : undefined
        );
      }
      if (payload?.data === undefined || payload.data === null) throw new LayerswapApiError('Layerswap returned an empty response', response.status);
      return payload.data;
    } finally {
      clearTimeout(timer);
    }
  }

  networks(): Promise<LayerswapNetwork[]> {
    return this.request('/networks');
  }

  sources(destinationNetwork: string, destinationToken: string, manual: boolean): Promise<LayerswapNetwork[]> {
    return this.request('/sources', {
      destination_network: destinationNetwork,
      destination_token: destinationToken,
      use_deposit_address: manual,
      use_gasless: false,
      use_frontend_swap: false,
      refuel: false,
    });
  }

  limits(route: LayerswapRoute): Promise<{ min_amount: LayerswapDecimal; max_amount: LayerswapDecimal }> {
    return this.request('/limits', { ...route, use_gasless: false, use_frontend_swap: false, refuel: false });
  }

  async quote(route: LayerswapRoute, amount: string): Promise<LayerswapQuote> {
    const response = await this.request<{ quote: LayerswapQuote }>('/quote', { ...route, amount, use_gasless: false, use_frontend_swap: false, refuel: false });
    if (!response.quote) throw new LayerswapApiError('Layerswap returned an empty quote', 200);
    return response.quote;
  }

  detailedQuote(route: LayerswapRoute): Promise<LayerswapDetailedQuoteTier[]> {
    return this.request('/detailed_quote', { ...route, use_gasless: false, use_frontend_swap: false, refuel: false });
  }

  /** Manual variable-amount deposit; correlation is not server idempotency. Never retry this POST. */
  createDeposit(route: LayerswapRoute, destinationAddress: string, referenceId: string): Promise<LayerswapSwapResponse> {
    return this.request(
      '/swaps',
      {},
      {
        source_network: route.source_network,
        source_token: route.source_token,
        destination_network: route.destination_network,
        destination_token: route.destination_token,
        destination_address: destinationAddress,
        reference_id: referenceId,
        use_deposit_address: true,
        refuel: false,
        use_depository: false,
        use_gasless: false,
        use_frontend_swap: false,
        use_unlimited_approve: false,
      }
    );
  }

  create(route: LayerswapRoute, amount: string, destinationAddress: string, refundAddress: string, referenceId: string): Promise<LayerswapSwapResponse> {
    // Never automatically retry this POST. reference_id is correlation, not server idempotency.
    return this.request(
      '/swaps',
      {},
      {
        ...route,
        amount,
        destination_address: destinationAddress,
        refund_address: refundAddress,
        reference_id: referenceId,
        refuel: false,
        use_depository: false,
        use_gasless: false,
        use_frontend_swap: false,
        use_unlimited_approve: false,
      }
    );
  }

  async explorer(searchParam: string): Promise<LayerswapSwapResponse[]> {
    if (!searchParam.trim()) throw new Error('A wallet address is required to fetch deposit history.');
    const rows = await this.request<LayerswapSwapResponse[]>(`/explorer/${encodeURIComponent(searchParam)}`);
    if (!Array.isArray(rows)) throw new LayerswapApiError('Layerswap returned invalid explorer history', 200);
    return rows;
  }

  swap(id: string): Promise<LayerswapSwapResponse> {
    return this.request(`/swaps/${encodeURIComponent(id)}`);
  }

  actions(id: string, sourceAddress?: string): Promise<LayerswapDepositAction[]> {
    return this.request(`/swaps/${encodeURIComponent(id)}/deposit_actions`, { source_address: sourceAddress });
  }

  async list(address: string, page = 0): Promise<LayerswapSwapResponse['swap'][]> {
    const rows = await this.request<Pick<LayerswapSwapResponse, 'swap'>[]>('/swaps', { address, page: String(page), include_expired: true });
    return rows.map((row) => row.swap);
  }
}
