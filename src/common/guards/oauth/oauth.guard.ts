import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { compare } from 'bcrypt';
import { PrismaService } from 'src/core/services/prisma/prisma.service';
import { clientRouteRefusal, sourceIp } from './oauth-client-access';

/**
 * One answer for every refusal: a bad header, an unknown or disabled client, a wrong secret and (sec-chat-token,
 * Cyber nit) a right secret from a source the client row does not allow, so no answer confirms a valid secret.
 */
export const INVALID_CLIENT =
  'invalid oauth clientId or clientSecret||ព័ត៌មានសម្គាល់កម្មវិធីមិនត្រឹមត្រូវ!';

@Injectable()
export class OauthGuard implements CanActivate {
  constructor(private readonly prismaService: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const basic = request.headers.authorization;

    const basicMatch = /^Basic\s+([A-Za-z0-9._~+/]+=*)$/.exec(basic);
    if (!basicMatch)
      throw new UnauthorizedException([INVALID_CLIENT]);

    const base64Credentials = basicMatch[1];
    const [clientId, clientSecret] = Buffer.from(base64Credentials, 'base64')
      .toString('ascii')
      .split(':');

    const oauthClient = await this.prismaService.oauth_clients.findUnique({
      where: { client_id: clientId },
    });

    if (!oauthClient || oauthClient.is_disabled)
      throw new UnauthorizedException([INVALID_CLIENT]);

    if (!(await compare(clientSecret, oauthClient.client_secret)))
      throw new UnauthorizedException([INVALID_CLIENT]);

    // sec-chat-token (b): the client's own row decides (never a header). Checked after the secret, and refused
    // with the same 401 as a wrong secret, so the answer never tells a caller that its secret was right
    if (clientRouteRefusal(oauthClient, sourceIp(request)))
      throw new UnauthorizedException([INVALID_CLIENT]);

    request.oauthClient = oauthClient;
    return true;
  }
}
