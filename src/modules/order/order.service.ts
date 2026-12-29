import { User, UserDocument } from '../auth/schemas/user.schema';
import {
  Payment,
  PaymentDocument,
  PaymentStatus,
} from '../payment/schemas/payment.schema';
import { createHash } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { QueryFilter, Model, Types } from 'mongoose';
import { RequestUser } from '../../common/guards/roles.guard';
import { UserRole } from '../../common/enums/user-role.enum';
import { SystemConfigService } from '../admin/services/system-config.service';
import {
  Product,
  ProductDocument,
  ProductStatus,
} from '../marketplace/schemas/product.schema';
import { hasCoordinates, toGeoPoint } from '../../common/geo/geo';
import {
  FarmerProfile,
  FarmerProfileDocument,
} from '../auth/schemas/farmer-profile.schema';
import { NotificationService } from '../notification/notification.service';
import { NotificationType } from '../notification/schemas/notification.schema';
import { quoteDelivery } from './delivery-pricing';
import { Order, OrderDocument, OrderStatus } from './schemas/order.schema';
import {
  CreateOrderDto,
  OrderListResponseDto,
  OrderQuoteResponseDto,
  OrderResponseDto,
  QueryOrderDto,
} from './dto';

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{16,128}$/;

/** Stable hash of what the buyer asked for, independent of key order. */
function fingerprint({ items, shippingAddress: to }: CreateOrderDto): string {
  const lines = items
    .map((item) => [item.productId, item.quantity] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  const address = [to.street, to.city, to.province, to.zip, to.lat, to.lng];
  return createHash('sha256')
    .update(JSON.stringify([lines, address]))
    .digest('hex');
}

/**
 * OrderService (EP-04).
 *
 * Real Mongoose persistence enforcing the core order rules:
 *  - One-Order-One-Farmer (§6.1): every item must resolve to the same farmer;
 *    a mixed-farmer request is rejected with 400.
 *  - Price snapshotting: productName and unitPrice are copied from the live
 *    product, never trusted from the client.
 *  - Percentage platform fee (§6.2): read via SystemConfigService and snapshot
 *    onto the order so later config changes don't affect existing orders.
 *  - Fixed delivery fee: priced from the farm pin to the buyer's drop-off pin
 *    and frozen on the order; grandTotal includes it.
 */
@Injectable()
export class OrderService {
  constructor(
    @InjectModel(Order.name)
    private readonly orderModel: Model<OrderDocument>,
    @InjectModel(Product.name)
    private readonly productModel: Model<ProductDocument>,
    @InjectModel(FarmerProfile.name)
    private readonly farmerProfileModel: Model<FarmerProfileDocument>,
    private readonly systemConfig: SystemConfigService,
    private readonly notifications: NotificationService,
    @InjectModel(Payment.name)
    private readonly paymentModel: Model<PaymentDocument>,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
  ) {}

  /** Prices a cart for one farmer without saving anything. */
  async quote(dto: CreateOrderDto): Promise<OrderQuoteResponseDto> {
    const priced = await this.price(dto);
    return {
      totalAmount: priced.totalAmount,
      platformFeePercent: priced.platformFeePercent,
      platformFeeAmount: priced.platformFeeAmount,
      deliveryFee: priced.delivery.fee,
      deliveryDistanceKm: priced.delivery.distanceKm,
      grandTotal: priced.grandTotal,
    };
  }

  /**
   * Places an order. A client that may have to retry sends the same
   * idempotencyKey each time and gets the first order back, so a lost
   * response never produces a second order.
   */
  async create(
    buyerId: string,
    dto: CreateOrderDto,
    idempotencyKey?: string,
  ): Promise<OrderResponseDto> {
    let retry: { idempotencyKey: string; idempotencyHash: string } | undefined;
    if (idempotencyKey !== undefined) {
      if (!IDEMPOTENCY_KEY.test(idempotencyKey)) {
        throw new BadRequestException(
          'Idempotency-Key must be 16 to 128 letters, digits, "-" or "_"',
        );
      }
      retry = { idempotencyKey, idempotencyHash: fingerprint(dto) };
      // Before pricing: stock may have changed since the first attempt.
      const first = await this.replay(buyerId, retry);
      if (first) return first;
    }

    const priced = await this.price(dto);
    const document = {
      buyerId: new Types.ObjectId(buyerId),
      farmerId: priced.farmerId,
      items: priced.items,
      totalAmount: priced.totalAmount,
      platformFeePercent: priced.platformFeePercent,
      platformFeeAmount: priced.platformFeeAmount,
      deliveryFee: priced.delivery.fee,
      deliveryDistanceKm: priced.delivery.distanceKm,
      grandTotal: priced.grandTotal,
      shippingAddress: dto.shippingAddress,
      pickupLocation: toGeoPoint(priced.pickup),
      status: OrderStatus.Pending,
      ...retry,
    };
    let created: OrderDocument;
    try {
      created = await this.orderModel.create(document);
    } catch (error) {
      // Another request with this key saved the order first.
      const first =
        retry && (error as { code?: number }).code === 11000
          ? await this.replay(buyerId, retry)
          : undefined;
      if (first) return first;
      throw error;
    }

    const orderLabel = `#${created._id.toHexString().slice(-6).toUpperCase()}`;
    this.notifications.notifyInBackground({
      userIds: [priced.farmerId],
      type: NotificationType.OrderPlaced,
      title: 'New order received',
      message: `Order ${orderLabel}: ${priced.items.length} item(s), Rs ${priced.totalAmount.toLocaleString('en-PK')}. It will be dispatched once the buyer pays.`,
      relatedEntityId: created._id,
      relatedEntityModel: 'Order',
    });
    this.notifications.notifyInBackground({
      userIds: [buyerId],
      type: NotificationType.OrderPlaced,
      title: 'Order placed',
      message: `Order ${orderLabel} is waiting for payment. Total Rs ${priced.grandTotal.toLocaleString('en-PK')} incl. Rs ${priced.delivery.fee.toLocaleString('en-PK')} delivery.`,
      relatedEntityId: created._id,
      relatedEntityModel: 'Order',
    });

    return this.toResponse(created);
  }

  /** The order already saved under this retry key, if there is one. */
  private async replay(
    buyerId: string,
    retry: { idempotencyKey: string; idempotencyHash: string },
  ): Promise<OrderResponseDto | undefined> {
    const existing = await this.orderModel
      .findOne({
        buyerId: new Types.ObjectId(buyerId),
        idempotencyKey: retry.idempotencyKey,
      })
      .select('+idempotencyHash')
      .exec();
    if (!existing) return undefined;
    if (existing.idempotencyHash !== retry.idempotencyHash) {
      throw new ConflictException(
        'This Idempotency-Key was already used for a different order',
      );
    }
    return (await this.toResponses([existing]))[0];
  }

  /**
   * Validates the cart against live products (One-Order-One-Farmer, stock,
   * price snapshots) and computes every amount. Shared by quote and create
   * so the buyer is charged exactly what they were shown.
   */
  private async price(dto: CreateOrderDto) {
    if (dto.items.length === 0) {
      throw new BadRequestException('An order must contain at least one item');
    }

    // Reject duplicate product lines up front so quantities are unambiguous.
    const productIds = dto.items.map((i) => i.productId);
    if (new Set(productIds).size !== productIds.length) {
      throw new BadRequestException(
        'Duplicate products in one order; combine quantities instead',
      );
    }

    const products = await this.productModel
      .find({ _id: { $in: productIds.map((id) => new Types.ObjectId(id)) } })
      .exec();

    const byId = new Map(products.map((p) => [p.id, p]));

    const items = dto.items.map((line) => {
      const product = byId.get(line.productId);
      if (!product) {
        throw new BadRequestException(`Product ${line.productId} not found`);
      }
      if (product.adminHidden || product.status !== ProductStatus.Active) {
        throw new BadRequestException(
          `Product ${product.name} is not available`,
        );
      }
      if (line.quantity > product.quantity) {
        throw new BadRequestException(`Insufficient stock for ${product.name}`);
      }
      // Snapshot name + price from the live product (never from the client).
      return {
        productId: product._id,
        farmerId: product.farmerId,
        productName: product.name,
        unit: product.unit,
        quantity: line.quantity,
        unitPrice: product.price,
        subtotal: product.price * line.quantity,
      };
    });

    // One-Order-One-Farmer: all items must share a single farmer.
    const farmerIds = new Set(items.map((i) => i.farmerId.toHexString()));
    if (farmerIds.size > 1) {
      throw new BadRequestException(
        'All items in an order must belong to the same farmer ' +
          '(One-Order-One-Farmer). Check out each farmer separately.',
      );
    }
    const farmerId = items[0].farmerId;
    if (
      !(await this.userModel
        .exists({ _id: farmerId, role: UserRole.Farmer, isActive: true })
        .exec())
    )
      throw new BadRequestException(
        'This farm is not available for new orders',
      );

    const farm = await this.farmerProfileModel
      .findOne({ userId: farmerId })
      .select('farmLocation')
      .lean()
      .exec();
    if (!hasCoordinates(farm?.farmLocation)) {
      throw new BadRequestException(
        "This farm hasn't set its pickup location yet, so delivery can't be priced. Please try again later.",
      );
    }
    const pickup = { lat: farm.farmLocation.lat, lng: farm.farmLocation.lng };

    const totalAmount = items.reduce((sum, i) => sum + i.subtotal, 0);
    const [platformFeePercent, deliverySettings] = await Promise.all([
      this.systemConfig.getPlatformFeePercent(),
      this.systemConfig.getDeliverySettings(),
    ]);
    const platformFeeAmount = (totalAmount * platformFeePercent) / 100;
    const delivery = quoteDelivery(
      pickup,
      { lat: dto.shippingAddress.lat, lng: dto.shippingAddress.lng },
      deliverySettings,
    );
    const grandTotal = totalAmount + platformFeeAmount + delivery.fee;

    return {
      farmerId,
      items,
      pickup,
      totalAmount,
      platformFeePercent,
      platformFeeAmount,
      delivery,
      grandTotal,
    };
  }

  async findAll(
    user: RequestUser,
    query: QueryOrderDto,
  ): Promise<OrderListResponseDto> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 10;

    const filter = this.scopeFilter(user, query);

    const [items, total] = await Promise.all([
      this.orderModel
        .find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .exec(),
      this.orderModel.countDocuments(filter).exec(),
    ]);

    return {
      data: await this.toResponses(items),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 0,
    };
  }

  async findOne(id: string, user: RequestUser): Promise<OrderResponseDto> {
    return (await this.toResponses([await this.getVisibleOrder(id, user)]))[0];
  }

  async cancel(id: string, user: RequestUser): Promise<OrderResponseDto> {
    const order = await this.getVisibleOrder(id, user);
    if (order.buyerId.toHexString() !== user.id) {
      throw new ForbiddenException('You can only cancel your own orders');
    }
    if (order.status === OrderStatus.Cancelled) return this.toResponse(order);
    if (
      order.status !== OrderStatus.Pending ||
      order.paymentStartedAt ||
      order.paymentId ||
      (await this.paymentModel.exists({ orderId: order._id }).exec())
    ) {
      throw new BadRequestException(
        'Only unpaid drafts without a payment session can be cancelled. Resume payment or contact support for an existing payment.',
      );
    }
    // Races with PaymentService.initiate on the SAME order document. A gateway
    // attempt wins by setting paymentStartedAt; cancellation wins by changing
    // status, so both cannot succeed.
    const cancelled = await this.orderModel
      .findOneAndUpdate(
        {
          _id: order._id,
          buyerId: order.buyerId,
          status: OrderStatus.Pending,
          paymentStartedAt: { $exists: false },
          paymentId: { $exists: false },
        },
        {
          $set: { status: OrderStatus.Cancelled },
          // A cancelled order must not be replayed to a later checkout.
          $unset: { idempotencyKey: 1, idempotencyHash: 1 },
        },
        { new: true },
      )
      .exec();
    if (!cancelled)
      throw new BadRequestException(
        'This order changed while you were cancelling it. Refresh its status.',
      );
    return this.toResponse(cancelled);
  }

  // --- internals -------------------------------------------------------------

  /** Builds the role-scoped query filter. */
  private scopeFilter(
    user: RequestUser,
    query: QueryOrderDto,
  ): QueryFilter<OrderDocument> {
    const filter: QueryFilter<OrderDocument> = {};
    if (query.status) filter.status = query.status;

    switch (user.role) {
      case UserRole.Buyer:
        filter.buyerId = new Types.ObjectId(user.id);
        break;
      case UserRole.Farmer:
        filter.farmerId = new Types.ObjectId(user.id);
        break;
      case UserRole.Admin:
        // Admin may additionally filter by buyer/farmer.
        if (query.buyerId) filter.buyerId = new Types.ObjectId(query.buyerId);
        if (query.farmerId) {
          filter.farmerId = new Types.ObjectId(query.farmerId);
        }
        break;
      default:
        // Transporter (and any future role) only see orders they're linked to
        // via a shipment; until that join exists, scope to nothing.
        filter._id = { $in: [] };
    }
    return filter;
  }

  /** Loads an order the user is allowed to see, or throws 404/403. */
  private async getVisibleOrder(
    id: string,
    user: RequestUser,
  ): Promise<OrderDocument> {
    if (!Types.ObjectId.isValid(id)) {
      throw new NotFoundException('Order not found');
    }
    const order = await this.orderModel.findById(id).exec();
    if (!order) {
      throw new NotFoundException('Order not found');
    }

    const isOwner =
      order.buyerId.toHexString() === user.id ||
      order.farmerId.toHexString() === user.id;
    if (user.role !== UserRole.Admin && !isOwner) {
      throw new ForbiddenException('You do not have access to this order');
    }
    return order;
  }

  private async toResponses(
    orders: OrderDocument[],
  ): Promise<OrderResponseDto[]> {
    const draftIds = orders
      .filter(
        (order) =>
          order.status === OrderStatus.Pending &&
          !order.paymentStartedAt &&
          !order.paymentId,
      )
      .map((order) => order._id);
    const sessions = draftIds.length
      ? await this.paymentModel
          .distinct('orderId', { orderId: { $in: draftIds } })
          .exec()
      : [];
    const blocked = new Set(sessions.map((id) => String(id)));
    const paidOrders = orders.filter(
      (order) =>
        order.paymentId &&
        [
          OrderStatus.Paid,
          OrderStatus.Processing,
          OrderStatus.Shipped,
          OrderStatus.Delivered,
        ].includes(order.status),
    );
    const settledIds = paidOrders.length
      ? await this.paymentModel
          .distinct('orderId', {
            $or: paidOrders.map((order) => ({
              _id: order.paymentId,
              orderId: order._id,
            })),
            status: PaymentStatus.Success,
            paidAt: { $type: 'date' },
          })
          .exec()
      : [];
    const settled = new Set(settledIds.map(String));
    return orders.map((order) => ({
      ...this.toResponse(order),
      canViewQr: settled.has(String(order._id)),
      canCancel:
        order.status === OrderStatus.Pending &&
        !order.paymentStartedAt &&
        !order.paymentId &&
        !blocked.has(String(order._id)),
    }));
  }

  private toResponse(order: OrderDocument): OrderResponseDto {
    return {
      canViewQr: false,
      id: order.id,
      buyerId: order.buyerId.toHexString(),
      farmerId: order.farmerId.toHexString(),
      items: order.items.map((i) => ({
        productId: i.productId.toHexString(),
        farmerId: i.farmerId.toHexString(),
        productName: i.productName,
        quantity: i.quantity,
        unit: i.unit,
        unitPrice: i.unitPrice,
        subtotal: i.subtotal,
      })),
      totalAmount: order.totalAmount,
      platformFeePercent: order.platformFeePercent,
      platformFeeAmount: order.platformFeeAmount,
      deliveryFee: order.deliveryFee ?? 0,
      deliveryDistanceKm: order.deliveryDistanceKm,
      grandTotal: order.grandTotal,
      shippingAddress: {
        street: order.shippingAddress.street ?? '',
        city: order.shippingAddress.city ?? '',
        province: order.shippingAddress.province ?? '',
        zip: order.shippingAddress.zip,
        lat: order.shippingAddress.lat,
        lng: order.shippingAddress.lng,
      },
      status: order.status,
      canCancel:
        order.status === OrderStatus.Pending &&
        !order.paymentStartedAt &&
        !order.paymentId,
      paymentId: order.paymentId?.toHexString(),
      shipmentId: order.shipmentId?.toHexString(),
      createdAt: order.createdAt.toISOString(),
      updatedAt: order.updatedAt.toISOString(),
    };
  }
}
