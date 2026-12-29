import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ApiErrorResponses } from '../../common/decorators/api-error-responses.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { UserRole } from '../../common/enums/user-role.enum';
import type { RequestUser } from '../../common/guards/roles.guard';
import { OrderProvenanceService } from './order-provenance.service';
import { OrderQrResponseDto } from './dto/order-qr-response.dto';
import { OrderService } from './order.service';
import {
  CreateOrderDto,
  OrderListResponseDto,
  OrderQuoteResponseDto,
  OrderResponseDto,
  QueryOrderDto,
} from './dto';

@ApiTags('Orders')
@ApiBearerAuth('JWT-auth')
@Controller('orders')
export class OrderController {
  constructor(
    private readonly orderService: OrderService,
    private readonly provenance: OrderProvenanceService,
  ) {}

  @Post()
  @Roles(UserRole.Buyer)
  @ApiOperation({
    summary: 'Place an order (US-06)',
    description:
      'Buyer only. All items must belong to one farmer (One-Order-One-Farmer §6.1); a mixed-farmer request is rejected with 400. The platform fee is snapshotted onto the order (§6.2).',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description:
      'Send the same value when retrying one order: the first order is returned instead of a new one. Reusing it for a different request is a 409.',
  })
  @ApiCreatedResponse({ type: OrderResponseDto })
  @ApiErrorResponses(400, 401, 403, 409)
  create(
    @CurrentUser() user: RequestUser,
    @Body() dto: CreateOrderDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<OrderResponseDto> {
    return this.orderService.create(user.id, dto, idempotencyKey);
  }

  @Post('quote')
  @HttpCode(200)
  @Roles(UserRole.Buyer)
  @ApiOperation({
    summary: 'Price a one-farmer cart before placing it',
    description:
      'Buyer only. Same body and validation as placing an order; returns the item total, platform fee, fixed delivery fee (priced from the farm pin to the drop-off pin) and grand total. Nothing is saved.',
  })
  @ApiOkResponse({ type: OrderQuoteResponseDto })
  @ApiErrorResponses(400, 401, 403)
  quote(@Body() dto: CreateOrderDto): Promise<OrderQuoteResponseDto> {
    return this.orderService.quote(dto);
  }

  @Get()
  @Roles(UserRole.Buyer, UserRole.Farmer, UserRole.Transporter, UserRole.Admin)
  @ApiOperation({
    summary: 'List orders',
    description:
      'Buyer/farmer/transporter see only their own orders; admin sees all and may filter by buyerId/farmerId.',
  })
  @ApiOkResponse({ type: OrderListResponseDto })
  @ApiErrorResponses(400, 401, 403)
  findAll(
    @CurrentUser() user: RequestUser,
    @Query() query: QueryOrderDto,
  ): Promise<OrderListResponseDto> {
    return this.orderService.findAll(user, query);
  }

  @Get(':id')
  @Roles(UserRole.Buyer, UserRole.Farmer, UserRole.Transporter, UserRole.Admin)
  @ApiOperation({
    summary: 'Get a single order',
    description: 'The caller must own the order, or be an admin.',
  })
  @ApiParam({ name: 'id', description: 'Order id' })
  @ApiOkResponse({ type: OrderResponseDto })
  @ApiErrorResponses(401, 403, 404)
  findOne(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
  ): Promise<OrderResponseDto> {
    return this.orderService.findOne(id, user);
  }

  @Get(':id/qr')
  @Roles(UserRole.Buyer, UserRole.Farmer, UserRole.Transporter, UserRole.Admin)
  @ApiOkResponse({ type: OrderQrResponseDto })
  @ApiErrorResponses(401, 403, 404, 503)
  getQr(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
  ): Promise<OrderQrResponseDto> {
    return this.provenance.getQr(id, user);
  }

  @Patch(':id/cancel')
  @Roles(UserRole.Buyer)
  @ApiOperation({
    summary: 'Cancel an order',
    description:
      'Buyer only: unpaid drafts without any payment session. Paid orders require a separate refund workflow.',
  })
  @ApiParam({ name: 'id', description: 'Order id' })
  @ApiOkResponse({ type: OrderResponseDto })
  @ApiErrorResponses(400, 401, 403, 404)
  cancel(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
  ): Promise<OrderResponseDto> {
    return this.orderService.cancel(id, user);
  }
}
