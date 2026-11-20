import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { compare } from 'bcrypt';
import { PrismaService } from 'src/core/services/prisma/prisma.service';
import { clientRouteRefusal, sourceIp } from './oauth-client-access';

/** sec-chat-token: one answer for every client-route refusal (it says nothing about which rule refused). */
export const CLIENT_ROUTE_FORBIDDEN =
  'this client may not use this route from here||កម្មវិធីនេះមិនអាចប្រើផ្លូវនេះពីទីនេះបានទេ!';

@Injectable()
export class OauthGuard implements CanActivate {
  constructor(private readonly prismaService: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const basic = request.headers.authorization;

    const basicMatch = /^Basic\s+([A-Za-z0-9._~+/]+=*)$/.exec(basic);
    if (!basicMatch)
      throw new UnauthorizedException([
        'invalid oauth clientId or clientSecret||ព័ត៌មានសម្គាល់កម្មវិធីមិនត្រឹមត្រូវ!',
      ]);

    const base64Credentials = basicMatch[1];
    const [clientId, clientSecret] = Buffer.from(base64Credentials, 'base64')
      .toString('ascii')
      .split(':');

    const oauthClient = await this.prismaService.oauth_clients.findUnique({
      where: { client_id: clientId },
    });

    if (!oauthClient || oauthClient.is_disabled)
      throw new UnauthorizedException([
        'invalid oauth clientId or clientSecret||ព័ត៌មានសម្គាល់កម្មវិធីមិនត្រឹមត្រូវ!',
      ]);

    if (!(await compare(clientSecret, oauthClient.client_secret)))
      throw new UnauthorizedException([
        'invalid oauth clientId or clientSecret||ព័ត៌មានសម្គាល់កម្មវិធីមិនត្រឹមត្រូវ!',
      ]);

    // sec-chat-token (b): the client's own row decides (never a header); checked after the secret, so an
    // unauthenticated caller still gets the same 401 as before
    if (clientRouteRefusal(oauthClient, sourceIp(request)))
      throw new ForbiddenException([CLIENT_ROUTE_FORBIDDEN]);

    request.oauthClient = oauthClient;
    return true;
  }
}
