import {
  ConflictException,
  Injectable,
  Logger,
  OnModuleInit,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import { DatabaseService } from '../database/database.service';
import { LoginDto, RegisterDto } from './dto/auth.dto';

interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  role: string;
  created_at: Date;
}

export interface AuthResponse {
  access_token: string;
  user: {
    id: string;
    email: string;
    role: string;
  };
}

@Injectable()
export class AuthService implements OnModuleInit {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly jwtService: JwtService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.seedDemoUser();
  }

  async seedDemoUser(): Promise<void> {
    try {
      const demoEmail = 'demo@docintel.local';
      const existing = await this.db.queryOne<{ id: string }>(
        'SELECT id FROM users WHERE email = $1 LIMIT 1',
        [demoEmail],
      );
      if (existing) {
        return;
      }
      const passwordHash = await bcrypt.hash('DemoPass123!', 10);
      await this.db.query(
        `INSERT INTO users (email, password_hash, role)
         VALUES ($1, $2, 'operator')
         ON CONFLICT (email) DO NOTHING`,
        [demoEmail, passwordHash],
      );
      this.logger.log(`Seeded demo operator account: ${demoEmail}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Skipping demo user seed (DB unavailable): ${msg}`);
    }
  }

  async register(dto: RegisterDto): Promise<AuthResponse> {
    const email = dto.email.trim().toLowerCase();
    const existing = await this.db.queryOne<{ id: string }>(
      'SELECT id FROM users WHERE email = $1 LIMIT 1',
      [email],
    );
    if (existing) {
      throw new ConflictException('Email is already registered');
    }

    const passwordHash = await bcrypt.hash(dto.password, 10);
    const created = await this.db.queryOne<{
      id: string;
      email: string;
      role: string;
    }>(
      `INSERT INTO users (email, password_hash, role)
       VALUES ($1, $2, 'operator')
       RETURNING id, email, role`,
      [email, passwordHash],
    );

    if (!created) {
      throw new Error('Failed to create user');
    }

    return this.buildAuthResponse(created);
  }

  async login(dto: LoginDto): Promise<AuthResponse> {
    const email = dto.email.trim().toLowerCase();
    const user = await this.db.queryOne<UserRow>(
      'SELECT id, email, password_hash, role, created_at FROM users WHERE email = $1 LIMIT 1',
      [email],
    );

    if (!user) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const valid = await bcrypt.compare(dto.password, user.password_hash);
    if (!valid) {
      throw new UnauthorizedException('Invalid email or password');
    }

    return this.buildAuthResponse({
      id: user.id,
      email: user.email,
      role: user.role,
    });
  }

  async getProfile(userId: string) {
    const user = await this.db.queryOne<{
      id: string;
      email: string;
      role: string;
      created_at: Date;
    }>('SELECT id, email, role, created_at FROM users WHERE id = $1 LIMIT 1', [
      userId,
    ]);
    if (!user) {
      throw new UnauthorizedException('User not found');
    }
    return user;
  }

  private async buildAuthResponse(user: {
    id: string;
    email: string;
    role: string;
  }): Promise<AuthResponse> {
    const access_token = await this.jwtService.signAsync({
      sub: user.id,
      email: user.email,
      role: user.role,
    });
    return {
      access_token,
      user,
    };
  }
}
