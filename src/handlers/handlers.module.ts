import { Module } from '@nestjs/common';
import { HANDLERS, HandlerRegistry } from './registry';

// Job handlers land in M5; until then the registry is empty and any
// submitted job fails fast as an unknown type.
const handlers: HandlerRegistry = {};

@Module({
  providers: [{ provide: HANDLERS, useValue: handlers }],
  exports: [HANDLERS],
})
export class HandlersModule {}
