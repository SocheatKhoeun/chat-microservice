import { Controller, Get, Res } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { HealthResult, HealthService } from './health.service';

@ApiTags('Health')
@Controller('health')
export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  /** GET /api/health: 200 when the database answers, else 503 (same body). No auth, no secrets. */
  @Get()
  @ApiOperation({ summary: 'Service and database health (no auth)' })
  async health(
    @Res({ passthrough: true }) res: Response,
  ): Promise<HealthResult> {
    const result = await this.healthService.check();
    res.status(result.status === 'ok' ? 200 : 503);
    res.setHeader('Cache-Control', 'no-store');
    return result;
  }
}
