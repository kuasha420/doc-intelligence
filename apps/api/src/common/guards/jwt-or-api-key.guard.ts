import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { createHash } from 'crypto';
import { Request } from 'express';
import { DatabaseService } from '../../database/database.service';
import { AuthenticatedUser } from '../decorators/current-user.decorator';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';

interface JwtPayload {
  sub: string;
  email: string;
  role: string;
}

@Injectable()
export class JwtOrApiKeyGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly db: DatabaseService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }

    const request = context
      .switchToHttp()
      .getRequest<Request & { user?: AuthenticatedUser }>();

    const token = this.extractBearerOrQueryToken(request);
    if (token) {
      try {
        const secret = this.configService.get<string>(
          'JWT_SECRET',
          'docintel_dev_jwt_secret_change_me',
        );
        const payload = await this.jwtService.verifyAsync<JwtPayload>(token, {
          secret,
        });
        request.user = {
          id: payload.sub,
          email: payload.email,
          role: payload.role,
        };
        return true;
      } catch {
        throw new UnauthorizedException('Invalid or expired JWT token');
      }
    }

    const apiKeyHeader = request.headers['x-api-key'];
    const apiKey = Array.isArray(apiKeyHeader) ? apiKeyHeader[0] : apiKeyHeader;
    if (apiKey && typeof apiKey === 'string' && apiKey.trim().length > 0) {
      const apiKeyHash = createHash('sha256').update(apiKey.trim()).digest('hex');
      const user = await this.db.queryOne<{
        id: string;
        email: string;
        role: string;
      }>(
        'SELECT id, email, role FROM users WHERE api_key_hash = $1 LIMIT 1',
        [apiKeyHash],
      );
      if (user) {
        request.user = user;
        return true;
      }
      throw new UnauthorizedException('Invalid X-API-Key');
    }

    throw new UnauthorizedException(
      'Missing authentication credentials (Bearer JWT or X-API-Key)',
    );
  }

  private extractBearerOrQueryToken(request: Request): string | null {
    const authHeader = request.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      return authHeader.slice(7).trim();
    }
    const queryToken = request.query['token'];
    if (typeof queryToken === 'string' && queryToken.trim().length > 0) {
      return queryToken.trim();
    }
    return null;
  }
}
