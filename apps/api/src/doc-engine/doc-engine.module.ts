import { Global, Module } from '@nestjs/common';
import { DocEngineService } from './doc-engine.service';

@Global()
@Module({
  providers: [DocEngineService],
  exports: [DocEngineService],
})
export class DocEngineModule {}
