/**
 * PahariKnits — Express backend
 *
 * Public routes
 * ─────────────
 * GET    /                           Health check
 * GET    /api/products               Fetch products (supports ?category=)
 * GET    /api/products/:id           Fetch single product & related
 * POST   /api/create-order           Razorpay initialization
 * POST   /api/verify-payment         Razorpay HMAC, DB write, Brevo receipt
 * POST   /api/login                  Fetch orders by phone number
 * POST   /api/auth/send-otp          Send login OTP via Brevo
 * POST   /api/auth/verify-otp        Verify login OTP
 * GET    /api/orders                 Fetch orders by email (?email=)
 * POST   /api/orders/:id/deliver     Mark order as delivered
 * POST   /api/returns                Request a return
 * POST   /api/contact                Save message to DB + Brevo email
 * GET    /api/feedback/check         Check if feedback exists
 * POST   /api/feedback               Save user feedback to DB
 *
 * Admin routes  (require Bearer JWT)
 * ─────────────
 * POST   /api/admin/login            Admin JWT auth
 * GET    /api/admin/products         Fetch all products
 * POST   /api/admin/products         Create new product
 * DELETE /api/admin/products/:id     Delete a product
 * GET    /api/admin/orders           Fetch all orders
 * DELETE /api/admin/orders/:id       Delete an order
 * GET    /api/admin/returns          Fetch all returns
 * POST   /api/admin/returns          Mark returns received/refunded
 */

'use strict'
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const express = require('express')
const cors = require('cors')
const crypto = require('crypto')
const Razorpay = require('razorpay')
const jwt = require('jsonwebtoken');
const otpStore = new Map();
const brevo = require('@getbrevo/brevo');

// ── Prisma 7 + Standard Postgres Driver ───────────────────────────────────────
// We are using the standard 'pg' pool. It is much more stable for Express 
// apps on local environments than the Neon Serverless edge driver.
const { PrismaClient } = require('@prisma/client')
const { PrismaPg } = require('@prisma/adapter-pg')
const { Pool } = require('pg')

console.log("DEBUG: Connection String is:", process.env.DATABASE_URL ? "FOUND" : "MISSING");

if (!process.env.DATABASE_URL) {
  console.error("❌ ERROR: DATABASE_URL is not defined in .env")
  process.exit(1)
}

// Initialize standard Postgres connection
const pool = new Pool({ connectionString: process.env.DATABASE_URL })
const adapter = new PrismaPg(pool)
const prisma = new PrismaClient({ adapter })

// ── Validate required env vars ────────────────────────────────────────────────
const {
  RAZORPAY_KEY_ID,
  RAZORPAY_KEY_SECRET,
  JWT_SECRET,
  ADMIN_USERNAME,
  ADMIN_PASSWORD,
} = process.env

const missingVars = [
  ['RAZORPAY_KEY_ID', RAZORPAY_KEY_ID],
  ['RAZORPAY_KEY_SECRET', RAZORPAY_KEY_SECRET],
  ['DATABASE_URL', process.env.DATABASE_URL],
  ['JWT_SECRET', JWT_SECRET],
  ['ADMIN_USERNAME', ADMIN_USERNAME],
  ['ADMIN_PASSWORD', ADMIN_PASSWORD],
].filter(([, v]) => !v).map(([k]) => k)

if (missingVars.length) {
  console.error(`\n❌  Missing required env vars: ${missingVars.join(', ')}\n`)
  process.exit(1)
}

// ── Razorpay client (preserved exactly) ──────────────────────────────────────
const razorpay = new Razorpay({
  key_id: RAZORPAY_KEY_ID,
  key_secret: RAZORPAY_KEY_SECRET,
})

// ── Nodemailer transporter ────────────────────────────────────────────────────
// let mailer = null;
// if (process.env.EMAIL_USER && process.env.EMAIL_PASS) {
//   mailer = nodemailer.createTransport({
//     host: 'smtp.gmail.com',
//     port: 587,
//     secure: false,
//     requireTLS: true,
//     auth: {
//       user: process.env.EMAIL_USER,
//       pass: process.env.EMAIL_PASS,
//     },
//     family: 4,
//   })
//   console.log('✉️  Nodemailer configured to send from:', process.env.EMAIL_USER)
// } else {
//   console.warn('⚠️  EMAIL_USER or EMAIL_PASS missing in .env. Emails will not be sent.')
// }


// --- BREVO CLIENT FOR EMAIL
let brevoClient = null;
if (process.env.BREVO_API_KEY) {
  try {
    brevoClient = new brevo.BrevoClient({
      apiKey: process.env.BREVO_API_KEY,
      timeoutInSeconds: 30,
      maxRetries: 3,
    });
  } catch (error) {
    console.error("Unabled to generate brevo client ", error);
  }
}

// ── Express app ───────────────────────────────────────────────────────────────
const app = express()
const PORT = process.env.PORT || 5000

app.use(express.json())
app.use(cors({
  origin: process.env.FRONTEND_ORIGIN || '*',
  methods: ['GET', 'POST', 'DELETE', 'PUT', 'PATCH'],
  // Allow the Authorization header so admin JWT calls work cross-origin
  allowedHeaders: ['Content-Type', 'Authorization'],
}))

// ── Helper: normalise Prisma product to the shape the frontend expects ────────
// Adds `imageUrl` alias (images[0]) so Shop, ProductDetail, Cart all work
// without any change — they already read product.imageUrl.
function normaliseProduct(p) {
  return { ...p, imageUrl: p.images[0] ?? null }
}

// ══════════════════════════════════════════════════════════════════════════════
// JWT ADMIN MIDDLEWARE
//
// Verifies Bearer token from Authorization header.
// Attach to any route that should be admin-only.
// ══════════════════════════════════════════════════════════════════════════════
function requireAdmin(req, res, next) {
  const authHeader = req.headers['authorization']
  if (!authHeader?.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, error: 'Missing or malformed Authorization header.' })
  }

  const token = authHeader.slice(7)
  try {
    const payload = jwt.verify(token, JWT_SECRET)
    if (payload.role !== 'admin') {
      return res.status(403).json({ success: false, error: 'Admin access required.' })
    }
    req.admin = payload
    next()
  } catch (err) {
    const msg = err.name === 'TokenExpiredError'
      ? 'Session expired. Please log in again.'
      : 'Invalid token.'
    return res.status(401).json({ success: false, error: msg })
  }
}

function requireCustomer(req, res, next) {
  const authHeader = req.headers['authorization']
  if (!authHeader?.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, error: 'Authentication required.' })
  }

  const token = authHeader.slice(7)
  try {
    const payload = jwt.verify(token, JWT_SECRET)
    if (payload.role !== 'customer' || typeof payload.email !== 'string') {
      return res.status(403).json({ success: false, error: 'Customer session required.' })
    }
    req.customer = { email: payload.email.trim().toLowerCase() }
    next()
  } catch (err) {
    const msg = err.name === 'TokenExpiredError'
      ? 'Session expired. Please log in again.'
      : 'Invalid session token.'
    return res.status(401).json({ success: false, error: msg })
  }
}

// ── Health ────────────────────────────────────────────────────────────────────
app.get('/', (req, res) => {
  res.json({
    status: 'online',
    message: '🏔️ PahariKnits API is running securely!'
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// PUBLIC — GET /api/products
// Reads from Neon via Prisma. Supports ?category= filter.
// ══════════════════════════════════════════════════════════════════════════════
app.get('/api/products', async (req, res) => {
  try {
    const { category } = req.query
    const products = await prisma.product.findMany({
      where: category ? { category: category.toLowerCase() } : undefined,
      orderBy: { createdAt: 'asc' },
    })
    res.json({ success: true, count: products.length, products: products.map(normaliseProduct) })
  } catch (err) {
    console.error('GET /api/products error:', err)
    res.status(500).json({ success: false, error: 'Failed to fetch products.' })
  }
})

// ══════════════════════════════════════════════════════════════════════════════
// PUBLIC — GET /api/products/:id
// Returns full product + related (same category, excl. self).
// ══════════════════════════════════════════════════════════════════════════════
app.get('/api/products/:id', async (req, res) => {
  try {
    const product = await prisma.product.findUnique({ where: { id: req.params.id } })
    if (!product) {
      return res.status(404).json({ success: false, error: `Product "${req.params.id}" not found.` })
    }

    const sameCategory = await prisma.product.findMany({
      where: { category: product.category, inStock: true, NOT: { id: product.id } },
      take: 3,
      orderBy: { createdAt: 'asc' },
    })

    let related = sameCategory
    if (related.length < 3) {
      const excludeIds = [product.id, ...related.map((p) => p.id)]
      const fallback = await prisma.product.findMany({
        where: { inStock: true, id: { notIn: excludeIds } },
        take: 3 - related.length,
        orderBy: { createdAt: 'asc' },
      })
      related = [...related, ...fallback]
    }

    res.json({
      success: true,
      product: normaliseProduct(product),
      related: related.map(normaliseProduct),
    })
  } catch (err) {
    console.error('GET /api/products/:id error:', err)
    res.status(500).json({ success: false, error: 'Failed to fetch product.' })
  }
})

// PUBLIC — POST /api/create-order
app.post('/api/create-order', async (req, res) => {
  try {
    const { items } = req.body

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'At least one item is required.',
      })
    }

    const mergedItems = new Map()

    for (const item of items) {
      if (
        !item ||
        typeof item.id !== 'string' ||
        !Number.isInteger(item.quantity) ||
        item.quantity <= 0
      ) {
        return res.status(400).json({
          success: false,
          error: 'Invalid item.',
        })
      }

      mergedItems.set(
        item.id,
        (mergedItems.get(item.id) || 0) + item.quantity
      )
    }

    const normalizedItems = Array.from(
      mergedItems,
      ([id, quantity]) => ({ id, quantity })
    )

    const productIds = normalizedItems.map(item => item.id)

    const products = await prisma.product.findMany({
      where: {
        id: {
          in: productIds
        }
      }
    })

    if (products.length !== productIds.length) {
      return res.status(400).json({
        success: false,
        error: 'One or more products could not be found.',
      })
    }

    const productsById = new Map(
      products.map(product => [product.id, product])
    );

    let totalAmount = 0;

    for (const item of normalizedItems) {
      const product = productsById.get(item.id)

      if (!product.inStock) {
        return res.status(400).json({
          success: false,
          error: `${product.name} is out of stock.`,
        })
      }

      if (
        product.maxQuantity !== null &&
        item.quantity > product.maxQuantity
      ) {
        return res.status(400).json({
          success: false,
          error: `${product.name} has a maximum quantity of ${product.maxQuantity}.`,
        })
      }

      totalAmount += product.price * item.quantity
    }

    const order = await razorpay.orders.create({
      amount: Math.round(totalAmount * 100),   // paise
      currency: 'INR',
      receipt: `pk_order_${Date.now()}`,
      notes: { source: 'pahariknits-web' },
    })

    console.log(`✅  Order created: ${order.id}  |  ₹${totalAmount}`);

    res.status(201).json({
      success: true,
      order_id: order.id,
      amount: order.amount,
      currency: order.currency,
    })
  } catch (err) {
    console.error('create-order error:', err);

    res.status(500).json({ 
      success: false, 
      error: 'Failed to create Razorpay order.' 
    })
  }
})


// ══════════════════════════════════════════════════════════════════════════════
// PUBLIC — POST /api/returns
// ══════════════════════════════════════════════════════════════════════════════
app.post('/api/returns', requireCustomer, async (req, res) => {
  try {
    const { orderId, reason, items } = req.body

    if (typeof orderId !== 'string' || !orderId.trim() || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, error: 'Order ID and at least one item are required.' })
    }

    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true, returnRequest: true },
    })

    if (!order || order.shippingEmail?.toLowerCase() !== req.customer.email) {
      return res.status(404).json({ success: false, error: 'Order not found.' })
    }

    if (!order.deliveredAt) {
      return res.status(400).json({ success: false, error: 'Order must be delivered before requesting a return.' })
    }

    const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000
    if (Date.now() - new Date(order.deliveredAt).getTime() > THREE_DAYS_MS) {
      return res.status(400).json({ success: false, error: 'The 3-day return window has expired.' })
    }

    if (order.returnRequest) {
      return res.status(409).json({ success: false, error: 'Return already requested for this order.' })
    }

    // Ensure every submitted item ID actually belongs to this order
    const validItemIds = new Set(order.items.map(i => i.id))
    const uniqueRequestedItems = [...new Set(items.filter(id => typeof id === 'string'))]

    if (
      uniqueRequestedItems.length === 0 ||
      uniqueRequestedItems.some(id => !validItemIds.has(id))
    ) {
      return res.status(400).json({ success: false, error: 'One or more selected items are invalid for this order.' })
    }

    const cleanReason = typeof reason === 'string' && reason.trim()
      ? reason.trim().slice(0, 200)
      : 'No reason provided'

    const returnRequest = await prisma.return.create({
      data: {
        orderId: order.id,
        reason: cleanReason,
        items: uniqueRequestedItems,
      },
    })

    console.log(`Return requested for order: ${order.id} | Items: ${uniqueRequestedItems.length}`)
    return res.status(201).json({
      success: true,
      message: 'Return requested successfully.',
      return: returnRequest,
    })
  } catch (err) {
    if (err.code === 'P2002') {
      return res.status(409).json({ success: false, error: 'Return already requested for this order.' })
    }
    console.error('return error:', err)
    return res.status(500).json({ success: false, error: 'Failed to request return.' })
  }
})

// ══════════════════════════════════════════════════════════════════════════════
// ADMIN — GET /api/admin/returns
// Fetches all returns, including the full order details and items.
// ══════════════════════════════════════════════════════════════════════════════
app.post('/api/admin/returns', requireAdmin, async (req, res) => {
  try {
    const { id, action, reason } = req.body || {}

    if (typeof id !== 'string' || !id.trim()) {
      return res.status(400).json({ success: false, error: 'Return ID is required.' })
    }

    const existing = await prisma.return.findUnique({ where: { id } })
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Return request not found.' })
    }

    let dataToUpdate

    if (action === 'receive') {
      if (existing.rejectedAt) {
        return res.status(409).json({ success: false, error: 'Cannot receive a rejected return.' })
      }
      if (existing.receivedAt) {
        return res.status(409).json({ success: false, error: 'Return is already marked as received.' })
      }
      dataToUpdate = { receivedAt: new Date(), status: 'RECEIVED' }
      console.log(`Return ${id} marked as received.`)
    } else if (action === 'refund') {
      if (existing.rejectedAt) {
        return res.status(409).json({ success: false, error: 'Cannot refund a rejected return.' })
      }
      if (!existing.receivedAt) {
        return res.status(409).json({ success: false, error: 'Item must be received before issuing a refund.' })
      }
      if (existing.refundedAt) {
        return res.status(409).json({ success: false, error: 'Return is already marked as refunded.' })
      }
      dataToUpdate = { refundedAt: new Date(), status: 'REFUNDED' }
      console.log(`Return ${id} marked as refunded.`)
    } else if (action === 'reject') {
      if (existing.receivedAt || existing.refundedAt) {
        return res.status(409).json({ success: false, error: 'Cannot reject a return that has already been received or refunded.' })
      }
      if (existing.rejectedAt) {
        return res.status(409).json({ success: false, error: 'Return is already rejected.' })
      }
      if (typeof reason !== 'string' || !reason.trim()) {
        return res.status(400).json({ success: false, error: 'Rejection reason is required.' })
      }
      dataToUpdate = {
        rejectedAt: new Date(),
        rejectionReason: reason.trim().slice(0, 500),
        status: 'REJECTED',
      }
      console.log(`Return ${id} rejected.`)
    } else {
      return res.status(400).json({ success: false, error: 'Invalid action.' })
    }

    const updatedReturn = await prisma.return.update({
      where: { id },
      data: dataToUpdate,
    })

    return res.json({ success: true, return: updatedReturn })
  } catch (err) {
    console.error('POST /api/admin/returns error:', err)
    return res.status(500).json({ success: false, error: 'Failed to process return.' })
  }
})

// ══════════════════════════════════════════════════════════════════════════════
// ADMIN — POST /api/admin/returns
// Handles "Mark Received", "Mark Refunded", and "Reject Return" actions.
// ══════════════════════════════════════════════════════════════════════════════
app.post('/api/admin/returns', requireAdmin, async (req, res) => {
  try {
    // 1. Extract 'reason' along with id and action
    const { id, action, reason } = req.body;
    let dataToUpdate = {};

    if (action === 'receive') {
      dataToUpdate = { receivedAt: new Date(), status: 'RECEIVED' };
      console.log(`📦  Return ${id} marked as received!`);
      
    } else if (action === 'refund') {
      dataToUpdate = { refundedAt: new Date(), status: 'REFUNDED' };
      console.log(`💸  Return ${id} marked as refunded!`);
      
    } else if (action === 'reject') {
      // 2. Add the rejection logic and validate the reason
      if (!reason || !reason.trim()) {
        return res.status(400).json({ success: false, error: 'Rejection reason is required.' });
      }
      dataToUpdate = { 
        rejectedAt: new Date(), 
        rejectionReason: reason, 
        status: 'REJECTED' 
      };
      console.log(`❌  Return ${id} marked as rejected. Reason: "${reason}"`);
      
    } else {
      return res.status(400).json({ success: false, error: 'Invalid action.' });
    }

    const updatedReturn = await prisma.return.update({
      where: { id: id },
      data: dataToUpdate,
    });

    res.json({ success: true, return: updatedReturn });

  } catch (err) {
    console.error('POST /api/admin/returns error:', err);
    res.status(500).json({ success: false, error: 'Failed to process return.' });
  };
});


app.post('/api/orders/:id/deliver', requireAdmin, async (req, res) => {
  try {
    const updatedOrder = await prisma.order.update({
      where: { id: req.params.id },
      data: { deliveredAt: new Date() },
    })

    console.log(`Order ${req.params.id} marked as delivered.`)
    return res.json({ success: true, message: 'Order marked as delivered.', order: updatedOrder })
  } catch (err) {
    if (err.code === 'P2025') {
      return res.status(404).json({ success: false, error: 'Order not found.' })
    }
    console.error('deliver error:', err)
    return res.status(500).json({ success: false, error: 'Failed to update delivery status.' })
  }
})


// CUSTOMER — GET /api/orders
app.get('/api/orders', requireCustomer, async (req, res) => {
  try {
    const orders = await prisma.order.findMany({
      where: { shippingEmail: req.customer.email },
      include: { items: true, returnRequest: true },
      orderBy: { createdAt: 'desc' },
    })

    return res.json({ success: true, orders })
  } catch (err) {
    console.error('GET /api/orders error:', err)
    return res.status(500).json({ success: false, error: 'Failed to fetch orders.' })
  }
})

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}


async function sendOrderConfirmationEmail({
  paymentId,
  orderId,
  amount,
  items,
  shipping,
}) {
  if (!brevoClient || !shipping?.email) {
    return
  }

  try {
    const itemsHtml = items
      .map(item => `
        <tr>
          <td style="padding: 12px 8px; border-bottom: 1px solid #eee; color: #1A2D50;">
            ${escapeHtml(item.name)} (x${item.quantity})
          </td>
          <td style="padding: 12px 8px; border-bottom: 1px solid #eee; text-align: right; color: #1A2D50; font-weight: bold;">
            ₹${item.price * item.quantity}
          </td>
        </tr>
      `)
      .join('')

    await brevoClient.transactionalEmails.sendTransacEmail({
      subject: `Order Confirmed: #${paymentId.slice(-8).toUpperCase()}`,
      htmlContent: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #E5E7EB; border-radius: 16px; overflow: hidden;">
          <div style="background-color: #1A2D50; padding: 30px 20px; text-align: center;">
            <h1 style="color: #FFFFFF; margin: 0; font-size: 24px; letter-spacing: 1px;">
              PahariKnits
            </h1>
            <p style="color: #B8892E; margin: 8px 0 0 0; font-size: 14px; text-transform: uppercase; letter-spacing: 2px; font-weight: bold;">
              Order Confirmed
            </p>
          </div>

          <div style="padding: 30px 20px; background-color: #FFFFFF;">
            <p style="font-size: 16px; color: #374151; line-height: 1.5; margin-top: 0;">
              Hi <strong>${escapeHtml(shipping.name)}</strong>,
            </p>

            <p style="font-size: 15px; color: #4B5563; line-height: 1.6;">
              Thank you for your purchase! We have received your order and are preparing it for shipment from the Himalayas. Here are your details:
            </p>

            <div style="background-color: #FBF9F6; padding: 20px; border-radius: 12px; margin: 25px 0; border: 1px solid #F3F4F6;">
              <p style="margin: 0 0 8px 0; font-size: 14px; color: #6B7280;">
                <strong>Order ID:</strong>
                <span style="font-family: monospace; color: #1A2D50;">
                  ${escapeHtml(orderId)}
                </span>
              </p>

              <p style="margin: 0; font-size: 14px; color: #6B7280;">
                <strong>Shipping To:</strong><br />
                <span style="color: #1A2D50;">
                  ${escapeHtml(shipping.street)}<br />
                  ${escapeHtml(shipping.city)}, ${escapeHtml(shipping.state)} - ${escapeHtml(shipping.pin)}
                </span>
              </p>
            </div>

            <h3 style="color: #1A2D50; font-size: 16px; margin-bottom: 12px; border-bottom: 2px solid #B8892E; padding-bottom: 8px; display: inline-block;">
              Order Summary
            </h3>

            <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px; font-size: 14px;">
              ${itemsHtml}
              <tr>
                <td style="padding: 16px 8px 8px 8px; font-weight: bold; text-align: right; color: #6B7280;">
                  Total Paid:
                </td>
                <td style="padding: 16px 8px 8px 8px; font-weight: bold; text-align: right; color: #B8892E; font-size: 18px;">
                  ₹${amount}
                </td>
              </tr>
            </table>
          </div>

          <div style="background-color: #F9FAFB; padding: 20px; text-align: center; border-top: 1px solid #E5E7EB;">
            <p style="margin: 0; font-size: 12px; color: #9CA3AF;">
              If you have any questions or need to request a return, simply log in to your account or reply to this email.
            </p>
          </div>
        </div>
      `,
      sender: {
        name: 'PahariKnits',
        email: process.env.EMAIL_USER || '',
      },
      to: [
        {
          email: shipping.email.trim().toLowerCase(),
        },
      ],
    })

    console.log(`Order receipt sent to ${shipping.email}`)
  } catch (error) {
    console.error('Failed to send order confirmation email:', error)
  }
}

async function sendAdminOrderAlert({
  amount,
  items,
  shipping,
}) {
  if (!brevoClient) {
    return
  }

  try {
    const adminEmail = (process.env.EMAIL_USER || '').trim()

    if (!adminEmail) {
      return
    }

    const itemsListText = items
      .map(item => `${item.quantity}x ${item.name}`)
      .join('\n')

    const safeName = escapeHtml(shipping?.name || 'N/A')
    const safeEmail = escapeHtml(shipping?.email || 'N/A')
    const safePhone = escapeHtml(shipping?.phone || 'N/A')

    await brevoClient.transactionalEmails.sendTransacEmail({
      sender: {
        name: 'PahariKnits',
        email: adminEmail,
      },
      to: [
        {
          email: adminEmail,
        },
      ],
      subject: `[New Order] ₹${amount} from ${shipping?.name || 'Customer'}`,
      textContent: `
You just received a new order!

Customer: ${shipping?.name || 'N/A'}
Email: ${shipping?.email || 'N/A'}
Phone: ${shipping?.phone || 'N/A'}
Amount: ₹${amount}

Items:
${itemsListText}

Log in to your admin panel to view shipping details.
      `.trim(),
      htmlContent: `
        <div style="font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; background-color: #ffffff; border: 1px solid #E5E7EB; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 6px rgba(0, 0, 0, 0.05);">

          <div style="background-color: #1A2D50; padding: 24px 32px; border-bottom: 4px solid #10B981;">
            <h2 style="color: #ffffff; margin: 0; font-size: 20px; font-weight: 600; letter-spacing: 0.5px;">
              🛍️ New Order Received
            </h2>

            <p style="color: #9CA3AF; margin: 8px 0 0 0; font-size: 14px;">
              Action required: Ready for fulfillment
            </p>
          </div>

          <div style="padding: 32px;">

            <div style="background-color: #F9FAFB; border: 1px solid #E5E7EB; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
              <h3 style="margin: 0 0 16px 0; color: #111827; font-size: 13px; text-transform: uppercase; letter-spacing: 1px;">
                Customer Details
              </h3>

              <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
                <tr>
                  <td style="padding: 4px 0; color: #6B7280; width: 60px;">
                    Name:
                  </td>
                  <td style="padding: 4px 0; color: #111827; font-weight: 600;">
                    ${safeName}
                  </td>
                </tr>

                <tr>
                  <td style="padding: 4px 0; color: #6B7280;">
                    Email:
                  </td>
                  <td style="padding: 4px 0; color: #111827; font-weight: 500;">
                    <a
                      href="mailto:${escapeHtml(shipping?.email || '')}"
                      style="color: #2563EB; text-decoration: none;"
                    >
                      ${safeEmail}
                    </a>
                  </td>
                </tr>

                <tr>
                  <td style="padding: 4px 0; color: #6B7280;">
                    Phone:
                  </td>
                  <td style="padding: 4px 0; color: #111827; font-weight: 500;">
                    ${safePhone}
                  </td>
                </tr>
              </table>
            </div>

            <h3 style="margin: 0 0 16px 0; color: #111827; font-size: 13px; text-transform: uppercase; letter-spacing: 1px;">
              Order Summary
            </h3>

            <table style="width: 100%; border-collapse: collapse; margin-bottom: 24px;">
              ${items
                .map(item => `
                  <tr>
                    <td style="padding: 12px 0; border-bottom: 1px solid #E5E7EB; color: #374151; font-size: 14px;">
                      <span style="color: #9CA3AF; font-weight: 600; margin-right: 8px;">
                        ${item.quantity}x
                      </span>
                      ${escapeHtml(item.name)}
                    </td>
                  </tr>
                `)
                .join('')}

              <tr>
                <td style="padding: 16px 0 0 0; font-size: 18px; color: #111827; font-weight: 700; text-align: right;">
                  Total:
                  <span style="color: #10B981;">
                    ₹${amount}
                  </span>
                </td>
              </tr>
            </table>

            <div style="text-align: center; margin-top: 32px;">
              <a
                href="https://pahariknits.com/admin"
                style="display: inline-block; background-color: #B8892E; color: #ffffff; padding: 14px 28px; border-radius: 8px; text-decoration: none; font-weight: bold; font-size: 14px; letter-spacing: 0.5px;"
              >
                View in Admin Dashboard
              </a>
            </div>

          </div>
        </div>
      `,
    })

    console.log(`Admin alert sent to ${adminEmail}`)
  } catch (error) {
    console.error('Failed to send admin order alert:', error)
  }
}

function buildExistingOrderResponse(existingOrder) {
  const refundStatus = existingOrder.refundStatus?.toUpperCase()

  let outcome
  let message

  if (refundStatus === 'PROCESSED') {
    outcome = 'REFUNDED'
    message = 'This payment has already been refunded.'
  } else if (refundStatus === 'PENDING') {
    outcome = 'REFUND_PENDING'
    message = 'The refund is still being processed.'
  } else if (refundStatus === 'FAILED') {
    outcome = 'REFUND_FAILED'
    message = 'The refund attempt failed and requires attention.'
  } else if (existingOrder.status === 'PAID') {
    outcome = 'ORDER_CONFIRMED'
    message = 'Payment and order were already processed.'
  } else {
    outcome = 'PAYMENT_REQUIRES_REVIEW'
    message = 'Payment is recorded, but the order requires review.'
  }

  const isConfirmed = outcome === 'ORDER_CONFIRMED'
  const statusCode =
    outcome === 'REFUND_PENDING' || outcome === 'PAYMENT_REQUIRES_REVIEW'
      ? 202
      : 200

  return {
    statusCode,
    body: {
      success: isConfirmed,
      outcome,
      message,
      ...(isConfirmed ? {} : { error: message }),
      payment_id: existingOrder.razorpayPaymentId,
      order_id: existingOrder.razorpayOrderId,
      order_status: existingOrder.status,
      refund_status: existingOrder.refundStatus,
    },
  }
}

async function requestFullRefund(paymentId, razorpayOrderId) {
  const idempotencyKey = `pahariknits-refund-${razorpayOrderId}`

  const credentials = Buffer.from(
    `${RAZORPAY_KEY_ID}:${RAZORPAY_KEY_SECRET}`
  ).toString('base64')

  const response = await fetch(
    `https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}/refund`,
    {
      method: 'POST',
      headers: {
        Authorization: `Basic ${credentials}`,
        'Content-Type': 'application/json',
        'X-Refund-Idempotency': idempotencyKey,
      },
      body: JSON.stringify({}),
    }
  )

  const rawBody = await response.text()
  let refund = null
  try {
    refund = rawBody ? JSON.parse(rawBody) : null
  } catch {
    refund = null
  }

  if (!response.ok) {
    const error = new Error(
      refund?.error?.description || `Razorpay refund failed (HTTP ${response.status}).`
    )
    error.status = response.status
    error.details = refund || rawBody
    throw error
  }

  return refund || {}
}

async function processFullRefund(orderId, paymentId, razorpayOrderId) {
  await prisma.order.update({
    where: { id: orderId },
    data: {
      refundStatus: 'PENDING',
      refundError: null,
    },
  })

  let refund

  try {
    refund = await requestFullRefund(paymentId, razorpayOrderId)
  } catch (error) {
    console.error(`Refund request failed for order ${razorpayOrderId}:`, error)
    const refundError = error.message || 'Unable to confirm refund status.'

    await prisma.order.update({
      where: { id: orderId },
      data: {
        refundStatus: 'PENDING',
        refundError,
      },
    })

    return {
      refundStatus: 'PENDING',
      refundId: null,
      refundError,
    }
  }

  const refundStatusMap = {
    pending: 'PENDING',
    processed: 'PROCESSED',
    failed: 'FAILED',
  }

  const refundStatus = refundStatusMap[refund.status] || 'PENDING'
  const refundError =
    refundStatus === 'FAILED'
      ? 'Razorpay reported that the refund failed.'
      : !refundStatusMap[refund.status]
        ? `Unexpected refund status: ${refund.status}`
        : null

  await prisma.order.update({
    where: { id: orderId },
    data: {
      ...(refundStatus === 'PROCESSED' ? { status: 'REFUNDED' } : {}),
      refundStatus,
      refundId: refund.id || null,
      refundError,
    },
  })

  return {
    refundStatus,
    refundId: refund.id || null,
    refundError,
  }
}

async function updateInventory(transaction, items, productsById) {
  // Sort by product ID to enforce consistent lock order and avoid deadlocks.
  const sortedItems = [...items].sort((a, b) => a.id.localeCompare(b.id))

  for (const item of sortedItems) {
    const product = productsById.get(item.id)

    const inventoryWhere = {
      id: product.id,
      inStock: true,
      ...(product.maxQuantity === null
        ? { maxQuantity: null }
        : { maxQuantity: { gte: item.quantity } }),
    }

    const inventoryData =
      product.maxQuantity === null
        ? { inStock: true }
        : { maxQuantity: { decrement: item.quantity } }

    const result = await transaction.product.updateMany({
      where: inventoryWhere,
      data: inventoryData,
    })

    if (result.count !== 1) {
      const error = new Error(
        `Product ${product.id} is no longer available in the requested quantity.`
      )
      error.code = 'INVENTORY_UNAVAILABLE'
      throw error
    }

    if (product.maxQuantity !== null) {
      await transaction.product.updateMany({
        where: {
          id: product.id,
          maxQuantity: 0,
          inStock: true,
        },
        data: { inStock: false },
      })
      console.log(`Inventory updated: ${product.name} (-${item.quantity})`)
    }
  }
}

// PUBLIC — POST /api/verify-payment
app.post('/api/verify-payment', async (req, res) => {
  try {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      items,
      shipping,
    } = req.body

    if (
      typeof razorpay_order_id !== 'string' || !razorpay_order_id.trim() ||
      typeof razorpay_payment_id !== 'string' || !razorpay_payment_id.trim() ||
      typeof razorpay_signature !== 'string' || !/^[a-f0-9]{64}$/i.test(razorpay_signature)
    ) {
      return res.status(400).json({
        success: false,
        error: 'Missing or invalid verification fields.',
      })
    }

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'At least one item is required.',
      })
    }

    // 1. Verify Razorpay HMAC signature
    const expectedSignature = crypto
      .createHmac('sha256', RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex')

    const expectedBuffer = Buffer.from(expectedSignature, 'hex')
    const receivedBuffer = Buffer.from(razorpay_signature, 'hex')

    if (!crypto.timingSafeEqual(expectedBuffer, receivedBuffer)) {
      console.warn(`Payment signature mismatch for order ${razorpay_order_id}`)
      return res.status(400).json({
        success: false,
        error: 'Payment signature verification failed.',
      })
    }

    // 2. Idempotency check (matches either payment ID or order ID)
    const existingOrder = await prisma.order.findFirst({
      where: {
        OR: [
          { razorpayPaymentId: razorpay_payment_id },
          { razorpayOrderId: razorpay_order_id },
        ],
      },
    })

    if (existingOrder) {
      console.log(`Payment already processed: ${razorpay_payment_id}`)
      const { statusCode, body } = buildExistingOrderResponse(existingOrder)
      return res.status(statusCode).json(body)
    }

    // 3. Fetch authoritative order + payment state from Razorpay in parallel
    const [razorpayOrder, razorpayPayment] = await Promise.all([
      razorpay.orders.fetch(razorpay_order_id),
      razorpay.payments.fetch(razorpay_payment_id),
    ])

    if (razorpayPayment.order_id !== razorpay_order_id) {
      return res.status(400).json({
        success: false,
        error: 'Payment does not belong to this order.',
      })
    }

    if (razorpayPayment.currency !== 'INR' || razorpayOrder.currency !== 'INR') {
      return res.status(400).json({
        success: false,
        error: 'Invalid payment currency.',
      })
    }

    // Do NOT create a DB order if payment hasn't been captured yet.
    if (razorpayPayment.status !== 'captured') {
      console.log(`Payment not captured yet: ${razorpay_payment_id} (${razorpayPayment.status})`)
      return res.status(409).json({
        success: false,
        payment_status: razorpayPayment.status,
        error: 'Payment has not been captured yet. Please retry shortly.',
      })
    }

    // 4. Normalize shipping safely (never throw after funds are captured)
    const safeShipping = shipping && typeof shipping === 'object' ? shipping : {}
    const shippingData = {
      shippingName: typeof safeShipping.name === 'string' ? safeShipping.name.trim() || null : null,
      shippingPhone: typeof safeShipping.phone === 'string' ? safeShipping.phone.trim() || null : null,
      shippingEmail: typeof safeShipping.email === 'string' ? safeShipping.email.trim().toLowerCase() || null : null,
      shippingStreet: typeof safeShipping.street === 'string' ? safeShipping.street.trim() || null : null,
      shippingCity: typeof safeShipping.city === 'string' ? safeShipping.city.trim() || null : null,
      shippingState: typeof safeShipping.state === 'string' ? safeShipping.state.trim() || null : null,
      shippingPin: typeof safeShipping.pin === 'string' ? safeShipping.pin.trim() || null : null,
    }

    // 5. Merge and validate items
    const mergedItems = new Map()
    for (const item of items) {
      if (
        !item ||
        typeof item.id !== 'string' ||
        !Number.isInteger(item.quantity) ||
        item.quantity <= 0
      ) {
        return res.status(400).json({
          success: false,
          error: 'Invalid item in order.',
        })
      }
      mergedItems.set(item.id, (mergedItems.get(item.id) || 0) + item.quantity)
    }

    const normalizedItems = Array.from(mergedItems, ([id, quantity]) => ({ id, quantity }))
    const productIds = normalizedItems.map(item => item.id)

    const products = await prisma.product.findMany({
      where: { id: { in: productIds } },
    })

    const productsById = new Map(products.map(p => [p.id, p]))
    const allProductsExist = products.length === productIds.length

    let totalAmountINR = 0
    const orderItems = []

    if (allProductsExist) {
      for (const item of normalizedItems) {
        const product = productsById.get(item.id)
        totalAmountINR += product.price * item.quantity
        orderItems.push({
          productId: product.id,
          name: product.name,
          price: product.price,
          quantity: item.quantity,
        })
      }
    }

    const expectedPaise = Math.round(totalAmountINR * 100)
    const amountMatches =
      allProductsExist &&
      razorpayPayment.amount === razorpayOrder.amount &&
      expectedPaise === razorpayPayment.amount

    // 6. Record the captured payment (handle concurrent P2002 race cleanly)
    let savedOrder
    try {
      savedOrder = await prisma.order.create({
        data: {
          razorpayOrderId: razorpay_order_id,
          razorpayPaymentId: razorpay_payment_id,
          amountINR: Math.round(razorpayPayment.amount / 100),
          status: amountMatches ? 'PAYMENT_VERIFIED' : 'PAYMENT_REQUIRES_REVIEW',
          ...shippingData,
          ...(amountMatches ? { items: { create: orderItems } } : {}),
        },
      })
    } catch (err) {
      if (err.code === 'P2002') {
        const raceOrder = await prisma.order.findFirst({
          where: {
            OR: [
              { razorpayPaymentId: razorpay_payment_id },
              { razorpayOrderId: razorpay_order_id },
            ],
          },
        })
        if (raceOrder) {
          const { statusCode, body } = buildExistingOrderResponse(raceOrder)
          return res.status(statusCode).json(body)
        }
      }
      throw err
    }

    // Payment was captured, but items/prices didn't match — preserved in DB for review.
    if (!amountMatches) {
      console.warn(
        `Captured payment ${razorpay_payment_id} requires review: ` +
        `computed ${expectedPaise} paise, order ${razorpayOrder.amount}, paid ${razorpayPayment.amount}`
      )
      return res.status(202).json({
        success: false,
        outcome: 'PAYMENT_REQUIRES_REVIEW',
        error: 'Payment was captured, but order details require manual review. Please contact support.',
        payment_id: razorpay_payment_id,
        order_id: razorpay_order_id,
      })
    }

    // 7. Atomically decrement inventory and mark order PAID
    try {
      await prisma.$transaction(async transaction => {
        await updateInventory(transaction, normalizedItems, productsById)

        await transaction.order.update({
          where: { id: savedOrder.id },
          data: { status: 'PAID' },
        })
      })
    } catch (error) {
      if (error.code !== 'INVENTORY_UNAVAILABLE') {
        throw error
      }

      console.warn(`Inventory unavailable for order ${razorpay_order_id}. Starting refund.`)

      const refundResult = await processFullRefund(
        savedOrder.id,
        razorpay_payment_id,
        razorpay_order_id
      )

      const refundResponses = {
        PROCESSED: {
          outcome: 'REFUNDED',
          message: 'Item went out of stock. Your payment has been automatically refunded.',
        },
        PENDING: {
          outcome: 'REFUND_PENDING',
          message: 'Item went out of stock. Your refund is being processed.',
        },
        FAILED: {
          outcome: 'REFUND_FAILED',
          message: 'Item went out of stock and automatic refund failed. Please contact support.',
        },
      }

      const response = refundResponses[refundResult.refundStatus]

      return res.status(refundResult.refundStatus === 'PENDING' ? 202 : 200).json({
        success: false,
        ...response,
        error: response.message,
        payment_id: razorpay_payment_id,
        order_id: razorpay_order_id,
        refund_id: refundResult.refundId,
        refund_status: refundResult.refundStatus,
      })
    }

    console.log(`Order confirmed & saved: ${razorpay_order_id}`)

    // 8. Dispatch emails without blocking the checkout response
    void Promise.allSettled([
      sendOrderConfirmationEmail({
        paymentId: razorpay_payment_id,
        orderId: razorpay_order_id,
        amount: totalAmountINR,
        items: orderItems,
        shipping: {
          name: shippingData.shippingName || 'Customer',
          email: shippingData.shippingEmail,
          street: shippingData.shippingStreet || '',
          city: shippingData.shippingCity || '',
          state: shippingData.shippingState || '',
          pin: shippingData.shippingPin || '',
        },
      }),
      sendAdminOrderAlert({
        amount: totalAmountINR,
        items: orderItems,
        shipping: {
          name: shippingData.shippingName,
          email: shippingData.shippingEmail,
          phone: shippingData.shippingPhone,
        },
      }),
    ])

    return res.status(200).json({
      success: true,
      outcome: 'ORDER_CONFIRMED',
      message: 'Payment verified.',
      payment_id: razorpay_payment_id,
      order_id: razorpay_order_id,
    })
  } catch (error) {
    console.error('verify-payment error:', error)
    return res.status(500).json({
      success: false,
      error: 'Verification error. Contact support.',
    })
  }
})

// ══════════════════════════════════════════════════════════════════════════════
// PUBLIC — POST /api/contact
//
// Dual-write: saves ContactMessage to DB + sends email via Nodemailer.
// If SMTP is not configured, still returns 200 (form works, email is skipped).
// ══════════════════════════════════════════════════════════════════════════════
app.post('/api/contact', async (req, res) => {
  try {
    const { name, email, topic, message } = req.body || {}

    if (
      typeof name !== 'string' || !name.trim() ||
      typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) ||
      typeof message !== 'string' || !message.trim()
    ) {
      return res.status(400).json({
        success: false,
        error: 'Valid name, email, and message are required.',
      })
    }

    const cleanName = name.trim()
    const cleanEmail = email.trim().toLowerCase()
    const cleanTopic = typeof topic === 'string' && topic.trim() ? topic.trim() : 'Other'
    const cleanMessage = message.trim()

    console.log(`Contact form — ${cleanName} <${cleanEmail}> [${cleanTopic}]`)

    await prisma.contactMessage.create({
      data: {
        name: cleanName,
        email: cleanEmail,
        topic: cleanTopic,
        message: cleanMessage,
      },
    })

    if (brevoClient) {
      const sender = (process.env.EMAIL_USER || '').trim()
      const recipientEmail = (process.env.CONTACT_EMAIL || '').trim() || sender

      if (sender && recipientEmail) {
        try {
          await brevoClient.transactionalEmails.sendTransacEmail({
            sender: { name: 'PahariKnits', email: sender },
            to: [{ email: recipientEmail }],
            replyTo: { email: cleanEmail, name: cleanName },
            subject: `[PahariKnits Contact] ${cleanTopic} — from ${cleanName}`,
            textContent: `Name:    ${cleanName}\nEmail:   ${cleanEmail}\nTopic:   ${cleanTopic}\n\n${cleanMessage}`,
            htmlContent: `
              <div style="font-family:sans-serif;max-width:600px">
                <h2 style="color:#1D3461">New contact message</h2>
                <table style="width:100%;border-collapse:collapse">
                  <tr><td style="padding:4px 8px;color:#666">Name</td><td style="padding:4px 8px"><strong>${escapeHtml(cleanName)}</strong></td></tr>
                  <tr><td style="padding:4px 8px;color:#666">Email</td><td style="padding:4px 8px"><a href="mailto:${escapeHtml(cleanEmail)}">${escapeHtml(cleanEmail)}</a></td></tr>
                  <tr><td style="padding:4px 8px;color:#666">Topic</td><td style="padding:4px 8px">${escapeHtml(cleanTopic)}</td></tr>
                </table>
                <div style="margin-top:16px;padding:16px;background:#F7F5F1;border-radius:8px">
                  <p style="margin:0;white-space:pre-wrap">${escapeHtml(cleanMessage)}</p>
                </div>
              </div>
            `,
          })
          console.log(`Contact email sent to ${recipientEmail}`)
        } catch (emailErr) {
          console.error('Contact email failed (message saved to DB):', emailErr)
        }
      }
    }

    return res.status(200).json({
      success: true,
      message: 'Message received. We will reply within 24 hours.',
    })
  } catch (err) {
    console.error('contact error:', err)
    return res.status(500).json({
      success: false,
      error: 'Failed to send message. Please try again.',
    })
  }
})

// ── 1. Route to SEND the OTP ──
const OTP_TTL_MS = 10 * 60 * 1000
const OTP_COOLDOWN_MS = 30 * 1000
const OTP_MAX_ATTEMPTS = 5

function pruneExpiredOtps() {
  const now = Date.now()
  for (const [key, record] of otpStore.entries()) {
    if (now > record.expiresAt) otpStore.delete(key)
  }
}

app.post('/api/auth/send-otp', async (req, res) => {
  const rawEmail = req.body?.email
  if (typeof rawEmail !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail.trim())) {
    return res.status(400).json({ success: false, error: 'A valid email is required.' })
  }

  pruneExpiredOtps()

  const normalizedEmail = rawEmail.trim().toLowerCase()
  const existing = otpStore.get(normalizedEmail)
  if (existing && Date.now() - existing.sentAt < OTP_COOLDOWN_MS) {
    return res.status(429).json({
      success: false,
      error: 'Please wait 30 seconds before requesting another code.',
    })
  }

  const otp = crypto.randomInt(1000, 10000).toString()

  otpStore.set(normalizedEmail, {
    otp,
    expiresAt: Date.now() + OTP_TTL_MS,
    sentAt: Date.now(),
    attempts: 0,
  })

  try {
    if (!brevoClient) {
      console.warn('Brevo is not configured. OTP printed to console instead.')
      console.log(`\n[DEV MODE] OTP for ${normalizedEmail} is: ${otp}\n`)
      return res.json({ success: true, message: 'OTP generated (Dev Mode)' })
    }

    await brevoClient.transactionalEmails.sendTransacEmail({
      sender: { name: 'PahariKnits', email: process.env.EMAIL_USER },
      to: [{ email: normalizedEmail }],
      subject: 'Your PahariKnits Login Code',
      htmlContent: `
        <div style="font-family: sans-serif; text-align: center; padding: 20px;">
          <h2 style="color: #1A2D50;">PahariKnits Login</h2>
          <p>Your one-time secure login code is:</p>
          <h1 style="font-size: 40px; color: #B8892E; letter-spacing: 4px;">${otp}</h1>
          <p style="color: #666; font-size: 12px;">This code expires in 10 minutes. Do not share it with anyone.</p>
        </div>
      `,
    })

    return res.json({ success: true, message: 'OTP sent!' })
  } catch (error) {
    otpStore.delete(normalizedEmail)
    console.error('Email error:', error)
    return res.status(500).json({ success: false, error: 'Failed to send email.' })
  }
})

// ── 2. Route to VERIFY the OTP ──
app.post('/api/auth/verify-otp', (req, res) => {
  const { email, otp } = req.body || {}
  if (typeof email !== 'string' || typeof otp !== 'string') {
    return res.status(400).json({ success: false, error: 'Email and OTP are required.' })
  }

  const normalizedEmail = email.trim().toLowerCase()
  const record = otpStore.get(normalizedEmail)

  if (!record || Date.now() > record.expiresAt) {
    otpStore.delete(normalizedEmail)
    return res.status(400).json({ success: false, error: 'Invalid or expired OTP.' })
  }

  const expectedBuf = Buffer.from(record.otp, 'utf8')
  const receivedBuf = Buffer.from(otp.trim(), 'utf8')
  const matches =
    expectedBuf.length === receivedBuf.length &&
    crypto.timingSafeEqual(expectedBuf, receivedBuf)

  if (!matches) {
    record.attempts += 1
    if (record.attempts >= OTP_MAX_ATTEMPTS) {
      otpStore.delete(normalizedEmail)
      return res.status(429).json({
        success: false,
        error: 'Too many invalid attempts. Please request a new code.',
      })
    }
    return res.status(400).json({ success: false, error: 'Invalid or expired OTP.' })
  }

  otpStore.delete(normalizedEmail)

  const token = jwt.sign(
    { email: normalizedEmail, role: 'customer' },
    JWT_SECRET,
    { expiresIn: '30d' }
  )

  console.log(`Email verified: ${normalizedEmail}`)
  return res.json({ success: true, email: normalizedEmail, token })
})

// ══════════════════════════════════════════════════════════════════════════════
// PUBLIC — GET /api/feedback/check
//
// Checks if feedback already exists for a given product and customer.
// ══════════════════════════════════════════════════════════════════════════════
app.get('/api/feedback/check', async (req, res) => {
  try {
    const productId = typeof req.query.productId === 'string' ? req.query.productId.trim() : ''
    const customerName = typeof req.query.customerName === 'string' ? req.query.customerName.trim() : ''

    if (!productId || !customerName) {
      return res.status(400).json({ success: false, error: 'productId and customerName are required.' })
    }

    const product = await prisma.product.findUnique({ where: { id: productId } })
    if (!product) {
      return res.status(404).json({ success: false, error: 'Product not found.' })
    }

    const existingFeedback = await prisma.feedback.findUnique({
      where: {
        productId_customerName: { productId, customerName },
      },
    })

    return res.json({ success: true, exists: Boolean(existingFeedback) })
  } catch (err) {
    console.error('feedback check error:', err)
    return res.status(500).json({ success: false, error: 'Failed to check feedback.' })
  }
})

// ══════════════════════════════════════════════════════════════════════════════
// PUBLIC — POST /api/feedback
//
// Saves user feedback (rating + message) to the database.
// Now includes productId and customerName, with a uniqueness check.
// ══════════════════════════════════════════════════════════════════════════════
app.post('/api/feedback', async (req, res) => {
  try {
    const { rating, feedback, productId, customerName } = req.body || {}

    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return res.status(400).json({ success: false, error: 'An integer rating between 1 and 5 is required.' })
    }
    if (typeof productId !== 'string' || !productId.trim() || typeof customerName !== 'string' || !customerName.trim()) {
      return res.status(400).json({ success: false, error: 'productId and customerName are required.' })
    }

    const cleanProductId = productId.trim()
    const cleanCustomerName = customerName.trim()

    const product = await prisma.product.findUnique({ where: { id: cleanProductId } })
    if (!product) {
      return res.status(404).json({ success: false, error: 'Product not found.' })
    }

    await prisma.feedback.create({
      data: {
        rating,
        message: typeof feedback === 'string' && feedback.trim() ? feedback.trim() : null,
        productId: cleanProductId,
        customerName: cleanCustomerName,
      },
    })

    console.log(`New Feedback — Rating: ${rating}/5 for ${cleanProductId} by ${cleanCustomerName}`)
    return res.status(201).json({ success: true, message: 'Feedback received. Thank you!' })
  } catch (err) {
    if (err.code === 'P2002') {
      return res.status(409).json({ success: false, error: 'Feedback for this product already exists.' })
    }
    console.error('feedback error:', err)
    return res.status(500).json({ success: false, error: 'Failed to save feedback.' })
  }
})


// ══════════════════════════════════════════════════════════════════════════════
// ADMIN — POST /api/admin/login
//
// Credentials are stored purely in .env (ADMIN_USERNAME, ADMIN_PASSWORD).
// No DB lookup — keeps attack surface minimal.
// Returns a JWT valid for 8 hours.
// ══════════════════════════════════════════════════════════════════════════════
app.post('/api/admin/login', (req, res) => {
  const { username, password } = req.body || {}

  if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
    return res.status(400).json({ success: false, error: 'username and password are required.' })
  }

  const cleanUser = (ADMIN_USERNAME || '').trim()
  const cleanPass = (ADMIN_PASSWORD || '').trim()

  const userBuf = Buffer.from(username, 'utf8')
  const cleanUserBuf = Buffer.from(cleanUser, 'utf8')
  const passBuf = Buffer.from(password, 'utf8')
  const cleanPassBuf = Buffer.from(cleanPass, 'utf8')

  const userMatch =
    userBuf.length === cleanUserBuf.length &&
    crypto.timingSafeEqual(userBuf, cleanUserBuf)
  const passMatch =
    passBuf.length === cleanPassBuf.length &&
    crypto.timingSafeEqual(passBuf, cleanPassBuf)

  if (!userMatch || !passMatch) {
    console.warn(`Failed admin login attempt for username: "${username}"`)
    return res.status(401).json({ success: false, error: 'Invalid credentials.' })
  }

  const token = jwt.sign(
    { username: cleanUser, role: 'admin' },
    JWT_SECRET,
    { expiresIn: '8h' }
  )

  console.log(`Admin login: ${cleanUser}`)
  return res.json({ success: true, token })
})

function validateProductPayload(body) {
  const {
    name, price, category, origin, description, images,
    badge, inStock, material, dimensions, care, maxQuantity,
  } = body || {}

  const requiredStrings = { name, category, origin, description }
  const missing = Object.entries(requiredStrings)
    .filter(([, v]) => typeof v !== 'string' || !v.trim())
    .map(([k]) => k)

  if (missing.length) {
    return { error: `Missing or invalid fields: ${missing.join(', ')}` }
  }

  const numericPrice = Number(price)
  if (!Number.isFinite(numericPrice) || numericPrice <= 0) {
    return { error: 'price must be a positive number (INR).' }
  }

  if (!Array.isArray(images)) {
    return { error: 'images must be a non-empty array of URLs.' }
  }
  const cleanImages = images
    .filter(u => typeof u === 'string')
    .map(u => u.trim())
    .filter(Boolean)

  if (cleanImages.length === 0) {
    return { error: 'images must contain at least one valid URL.' }
  }

  let parsedMaxQty = null
  if (maxQuantity !== undefined && maxQuantity !== null && maxQuantity !== '') {
    const num = Number(maxQuantity)
    if (!Number.isInteger(num) || num <= 0) {
      return { error: 'maxQuantity must be a positive integer or empty.' }
    }
    parsedMaxQty = num
  }

  return {
    data: {
      name: name.trim(),
      price: Math.round(numericPrice),
      category: category.trim().toLowerCase(),
      origin: origin.trim(),
      description: description.trim(),
      images: cleanImages,
      badge: typeof badge === 'string' && badge.trim() ? badge.trim() : null,
      inStock: typeof inStock === 'boolean' ? inStock : true,
      material: typeof material === 'string' && material.trim() ? material.trim() : null,
      dimensions: typeof dimensions === 'string' && dimensions.trim() ? dimensions.trim() : null,
      care: typeof care === 'string' && care.trim() ? care.trim() : null,
      maxQuantity: parsedMaxQty,
    },
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// ADMIN — GET /api/admin/products
// Returns all products with full detail (no related query needed here).
// ══════════════════════════════════════════════════════════════════════════════
app.get('/api/admin/products', requireAdmin, async (req, res) => {
  try {
    const products = await prisma.product.findMany({ orderBy: { createdAt: 'asc' } })
    res.json({ success: true, products: products.map(normaliseProduct) })
  } catch (err) {
    console.error('admin GET products error:', err)
    res.status(500).json({ success: false, error: 'Failed to fetch products.' })
  }
})

// ══════════════════════════════════════════════════════════════════════════════
// ADMIN — POST /api/admin/products
//
// Body: { name, price, category, origin, description, images, badge?,
//         inStock?, material?, dimensions?, care? }
// ══════════════════════════════════════════════════════════════════════════════
app.post('/api/admin/products', requireAdmin, async (req, res) => {
  try {
    const { data, error } = validateProductPayload(req.body)
    if (error) {
      return res.status(400).json({ success: false, error })
    }

    const product = await prisma.product.create({ data })
    console.log(`Product added: ${product.id} — ${product.name}`)
    return res.status(201).json({ success: true, product: normaliseProduct(product) })
  } catch (err) {
    console.error('admin POST product error:', err)
    return res.status(500).json({ success: false, error: 'Failed to create product.' })
  }
})

// ══════════════════════════════════════════════════════════════════════════════
// ADMIN — PUT /api/admin/products/:id
// Updates an existing product so you can archive/edit without breaking orders.
// ══════════════════════════════════════════════════════════════════════════════
app.put('/api/admin/products/:id', requireAdmin, async (req, res) => {
  try {
    const { data, error } = validateProductPayload(req.body)
    if (error) {
      return res.status(400).json({ success: false, error })
    }

    const product = await prisma.product.update({
      where: { id: req.params.id },
      data,
    })

    console.log(`Product updated: ${product.id} — ${product.name}`)
    return res.json({ success: true, product: normaliseProduct(product) })
  } catch (err) {
    if (err.code === 'P2025') {
      return res.status(404).json({ success: false, error: 'Product not found.' })
    }
    console.error('admin PUT product error:', err)
    return res.status(500).json({ success: false, error: 'Failed to update product.' })
  }
})

// ══════════════════════════════════════════════════════════════════════════════
// ADMIN — DELETE /api/admin/products/:id
//
// Cannot delete a product that is referenced in existing orders (Prisma will
// throw P2003 foreign key violation — caught and returned as a 409).
// ══════════════════════════════════════════════════════════════════════════════
app.delete('/api/admin/products/:id', requireAdmin, async (req, res) => {
  try {
    await prisma.product.delete({ where: { id: req.params.id } })
    console.log(`🗑️   Product deleted: ${req.params.id}`)
    res.json({ success: true, deletedId: req.params.id })
  } catch (err) {
    if (err.code === 'P2003') {
      return res.status(409).json({
        success: false,
        error: 'Cannot delete: this product is referenced in existing orders. Archive it (set inStock=false) instead.',
      })
    }
    if (err.code === 'P2025') {
      return res.status(404).json({ success: false, error: 'Product not found.' })
    }
    console.error('admin DELETE product error:', err)
    res.status(500).json({ success: false, error: 'Failed to delete product.' })
  }
})

// ══════════════════════════════════════════════════════════════════════════════
// ADMIN — GET /api/admin/orders
// Returns all orders with their items, newest first.
// ══════════════════════════════════════════════════════════════════════════════
app.get('/api/admin/orders', requireAdmin, async (req, res) => {
  try {
    const orders = await prisma.order.findMany({
      include: { items: true },
      orderBy: { createdAt: 'desc' },
    })
    res.json({ success: true, orders })
  } catch (err) {
    console.error('admin GET orders error:', err)
    res.status(500).json({ success: false, error: 'Failed to fetch orders.' })
  }
})

// ══════════════════════════════════════════════════════════════════════════════
// ADMIN — DELETE /api/admin/orders/:id
// Deletes the order and its items (Cascade defined in schema).
// ══════════════════════════════════════════════════════════════════════════════
app.delete('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  try {
    await prisma.order.delete({ where: { id: req.params.id } })
    console.log(`🗑️   Order deleted: ${req.params.id}`)
    res.json({ success: true, deletedId: req.params.id })
  } catch (err) {
    if (err.code === 'P2025') {
      return res.status(404).json({ success: false, error: 'Order not found.' })
    }
    console.error('admin DELETE order error:', err)
    res.status(500).json({ success: false, error: 'Failed to delete order.' })
  }
})

// ── Start ─────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n🚀  PahariKnits API  →  http://localhost:${PORT}`)
  console.log(`\n    --- PUBLIC ROUTES ---`)
  console.log(`    GET    /                        (Health check)`)
  console.log(`    GET    /api/products            (?category=)`)
  console.log(`    GET    /api/products/:id`)
  console.log(`    POST   /api/create-order        (Razorpay)`)
  console.log(`    POST   /api/verify-payment      (Razorpay + DB + Brevo)`)
  console.log(`    POST   /api/login               (Phone auth fallback)`)
  console.log(`    POST   /api/auth/send-otp       (Brevo email OTP)`)
  console.log(`    POST   /api/auth/verify-otp     (Verify OTP)`)
  console.log(`    GET    /api/orders              (?email=)`)
  console.log(`    POST   /api/orders/:id/deliver  (Update delivery status)`)
  console.log(`    POST   /api/returns             (Submit return request)`)
  console.log(`    POST   /api/contact             (DB + Brevo email)`)
  console.log(`    GET    /api/feedback/check      (DB check)`)
  console.log(`    POST   /api/feedback            (DB write)`)
  
  console.log(`\n    --- ADMIN ROUTES (JWT Required) ---`)
  console.log(`    POST   /api/admin/login`)
  console.log(`    GET    /api/admin/products`)
  console.log(`    POST   /api/admin/products`)
  console.log(`    DELETE /api/admin/products/:id`)
  console.log(`    GET    /api/admin/orders`)
  console.log(`    DELETE /api/admin/orders/:id`)
  console.log(`    GET    /api/admin/returns`)
  console.log(`    POST   /api/admin/returns       (Receive/Refund action)\n`)
})
