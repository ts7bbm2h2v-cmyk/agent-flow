require("dotenv").config();
const express = require("express");
const path = require("path");
const twilio = require("twilio");

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const twilioClient = twilio(
  process.env.TWILIO_ACCOUNT_SID,
  process.env.TWILIO_AUTH_TOKEN
);
const FROM_NUMBER = process.env.TWILIO_PHONE_NUMBER;
const NOTIFY_MODE = (process.env.NOTIFICATION_TYPE || "sms").toLowerCase();
const PORT = parseInt(process.env.PORT || "3000", 10);
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, "");

// In-memory order store: orderId -> order object
const orders = new Map();
let nextOrderId = 1;

function generateOrderId() {
  return String(nextOrderId++).padStart(3, "0");
}

// GET /api/config — frontend uses this to show the active notification mode
app.get("/api/config", (_req, res) => {
  res.json({ mode: NOTIFY_MODE });
});

// POST /api/orders — create a new order
app.post("/api/orders", (req, res) => {
  const { vendorName, customerName, customerPhone, items } = req.body;

  if (!vendorName || !customerPhone) {
    return res.status(400).json({ error: "vendorName and customerPhone are required" });
  }

  const phone = normalisePhone(customerPhone);
  if (!phone) {
    return res.status(400).json({ error: "Invalid phone number — use UK format e.g. 07911 123456" });
  }

  const id = generateOrderId();
  const order = {
    id,
    vendorName,
    customerName: customerName || "Customer",
    customerPhone: phone,
    items: items || "",
    status: "pending",   // pending | notified | collected
    createdAt: Date.now(),
    notifiedAt: null,
  };

  orders.set(id, order);
  res.status(201).json(order);
});

// GET /api/orders — list all active (non-collected) orders
app.get("/api/orders", (_req, res) => {
  const active = [...orders.values()]
    .filter((o) => o.status !== "collected")
    .sort((a, b) => a.createdAt - b.createdAt);
  res.json(active);
});

// POST /api/orders/:id/ready — mark ready and notify customer
app.post("/api/orders/:id/ready", async (req, res) => {
  const order = orders.get(req.params.id);
  if (!order) return res.status(404).json({ error: "Order not found" });

  const prevStatus = order.status;
  order.status = "notified";
  order.notifiedAt = Date.now();

  const results = { sms: null, call: null };

  try {
    if (NOTIFY_MODE === "sms" || NOTIFY_MODE === "both") {
      const msg = await sendSms(order);
      results.sms = msg.sid;
    }
    if (NOTIFY_MODE === "call" || NOTIFY_MODE === "both") {
      const call = await makeCall(order);
      results.call = call.sid;
    }
  } catch (err) {
    order.status = prevStatus;
    order.notifiedAt = null;
    return res.status(502).json({ error: "Twilio error", detail: err.message });
  }

  res.json({ order, results });
});

// GET /api/orders/:id/twiml — TwiML served to Twilio for voice calls
app.get("/api/orders/:id/twiml", (req, res) => {
  const order = orders.get(req.params.id);
  if (!order) {
    res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<Response><Say voice="Polly.Amy" language="en-GB">Sorry, your order could not be found. Please check with the vendor.</Say></Response>`);
    return;
  }

  const name = sanitiseTwiml(order.customerName);
  const vendor = sanitiseTwiml(order.vendorName);
  const itemsLine = order.items ? ` for ${sanitiseTwiml(order.items)}` : "";

  const speech = `Hello, ${name}. Your order at ${vendor}${itemsLine} is now ready to collect. Please come to the counter to pick it up. Thank you!`;

  res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="Polly.Amy" language="en-GB">${speech}</Say>
  <Pause length="1"/>
  <Say voice="Polly.Amy" language="en-GB">${speech}</Say>
</Response>`);
});

// POST /api/orders/:id/collected — mark as collected
app.post("/api/orders/:id/collected", (req, res) => {
  const order = orders.get(req.params.id);
  if (!order) return res.status(404).json({ error: "Order not found" });
  order.status = "collected";
  res.json(order);
});

// DELETE /api/orders/:id — remove an order entirely
app.delete("/api/orders/:id", (req, res) => {
  if (!orders.has(req.params.id)) return res.status(404).json({ error: "Order not found" });
  orders.delete(req.params.id);
  res.json({ deleted: req.params.id });
});

// ── Twilio helpers ────────────────────────────────────────────────────────────

async function sendSms(order) {
  const body =
    `Hi ${order.customerName}! Your order at ${order.vendorName}` +
    (order.items ? ` (${order.items})` : "") +
    ` is ready to collect. Come pick it up! 🍽️`;

  return twilioClient.messages.create({
    body,
    from: FROM_NUMBER,
    to: order.customerPhone,
  });
}

async function makeCall(order) {
  // Twilio fetches this URL to get TwiML instructions for the call
  const twimlUrl = `${PUBLIC_URL}/api/orders/${order.id}/twiml`;

  return twilioClient.calls.create({
    from: FROM_NUMBER,
    to: order.customerPhone,
    url: twimlUrl,
  });
}

// Strip XML-special chars from strings embedded in TwiML
function sanitiseTwiml(str) {
  return String(str || "")
    .replace(/&/g, "and")
    .replace(/[<>"']/g, "");
}

// Normalise UK phone numbers to E.164
function normalisePhone(raw) {
  const n = raw.replace(/[\s\-().]/g, "");
  if (/^\+/.test(n))   return /^\+\d{7,15}$/.test(n) ? n : null;
  if (/^07\d{9}$/.test(n)) return "+44" + n.slice(1);
  if (/^447\d{9}$/.test(n)) return "+" + n;
  if (/^\d{7,15}$/.test(n)) return "+" + n;
  return null;
}

app.listen(PORT, () => {
  console.log(`Hackney Bridge Alerts  →  http://localhost:${PORT}`);
  console.log(`Notification mode: ${NOTIFY_MODE}  |  TwiML base: ${PUBLIC_URL}`);
});
