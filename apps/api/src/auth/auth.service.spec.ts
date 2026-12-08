import { ConflictException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import { DatabaseService } from '../database/database.service';
import { AuthService } from './auth.service';

describe('AuthService', () => {
  let service: AuthService;
  let db: jest.Mocked<Pick<DatabaseService, 'query' | 'queryOne'>>;
  let jwt: JwtService;

  beforeEach(() => {
    db = {
      query: jest.fn(),
      queryOne: jest.fn(),
    };
    jwt = new JwtService({ secret: 'test_secret' });
    service = new AuthService(db as unknown as DatabaseService, jwt);
  });

  it('registers a new user and returns a valid JWT', async () => {
    db.queryOne
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: 'user-1',
        email: 'alice@docintel.local',
        role: 'operator',
      });

    const res = await service.register({
      email: 'Alice@DocIntel.local',
      password: 'Password123!',
    });

    expect(res.user.email).toBe('alice@docintel.local');
    expect(res.access_token).toBeTruthy();
    const decoded = jwt.verify<{ sub: string; email: string }>(res.access_token);
    expect(decoded.sub).toBe('user-1');
  });

  it('throws ConflictException when email already exists', async () => {
    db.queryOne.mockResolvedValueOnce({ id: 'existing-id' });
    await expect(
      service.register({ email: 'dup@docintel.local', password: 'Password123!' }),
    ).rejects.toThrow(ConflictException);
  });

  it('logs in valid user and rejects wrong password', async () => {
    const hash = await bcrypt.hash('DemoPass123!', 4);
    db.queryOne.mockResolvedValue({
      id: 'demo-id',
      email: 'demo@docintel.local',
      password_hash: hash,
      role: 'operator',
      created_at: new Date(),
    });

    const ok = await service.login({
      email: 'demo@docintel.local',
      password: 'DemoPass123!',
    });
    expect(ok.user.id).toBe('demo-id');
    expect(ok.access_token).toBeTruthy();

    await expect(
      service.login({
        email: 'demo@docintel.local',
        password: 'WrongPassword',
      }),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('seeds demo user idempotently when not present', async () => {
    db.queryOne.mockResolvedValueOnce(null);
    db.query.mockResolvedValueOnce({ rows: [], rowCount: 1 } as never);

    await service.seedDemoUser();
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(db.query.mock.calls[0][0]).toContain('INSERT INTO users');
  });
});
