import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import * as dotenv from 'dotenv';
import { and, desc, eq, gte, ilike, inArray, lte, or, asc } from 'drizzle-orm';
import { createServer as createViteServer } from 'vite';
import { db } from './src/db/index.ts';
import {
  banners,
  inquiries,
  orderItems,
  orders,
  products,
  siteSettings,
} from './src/db/schema.ts';
import { ensureDatabaseSeeded } from './src/db/seed.ts';
import {
  optionalAuth,
  requireAdmin,
  requireAuth,
  type AuthRequest,
} from './src/middleware/auth.ts';

dotenv.config();

const app = express();
const PORT = 3000;
const UPLOADS_DIR = path.resolve(process.cwd(), 'uploads');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

app.use(express.json({ limit: '5mb' }));
app.use('/uploads', express.static(UPLOADS_DIR));

let seedPromise: Promise<void> | null = null;
async function ensureSeededOnce(): Promise<void> {
  if (!seedPromise) {
    seedPromise = ensureDatabaseSeeded().catch((err) => {
      seedPromise = null;
      throw err;
    });
  }
  await seedPromise;
}

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || `item-${Date.now()}`
  );
}

function sanitizeImageUrl(url: string): string {
  const trimmed = url.trim();
  if (
    trimmed.startsWith('/src/assets/') ||
    trimmed.startsWith('/uploads/') ||
    trimmed.startsWith('svg:') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://')
  ) {
    return trimmed;
  }
  return 'svg:smart-gadget';
}

function sanitizeExternalUrl(url: string | null | undefined): string | null {
  if (!url || !url.trim()) return null;
  const trimmed = url.trim();
  if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
    return trimmed;
  }
  return null;
}

// Public storefront bootstrap
app.get('/api/storefront', async (_req, res) => {
  try {
    await ensureSeededOnce();
    const [allProducts, allBanners, settingsRows] = await Promise.all([
      db.select().from(products).orderBy(desc(products.popularityScore)),
      db.select().from(banners),
      db.select().from(siteSettings).where(eq(siteSettings.key, 'store_config')).limit(1),
    ]);

    res.json({
      products: allProducts,
      banners: allBanners,
      settings: settingsRows[0] ?? null,
    });
  } catch (error) {
    console.error('Storefront load failed:', error);
    res.status(500).json({ error: 'Unable to load storefront catalog.' });
  }
});

// Public filtered product search endpoint
app.get('/api/products', async (req, res) => {
  try {
    await ensureSeededOnce();
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const category =
      typeof req.query.category === 'string' ? req.query.category.trim() : '';
    const brand =
      typeof req.query.brand === 'string' ? req.query.brand.trim() : '';
    const sourceType =
      typeof req.query.sourceType === 'string' ? req.query.sourceType.trim() : '';
    const minPrice = Number(req.query.minPrice);
    const maxPrice = Number(req.query.maxPrice);
    const sort = typeof req.query.sort === 'string' ? req.query.sort : 'popular';

    const conditions = [];
    if (q) {
      const pattern = `%${q}%`;
      conditions.push(
        or(
          ilike(products.name, pattern),
          ilike(products.brand, pattern),
          ilike(products.category, pattern),
          ilike(products.shortDescription, pattern),
        ),
      );
    }
    if (category && category !== 'All') {
      conditions.push(eq(products.category, category));
    }
    if (brand && brand !== 'All') {
      conditions.push(eq(products.brand, brand));
    }
    if (sourceType === 'own_shop' || sourceType === 'flipkart_affiliate') {
      conditions.push(eq(products.sourceType, sourceType));
    }
    if (Number.isFinite(minPrice) && minPrice > 0) {
      conditions.push(gte(products.price, Math.floor(minPrice)));
    }
    if (Number.isFinite(maxPrice) && maxPrice > 0) {
      conditions.push(lte(products.price, Math.floor(maxPrice)));
    }

    const orderByClause =
      sort === 'price_asc'
        ? asc(products.price)
        : sort === 'price_desc'
          ? desc(products.price)
          : sort === 'newest'
            ? desc(products.createdAt)
            : desc(products.popularityScore);

    const rows =
      conditions.length > 0
        ? await db
            .select()
            .from(products)
            .where(and(...conditions))
            .orderBy(orderByClause)
        : await db.select().from(products).orderBy(orderByClause);

    res.json({ products: rows });
  } catch (error) {
    console.error('Products query failed:', error);
    res.status(500).json({ error: 'Unable to filter products right now.' });
  }
});

// Single product lookup
app.get('/api/products/:slug', async (req, res) => {
  try {
    await ensureSeededOnce();
    const rows = await db
      .select()
      .from(products)
      .where(eq(products.slug, req.params.slug))
      .limit(1);

    if (!rows[0]) {
      res.status(404).json({ error: 'Product not found.' });
      return;
    }
    res.json({ product: rows[0] });
  } catch (error) {
    console.error('Single product lookup failed:', error);
    res.status(500).json({ error: 'Unable to load product details.' });
  }
});

// Own-shop order checkout + WhatsApp confirmation payload
app.post('/api/orders', optionalAuth, async (req: AuthRequest, res) => {
  try {
    await ensureSeededOnce();
    const body = req.body as {
      customerName?: string;
      customerPhone?: string;
      customerEmail?: string;
      shippingAddress?: string;
      city?: string;
      postalCode?: string;
      notes?: string;
      paymentMethod?: string;
      items?: Array<{ productId: number; quantity: number }>;
    };

    const customerName = String(body.customerName ?? '').trim();
    const customerPhone = String(body.customerPhone ?? '').trim();
    const customerEmail = String(body.customerEmail ?? '').trim();
    const shippingAddress = String(body.shippingAddress ?? '').trim();
    const city = String(body.city ?? '').trim();
    const postalCode = String(body.postalCode ?? '').trim();
    const notes = String(body.notes ?? '').trim() || null;
    const paymentMethod =
      body.paymentMethod === 'upi_on_confirm' ? 'upi_on_confirm' : 'whatsapp_cod';
    const rawItems = Array.isArray(body.items) ? body.items : [];

    if (
      !customerName ||
      customerPhone.length < 8 ||
      !customerEmail.includes('@') ||
      !shippingAddress ||
      !city ||
      !postalCode
    ) {
      res.status(400).json({
        error: 'Please complete all required customer and shipping fields.',
      });
      return;
    }

    if (rawItems.length === 0 || rawItems.length > 25) {
      res.status(400).json({ error: 'Your cart must contain at least one item.' });
      return;
    }

    const qtyById = new Map<number, number>();
    for (const item of rawItems) {
      const pid = Number(item.productId);
      const qty = Math.floor(Number(item.quantity));
      if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(qty) || qty <= 0 || qty > 20) {
        res.status(400).json({ error: 'Invalid cart item quantity.' });
        return;
      }
      qtyById.set(pid, (qtyById.get(pid) ?? 0) + qty);
    }

    const productIds = Array.from(qtyById.keys());
    const dbProducts = await db
      .select()
      .from(products)
      .where(inArray(products.id, productIds));

    if (dbProducts.length !== productIds.length) {
      res.status(400).json({ error: 'One or more products in your cart no longer exist.' });
      return;
    }

    let subtotal = 0;
    const verifiedLineItems: Array<{
      productId: number;
      productName: string;
      productImage: string;
      unitPrice: number;
      quantity: number;
      lineTotal: number;
    }> = [];

    for (const prod of dbProducts) {
      if (prod.sourceType !== 'own_shop') {
        res.status(400).json({
          error: `${prod.name} is a Flipkart partner item and must be purchased directly on Flipkart.`,
        });
        return;
      }
      if (!prod.inStock) {
        res.status(400).json({
          error: `${prod.name} is currently out of stock.`,
        });
        return;
      }
      const quantity = qtyById.get(prod.id) ?? 1;
      const lineTotal = prod.price * quantity;
      subtotal += lineTotal;
      verifiedLineItems.push({
        productId: prod.id,
        productName: prod.name,
        productImage: prod.imageUrl,
        unitPrice: prod.price,
        quantity,
        lineTotal,
      });
    }

    const shippingFee = subtotal >= 2999 ? 0 : 149;
    const totalAmount = subtotal + shippingFee;
    const orderNumber = `ST-${new Date().getFullYear()}-${crypto
      .randomInt(1000, 9999)
      .toString()}`;

    const createdOrder = await db.transaction(async (tx) => {
      const [orderRow] = await tx
        .insert(orders)
        .values({
          orderNumber,
          userUid: req.user?.uid ?? null,
          customerName,
          customerPhone,
          customerEmail,
          shippingAddress,
          city,
          postalCode,
          notes,
          paymentMethod,
          subtotal,
          shippingFee,
          totalAmount,
          status: 'pending_whatsapp',
        })
        .returning();

      const insertedItems = await tx
        .insert(orderItems)
        .values(
          verifiedLineItems.map((item) => ({
            orderId: orderRow.id,
            ...item,
          })),
        )
        .returning();

      return { ...orderRow, items: insertedItems };
    });

    const settingsRow = await db
      .select()
      .from(siteSettings)
      .where(eq(siteSettings.key, 'store_config'))
      .limit(1);
    const whatsappNumber = (settingsRow[0]?.whatsappNumber ?? '919876543210').replace(
      /[^0-9]/g,
      '',
    );

    const itemLines = verifiedLineItems
      .map(
        (i) =>
          `• ${i.productName} × ${i.quantity} = ₹${i.lineTotal.toLocaleString('en-IN')}`,
      )
      .join('\n');

    const waMessage = [
      `*SAMA TECH Order Confirmation*`,
      `Order ID: *${createdOrder.orderNumber}*`,
      `Name: ${customerName}`,
      `Phone: ${customerPhone}`,
      `Delivery: ${shippingAddress}, ${city} - ${postalCode}`,
      `Payment: ${paymentMethod === 'upi_on_confirm' ? 'UPI on Confirmation' : 'Cash / Pay on Delivery'}`,
      ``,
      `*Items:*`,
      itemLines,
      ``,
      `Subtotal: ₹${subtotal.toLocaleString('en-IN')}`,
      `Shipping: ${shippingFee === 0 ? 'FREE' : `₹${shippingFee}`}`,
      `*Total Payable: ₹${totalAmount.toLocaleString('en-IN')}*`,
      notes ? `Notes: ${notes}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    const whatsappUrl = `https://wa.me/${whatsappNumber}?text=${encodeURIComponent(waMessage)}`;

    res.status(201).json({
      order: createdOrder,
      whatsappUrl,
    });
  } catch (error) {
    console.error('Order creation failed:', error);
    res.status(500).json({ error: 'Unable to complete your order. Please try again.' });
  }
});

// Public order lookup by order number + customer phone last 4 digits
app.get('/api/orders/:orderNumber', async (req, res) => {
  try {
    const orderNumber = String(req.params.orderNumber ?? '').trim().toUpperCase();
    const phoneLast4 =
      typeof req.query.phone === 'string'
        ? req.query.phone.replace(/[^0-9]/g, '').slice(-4)
        : '';

    const found = await db
      .select()
      .from(orders)
      .where(eq(orders.orderNumber, orderNumber))
      .limit(1);

    if (!found[0]) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }

    const orderPhoneLast4 = found[0].customerPhone.replace(/[^0-9]/g, '').slice(-4);
    if (!phoneLast4 || phoneLast4 !== orderPhoneLast4) {
      res.status(403).json({
        error: 'Please enter the last 4 digits of the phone number used on this order.',
      });
      return;
    }

    const items = await db
      .select()
      .from(orderItems)
      .where(eq(orderItems.orderId, found[0].id));

    res.json({ order: { ...found[0], items } });
  } catch (error) {
    console.error('Order lookup failed:', error);
    res.status(500).json({ error: 'Unable to fetch order status.' });
  }
});

// Contact Us enquiry submission
app.post('/api/inquiries', async (req, res) => {
  try {
    const body = req.body as {
      name?: string;
      email?: string;
      phone?: string;
      subject?: string;
      message?: string;
    };

    const name = String(body.name ?? '').trim();
    const email = String(body.email ?? '').trim();
    const phone = String(body.phone ?? '').trim() || null;
    const subject = String(body.subject ?? '').trim();
    const message = String(body.message ?? '').trim();

    if (!name || !email.includes('@') || !subject || message.length < 5) {
      res.status(400).json({
        error: 'Please provide your name, valid email, subject, and message.',
      });
      return;
    }

    const [created] = await db
      .insert(inquiries)
      .values({ name, email, phone, subject, message })
      .returning();

    res.status(201).json({ inquiry: created });
  } catch (error) {
    console.error('Inquiry submission failed:', error);
    res.status(500).json({ error: 'Unable to submit enquiry right now.' });
  }
});

// Auth profile endpoint
app.get('/api/auth/me', requireAuth, async (req: AuthRequest, res) => {
  res.json({ user: req.dbUser });
});

// Admin overview
app.get(
  '/api/admin/overview',
  requireAuth,
  requireAdmin,
  async (_req, res) => {
    try {
      await ensureSeededOnce();
      const [allProducts, allOrders, allOrderItems, allInquiries, allBanners, settingsRows] =
        await Promise.all([
          db.select().from(products).orderBy(desc(products.updatedAt)),
          db.select().from(orders).orderBy(desc(orders.createdAt)),
          db.select().from(orderItems),
          db.select().from(inquiries).orderBy(desc(inquiries.createdAt)),
          db.select().from(banners),
          db
            .select()
            .from(siteSettings)
            .where(eq(siteSettings.key, 'store_config'))
            .limit(1),
        ]);

      const itemsByOrder = new Map<number, typeof allOrderItems>();
      for (const item of allOrderItems) {
        const list = itemsByOrder.get(item.orderId) ?? [];
        list.push(item);
        itemsByOrder.set(item.orderId, list);
      }

      const ordersWithItems = allOrders.map((o) => ({
        ...o,
        items: itemsByOrder.get(o.id) ?? [],
      }));

      res.json({
        products: allProducts,
        orders: ordersWithItems,
        inquiries: allInquiries,
        banners: allBanners,
        settings: settingsRows[0] ?? null,
      });
    } catch (error) {
      console.error('Admin overview failed:', error);
      res.status(500).json({ error: 'Failed to load admin overview.' });
    }
  },
);

// Admin product image upload (base64 data URL -> /uploads/file)
app.post(
  '/api/admin/upload',
  requireAuth,
  requireAdmin,
  async (req, res) => {
    try {
      const { dataUrl, filename } = req.body as {
        dataUrl?: string;
        filename?: string;
      };
      if (!dataUrl || typeof dataUrl !== 'string') {
        res.status(400).json({ error: 'Missing image payload.' });
        return;
      }
      const match = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/);
      if (!match) {
        res.status(400).json({
          error: 'Only PNG, JPG, and WEBP image uploads are supported.',
        });
        return;
      }

      const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
      const buffer = Buffer.from(match[2], 'base64');
      if (buffer.length > 3 * 1024 * 1024) {
        res.status(400).json({ error: 'Image size must be 3 MB or smaller.' });
        return;
      }

      const base = slugify((filename ?? 'product').replace(/\.[^.]+$/, ''));
      const savedName = `${base}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${ext}`;
      const targetPath = path.join(UPLOADS_DIR, savedName);
      fs.writeFileSync(targetPath, buffer);

      res.status(201).json({ imageUrl: `/uploads/${savedName}` });
    } catch (error) {
      console.error('Image upload failed:', error);
      res.status(500).json({ error: 'Image upload failed.' });
    }
  },
);

// Admin create product
app.post(
  '/api/admin/products',
  requireAuth,
  requireAdmin,
  async (req, res) => {
    try {
      const p = req.body as Record<string, unknown>;
      const name = String(p.name ?? '').trim();
      const brand = String(p.brand ?? '').trim();
      const category = String(p.category ?? '').trim();
      const sourceType =
        p.sourceType === 'flipkart_affiliate' ? 'flipkart_affiliate' : 'own_shop';
      const price = Math.floor(Number(p.price));
      const isPriceVerified = Boolean(p.isPriceVerified);
      const rawOriginal =
        p.verifiedOriginalPrice !== null &&
        p.verifiedOriginalPrice !== undefined &&
        String(p.verifiedOriginalPrice).trim() !== ''
          ? Math.floor(Number(p.verifiedOriginalPrice))
          : null;
      const verifiedOriginalPrice =
        isPriceVerified && rawOriginal && rawOriginal > price ? rawOriginal : null;
      const shortDescription = String(p.shortDescription ?? '').trim();
      const imageUrl = sanitizeImageUrl(String(p.imageUrl ?? ''));
      const affiliateUrl =
        sourceType === 'flipkart_affiliate'
          ? sanitizeExternalUrl(String(p.affiliateUrl ?? ''))
          : null;

      if (!name || !brand || !category || !Number.isFinite(price) || price <= 0 || !shortDescription) {
        res.status(400).json({
          error: 'Name, brand, category, positive price, and description are required.',
        });
        return;
      }

      if (sourceType === 'flipkart_affiliate' && !affiliateUrl) {
        res.status(400).json({
          error: 'A valid https:// Flipkart affiliate URL is required for affiliate products.',
        });
        return;
      }

      const specs =
        p.specifications && typeof p.specifications === 'object'
          ? (p.specifications as Record<string, string>)
          : {};
      const slug = `${slugify(name)}-${crypto.randomBytes(2).toString('hex')}`;

      const [created] = await db
        .insert(products)
        .values({
          slug,
          name,
          brand,
          category,
          sourceType,
          price,
          verifiedOriginalPrice,
          isPriceVerified: Boolean(verifiedOriginalPrice),
          shortDescription,
          specifications: specs,
          imageUrl,
          affiliateUrl,
          inStock: p.inStock !== false,
          stockCount: Math.max(0, Math.floor(Number(p.stockCount ?? 15))),
          popularityScore: Math.min(100, Math.max(1, Math.floor(Number(p.popularityScore ?? 75)))),
          isFeatured: Boolean(p.isFeatured),
          isTrending: Boolean(p.isTrending),
          isNewArrival: Boolean(p.isNewArrival),
          isBestSeller: Boolean(p.isBestSeller),
        })
        .returning();

      res.status(201).json({ product: created });
    } catch (error) {
      console.error('Create product failed:', error);
      res.status(500).json({ error: 'Unable to create product.' });
    }
  },
);

// Admin update product
app.put(
  '/api/admin/products/:id',
  requireAuth,
  requireAdmin,
  async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        res.status(400).json({ error: 'Invalid product ID.' });
        return;
      }

      const p = req.body as Record<string, unknown>;
      const name = String(p.name ?? '').trim();
      const brand = String(p.brand ?? '').trim();
      const category = String(p.category ?? '').trim();
      const sourceType =
        p.sourceType === 'flipkart_affiliate' ? 'flipkart_affiliate' : 'own_shop';
      const price = Math.floor(Number(p.price));
      const isPriceVerified = Boolean(p.isPriceVerified);
      const rawOriginal =
        p.verifiedOriginalPrice !== null &&
        p.verifiedOriginalPrice !== undefined &&
        String(p.verifiedOriginalPrice).trim() !== ''
          ? Math.floor(Number(p.verifiedOriginalPrice))
          : null;
      const verifiedOriginalPrice =
        isPriceVerified && rawOriginal && rawOriginal > price ? rawOriginal : null;
      const shortDescription = String(p.shortDescription ?? '').trim();
      const imageUrl = sanitizeImageUrl(String(p.imageUrl ?? ''));
      const affiliateUrl =
        sourceType === 'flipkart_affiliate'
          ? sanitizeExternalUrl(String(p.affiliateUrl ?? ''))
          : null;

      if (!name || !brand || !category || !Number.isFinite(price) || price <= 0 || !shortDescription) {
        res.status(400).json({
          error: 'Name, brand, category, positive price, and description are required.',
        });
        return;
      }

      if (sourceType === 'flipkart_affiliate' && !affiliateUrl) {
        res.status(400).json({
          error: 'A valid https:// Flipkart affiliate URL is required for affiliate products.',
        });
        return;
      }

      const specs =
        p.specifications && typeof p.specifications === 'object'
          ? (p.specifications as Record<string, string>)
          : {};

      const [updated] = await db
        .update(products)
        .set({
          name,
          brand,
          category,
          sourceType,
          price,
          verifiedOriginalPrice,
          isPriceVerified: Boolean(verifiedOriginalPrice),
          shortDescription,
          specifications: specs,
          imageUrl,
          affiliateUrl,
          inStock: p.inStock !== false,
          stockCount: Math.max(0, Math.floor(Number(p.stockCount ?? 15))),
          popularityScore: Math.min(100, Math.max(1, Math.floor(Number(p.popularityScore ?? 75)))),
          isFeatured: Boolean(p.isFeatured),
          isTrending: Boolean(p.isTrending),
          isNewArrival: Boolean(p.isNewArrival),
          isBestSeller: Boolean(p.isBestSeller),
          updatedAt: new Date(),
        })
        .where(eq(products.id, id))
        .returning();

      if (!updated) {
        res.status(404).json({ error: 'Product not found.' });
        return;
      }
      res.json({ product: updated });
    } catch (error) {
      console.error('Update product failed:', error);
      res.status(500).json({ error: 'Unable to update product.' });
    }
  },
);

// Admin delete product
app.delete(
  '/api/admin/products/:id',
  requireAuth,
  requireAdmin,
  async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        res.status(400).json({ error: 'Invalid product ID.' });
        return;
      }
      const deleted = await db
        .delete(products)
        .where(eq(products.id, id))
        .returning();
      if (!deleted[0]) {
        res.status(404).json({ error: 'Product not found.' });
        return;
      }
      res.json({ deletedId: id });
    } catch (error) {
      console.error('Delete product failed:', error);
      res.status(500).json({ error: 'Unable to delete product.' });
    }
  },
);

// Admin update banner
app.put(
  '/api/admin/banners/:slot',
  requireAuth,
  requireAdmin,
  async (req, res) => {
    try {
      const slot = String(req.params.slot ?? '').trim();
      const b = req.body as {
        title?: string;
        subtitle?: string;
        ctaLabel?: string;
        ctaTarget?: string;
        imageUrl?: string;
        isActive?: boolean;
      };
      const title = String(b.title ?? '').trim();
      const subtitle = String(b.subtitle ?? '').trim();
      const ctaLabel = String(b.ctaLabel ?? '').trim();
      const ctaTarget = String(b.ctaTarget ?? '').trim();
      const imageUrl = sanitizeImageUrl(String(b.imageUrl ?? ''));
      const isActive = b.isActive !== false;

      if (!slot || !title || !subtitle || !ctaLabel) {
        res.status(400).json({ error: 'Banner title, subtitle, and CTA label are required.' });
        return;
      }

      const [updated] = await db
        .insert(banners)
        .values({
          slot,
          title,
          subtitle,
          ctaLabel,
          ctaTarget: ctaTarget || 'products',
          imageUrl,
          isActive,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: banners.slot,
          set: {
            title,
            subtitle,
            ctaLabel,
            ctaTarget: ctaTarget || 'products',
            imageUrl,
            isActive,
            updatedAt: new Date(),
          },
        })
        .returning();

      res.json({ banner: updated });
    } catch (error) {
      console.error('Update banner failed:', error);
      res.status(500).json({ error: 'Unable to update banner.' });
    }
  },
);

// Admin update store settings
app.put(
  '/api/admin/settings',
  requireAuth,
  requireAdmin,
  async (req, res) => {
    try {
      const s = req.body as Record<string, unknown>;
      const brandName = String(s.brandName ?? 'SAMA TECH').trim();
      const tagline = String(s.tagline ?? 'Smart Gadgets. Smart Choices.').trim();
      const heroHeadline = String(s.heroHeadline ?? 'Upgrade Your Tech Lifestyle.').trim();
      const whatsappNumber = String(s.whatsappNumber ?? '919876543210')
        .replace(/[^0-9]/g, '')
        .slice(0, 20);
      const contactEmail = String(s.contactEmail ?? '').trim();
      const contactPhone = String(s.contactPhone ?? '').trim();
      const shopAddress = String(s.shopAddress ?? '').trim();
      const shopHours = String(s.shopHours ?? '').trim();
      const affiliateDisclosureShort = String(s.affiliateDisclosureShort ?? '').trim();

      const [updated] = await db
        .insert(siteSettings)
        .values({
          key: 'store_config',
          brandName,
          tagline,
          heroHeadline,
          whatsappNumber,
          contactEmail,
          contactPhone,
          shopAddress,
          shopHours,
          affiliateDisclosureShort,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: siteSettings.key,
          set: {
            brandName,
            tagline,
            heroHeadline,
            whatsappNumber,
            contactEmail,
            contactPhone,
            shopAddress,
            shopHours,
            affiliateDisclosureShort,
            updatedAt: new Date(),
          },
        })
        .returning();

      res.json({ settings: updated });
    } catch (error) {
      console.error('Update settings failed:', error);
      res.status(500).json({ error: 'Unable to update store settings.' });
    }
  },
);

// Admin update order status
app.patch(
  '/api/admin/orders/:id/status',
  requireAuth,
  requireAdmin,
  async (req, res) => {
    try {
      const id = Number(req.params.id);
      const status = String((req.body as { status?: string }).status ?? '');
      const allowed = [
        'pending_whatsapp',
        'confirmed',
        'shipped',
        'delivered',
        'cancelled',
      ];
      if (!Number.isInteger(id) || !allowed.includes(status)) {
        res.status(400).json({ error: 'Invalid order status update.' });
        return;
      }
      const [updated] = await db
        .update(orders)
        .set({ status })
        .where(eq(orders.id, id))
        .returning();
      if (!updated) {
        res.status(404).json({ error: 'Order not found.' });
        return;
      }
      res.json({ order: updated });
    } catch (error) {
      console.error('Order status update failed:', error);
      res.status(500).json({ error: 'Unable to update order status.' });
    }
  },
);

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`SAMA TECH server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
