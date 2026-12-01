import type { Config } from '../../config';
import { GSP_TOKEN_EXPIRY_SKEW_MS } from './constants';
import { unwrapResult } from './envelope';
import { FetchGspTransport, type GspTransport } from './transport';

/**
 * Adaequare's road distance between two PIN codes, as the e-way bill portal works it out. Its production route,
 * `GET https://gsp.adaequare.com/gsp/others/distance?from=…&to=…`, takes a bearer minted from the sandbox
 * application's ID and secret (the same `/gsp/authenticate` origin serves both). It files nothing, so no taxpayer
 * login rides it.
 */
export const ADAEQUARE_DISTANCE_ORIGIN = 'https://gsp.adaequare.com';
export const ADAEQUARE_DISTANCE_PATH = '/gsp/others/distance';

type Answer = { from?: string; to?: string; distance?: number | string; accurateDistance?: number | string };

export class AdaequareDistance {
  private bearer: { value: string; expiresAt: number } | null = null;
  private inFlight: Promise<{ value: string; expiresAt: number }> | null = null;

  private constructor(
    private readonly app: { clientId: string; clientSecret: string },
    private readonly transport: GspTransport,
    private readonly clock: () => number,
  ) {}

  /** The sandbox application's pair (else the gateway's default pair); none set leaves distances as they were. */
  static from(config: Config, transport?: GspTransport, clock: () => number = Date.now): AdaequareDistance | null {
    const clientId = config.TAXATION_ADAEQUARE_SANDBOX_APP_ID || config.TAXATION_ADAEQUARE_APP_ID;
    const clientSecret = config.TAXATION_ADAEQUARE_SANDBOX_APP_ID ? config.TAXATION_ADAEQUARE_SANDBOX_APP_SECRET : config.TAXATION_ADAEQUARE_APP_SECRET;
    if (!clientId || !clientSecret) return null;
    return new AdaequareDistance({ clientId, clientSecret }, transport ?? new FetchGspTransport(undefined, { gateway: 'adaequare', environment: 'production' }), clock);
  }

  /** Whole kilometres by road; throws a GspRequestError when the gateway can't answer. */
  async distanceKm(fromPincode: string, toPincode: string): Promise<number> {
    const token = await this.token();
    const envelope = await this.transport.get<Answer>({ baseUrl: ADAEQUARE_DISTANCE_ORIGIN, path: ADAEQUARE_DISTANCE_PATH, token, query: { from: fromPincode, to: toPincode } });
    const answer = unwrapResult(envelope);
    const km = Number(answer?.accurateDistance ?? answer?.distance);
    if (!Number.isFinite(km) || km < 0) throw new Error(`Adaequare answered no distance between ${fromPincode} and ${toPincode}`);
    return Math.round(km);
  }

  /** Minted once and kept until a minute before it expires; a burst waits on one sign-in. */
  private async token(): Promise<string> {
    const cached = this.bearer;
    if (cached && cached.expiresAt - GSP_TOKEN_EXPIRY_SKEW_MS > this.clock()) return cached.value;
    this.inFlight ??= this.transport
      .authenticate({ baseUrl: ADAEQUARE_DISTANCE_ORIGIN, ...this.app })
      .then((minted) => (this.bearer = { value: minted.accessToken, expiresAt: this.clock() + minted.expiresInSeconds * 1000 }))
      .finally(() => {
        this.inFlight = null;
      });
    return (await this.inFlight).value;
  }
}
