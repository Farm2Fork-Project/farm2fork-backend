import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { BlockchainModule } from '../blockchain/blockchain.module';
import { MarketplaceModule } from '../marketplace/marketplace.module';
import { OrderModule } from '../order/order.module';
import { Shipment, ShipmentSchema } from '../transport/schemas/shipment.schema';
import { TraceabilityController } from './traceability.controller';
import { TraceabilityService } from './traceability.service';

/**
 * TraceabilityModule (EP-03). Read-only, public provenance projection over
 * the products, orders and blockchain outbox collections.
 */
@Module({
  imports: [
    AuthModule,
    BlockchainModule,
    MarketplaceModule,
    OrderModule,
    MongooseModule.forFeature([
      { name: Shipment.name, schema: ShipmentSchema },
    ]),
  ],
  controllers: [TraceabilityController],
  providers: [TraceabilityService],
})
export class TraceabilityModule {}
