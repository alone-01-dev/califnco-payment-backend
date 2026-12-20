
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const path = require("path");

const { initializeApp, cert, getApps } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { getAuth } = require("firebase-admin/auth");
const { getMessaging } = require("firebase-admin/messaging");
const Razorpay = require("razorpay");
const { sendEmail } = require("../services/emailService");
const {
  getProductsFromSheet,
} = require("../services/googleSheetsService");
const {
  generateInstagramCaption,
} = require("../services/geminiCaptionService");

const app = express();

app.use(cors());
app.use(express.json());

// =====================================================
// FIREBASE ADMIN INITIALIZATION
// =====================================================

let serviceAccount;

if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
  serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
} else {
  const serviceAccountPath = path.resolve(
    process.env.FIREBASE_SERVICE_ACCOUNT_PATH || "./serviceAccountKey.json"
  );

  serviceAccount = require(serviceAccountPath);
}

const firebaseApp = getApps().length
  ? getApps()[0]
  : initializeApp({
      credential: cert(serviceAccount),
    });

const db = getFirestore(firebaseApp, "default");
const auth = getAuth(firebaseApp);
const messaging = getMessaging(firebaseApp);

// =====================================================
// FIREBASE CLOUD MESSAGING (FCM)
// =====================================================

async function sendPushNotification({
  userId,
  title,
  body,
  orderId,
  orderType,
}) {
  try {
    const userSnap = await db.collection("users").doc(userId).get();

    if (!userSnap.exists) {
      console.log("FCM user document not found:", userId);
      return;
    }

    const token = userSnap.data().fcmToken;

    if (typeof token !== "string" || !token.trim()) {
      console.log("FCM token not found for user:", userId);
      return;
    }

    const messageId = await messaging.send({
      token,
      notification: { title, body },
      data: {
        orderId: String(orderId || ""),
        orderType: String(orderType || ""),
      },
      android: {
        priority: "high",
      },
    });

    console.log("FCM push notification sent:", messageId);
  } catch (error) {
    console.error("FCM push notification error:", error.message);
  }
}

// =====================================================
// TEXTBEE SMS
// =====================================================

async function getUserPhoneNumber(userId) {
  try {
    const userSnap = await db.collection("users").doc(userId).get();

    if (!userSnap.exists) {
      console.log("User document not found:", userId);
      return null;
    }

    const phone = userSnap.data().phone;

    if (typeof phone !== "string" || !phone.trim()) {
      console.log("Phone number not found:", userId);
      return null;
    }

    return phone.trim();
  } catch (error) {
    console.error("Could not retrieve user phone:", error.message);
    return null;
  }
}

async function sendSms({ phoneNumber, message }) {
  try {
    if (!process.env.TEXTBEE_API_KEY) {
      console.error("TextBee API key is missing.");
      return { success: false, error: "TextBee API key is missing." };
    }

    if (!phoneNumber || !message) {
      console.error("SMS phone number or message is missing.");
      return {
        success: false,
        error: "Phone number or message is missing.",
      };
    }

    const response = await fetch(
      "https://api.textbee.dev/api/v1/gateway/send-sms",
      {
        method: "POST",
        headers: {
          "x-api-key": process.env.TEXTBEE_API_KEY,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          recipients: [phoneNumber],
          message,
        }),
      }
    );

    const result = await response.json().catch(() => ({}));

    if (!response.ok) {
      console.error("TextBee SMS failed:", result);
      return { success: false, error: result };
    }

    console.log("TextBee SMS submitted:", result.smsBatchId || result);

    return {
      success: true,
      smsBatchId: result.smsBatchId || null,
    };
  } catch (error) {
    console.error("TextBee SMS error:", error.message);
    return { success: false, error: error.message };
  }
}

// Send SMS to registered user phone number.

async function sendUserSms({ userId, message }) {
  try {
    const phoneNumber = await getUserPhoneNumber(userId);

    if (!phoneNumber) {
      console.log("SMS skipped because user has no phone number:", userId);
      return { success: false, error: "Phone number not found." };
    }

    return await sendSms({ phoneNumber, message });
  } catch (error) {
    console.error("User SMS error:", error.message);
    return { success: false, error: error.message };
  }
}

// Send SMS to the phone number entered during customer checkout.
// Falls back to the registered phone if the order has no phone field.

async function sendOrderSms({ userId, order, message }) {
  try {
    const orderPhone =
      typeof order?.phone === "string" ? order.phone.trim() : "";

    const phoneNumber =
      orderPhone || await getUserPhoneNumber(userId);

    if (!phoneNumber) {
      console.log("Order SMS skipped: phone number not found.");
      return { success: false, error: "Phone number not found." };
    }

    return await sendSms({ phoneNumber, message });
  } catch (error) {
    console.error("Order SMS error:", error.message);
    return { success: false, error: error.message };
  }
}

// =====================================================
// PAYMENT CONFIRMATION EMAIL
// =====================================================

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => {
    const entities = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };

    return entities[char];
  });
}

async function sendPaymentConfirmationEmail({
  userId,
  orderId,
  amount,
  orderType,
}) {
  try {
    const user = await auth.getUser(userId);

    if (!user.email) {
      console.log("No email address found for user:", userId);
      return;
    }

    const safeOrderId = escapeHtml(orderId);
    const safeAmount = escapeHtml((Number(amount) / 100).toFixed(2));
    const safeOrderType = escapeHtml(orderType);
    const safeName = escapeHtml(user.displayName || "Customer");

    const result = await sendEmail({
      to: user.email,
      subject: "Califnco - Payment Successful",
      html: `
        <div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;padding:24px;color:#333;">
          <h2 style="color:#16834a;">Payment Successful!</h2>
          <p>Hello ${safeName},</p>
          <p>Your payment for your Califnco order has been successfully received.</p>
          <div style="background:#f5f5f5;padding:16px;border-radius:8px;">
            <p><strong>Order ID:</strong> ${safeOrderId}</p>
            <p><strong>Order Type:</strong> ${safeOrderType}</p>
            <p><strong>Amount Paid:</strong> ₹${safeAmount}</p>
            <p><strong>Payment Status:</strong> Paid</p>
          </div>
          <p>Thank you for choosing Califnco!</p>
          <p style="color:#777;font-size:12px;">
            This is an automated payment confirmation email.
          </p>
        </div>
      `,
    });

    if (!result.success) {
      console.error("Payment confirmation email failed:", result.error);
    } else {
      console.log("Payment confirmation email sent:", result.emailId);
    }
  } catch (error) {
    console.error("Payment confirmation email error:", error.message);
  }
}

// =====================================================
// RAZORPAY INITIALIZATION
// =====================================================

if (
  !process.env.RAZORPAY_KEY_ID ||
  !process.env.RAZORPAY_KEY_SECRET
) {
  throw new Error("Razorpay credentials are missing.");
}

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

// =====================================================
// FIREBASE AUTHENTICATION
// =====================================================

async function authenticate(req, res, next) {
  try {
    const header = req.headers.authorization || "";

    if (!header.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    req.user = await auth.verifyIdToken(header.substring(7));

    next();
  } catch (error) {
    console.error("Authentication error:", error.message);

    return res.status(401).json({
      success: false,
      message: "Invalid or expired login token.",
    });
  }
}

// =====================================================
// RAZORPAY SIGNATURE VERIFICATION
// =====================================================

function verifySignature(orderId, paymentId, signature) {
  if (
    typeof signature !== "string" ||
    !/^[a-f0-9]{64}$/i.test(signature)
  ) {
    return false;
  }

  const expected = crypto
    .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest();

  const received = Buffer.from(signature, "hex");

  return (
    received.length === expected.length &&
    crypto.timingSafeEqual(received, expected)
  );
}

// =====================================================
// HEALTH CHECK
// =====================================================

app.get("/", (req, res) => {
  res.json({
    success: true,
    message: "Califnco payment backend is running.",
  });
});

// =====================================================
// TEMPORARY SMS TEST
// =====================================================

app.post("/api/test-sms", authenticate, async (req, res) => {
  try {
    const result = await sendUserSms({
      userId: req.user.uid,
      message: "Califnco SMS test successful! TextBee integration is working.",
    });

    if (!result.success) {
      return res.status(400).json({
        success: false,
        message: "SMS could not be submitted.",
        error: result.error,
      });
    }

    return res.json({
      success: true,
      message: "SMS submitted successfully.",
      smsBatchId: result.smsBatchId,
    });
  } catch (error) {
    console.error("SMS test error:", error.message);

    return res.status(500).json({
      success: false,
      message: "SMS test failed.",
    });
  }
});

// =====================================================
// DEALER: CREATE PAYMENT ORDER
// =====================================================

app.post(
  "/api/dealer-orders/:orderId/payment-order",
  authenticate,
  async (req, res) => {
    try {
      const orderId = req.params.orderId;
      const orderRef = db.collection("dealer_orders").doc(orderId);
      const orderSnap = await orderRef.get();

      if (!orderSnap.exists) {
        return res.status(404).json({
          success: false,
          message: "Dealer order not found.",
        });
      }

      const order = orderSnap.data();

      if (order.dealerId !== req.user.uid) {
        return res.status(403).json({
          success: false,
          message: "You cannot pay for this order.",
        });
      }

      if (order.status !== "approved") {
        return res.status(400).json({
          success: false,
          message: "Order must be approved before payment.",
        });
      }

      if (order.paymentStatus === "paid") {
        return res.status(400).json({
          success: false,
          message: "This order is already paid.",
        });
      }

      if (order.razorpayOrderId) {
        return res.json({
          success: true,
          keyId: process.env.RAZORPAY_KEY_ID,
          razorpayOrderId: order.razorpayOrderId,
          amount: order.razorpayAmount,
          currency: "INR",
        });
      }

      const total = Number(order.total);

      if (!Number.isFinite(total) || total <= 0) {
        return res.status(400).json({
          success: false,
          message: "Invalid order amount.",
        });
      }

      const amount = Math.round(total * 100);

      const razorpayOrder = await razorpay.orders.create({
        amount,
        currency: "INR",
        receipt: `dealer-${orderId}`.substring(0, 40),
        notes: {
          dealerOrderId: orderId,
          dealerId: req.user.uid,
        },
      });

      await orderRef.update({
        razorpayOrderId: razorpayOrder.id,
        razorpayAmount: amount,
        paymentStatus: "pending",
        updatedAt: FieldValue.serverTimestamp(),
      });

      return res.json({
        success: true,
        keyId: process.env.RAZORPAY_KEY_ID,
        razorpayOrderId: razorpayOrder.id,
        amount,
        currency: "INR",
      });
    } catch (error) {
      console.error("Dealer create payment error:", error);

      return res.status(500).json({
        success: false,
        message: "Could not create dealer payment order.",
      });
    }
  }
);

// =====================================================
// DEALER: VERIFY PAYMENT
// =====================================================

app.post(
  "/api/dealer-orders/:orderId/verify-payment",
  authenticate,
  async (req, res) => {
    try {
      const {
        razorpay_order_id,
        razorpay_payment_id,
        razorpay_signature,
      } = req.body;

      if (
        !razorpay_order_id ||
        !razorpay_payment_id ||
        !razorpay_signature
      ) {
        return res.status(400).json({
          success: false,
          message: "Payment verification details are incomplete.",
        });
      }

      const orderRef = db.collection("dealer_orders").doc(req.params.orderId);
      const orderSnap = await orderRef.get();

      if (!orderSnap.exists) {
        return res.status(404).json({
          success: false,
          message: "Dealer order not found.",
        });
      }

      const order = orderSnap.data();

      if (
        order.dealerId !== req.user.uid ||
        order.status !== "approved" ||
        order.razorpayOrderId !== razorpay_order_id
      ) {
        return res.status(403).json({
          success: false,
          message: "Dealer order verification failed.",
        });
      }

      if (
        !verifySignature(
          razorpay_order_id,
          razorpay_payment_id,
          razorpay_signature
        )
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid payment signature.",
        });
      }

      const payment = await razorpay.payments.fetch(razorpay_payment_id);

      if (
        payment.order_id !== razorpay_order_id ||
        payment.status !== "captured" ||
        payment.currency !== "INR" ||
        Number(payment.amount) !== Number(order.razorpayAmount)
      ) {
        return res.status(400).json({
          success: false,
          message: "Payment amount or currency does not match.",
        });
      }

      const paymentWasJustMarkedPaid = await db.runTransaction(
        async (transaction) => {
          const latestSnap = await transaction.get(orderRef);

          if (!latestSnap.exists) {
            throw new Error("Dealer order no longer exists.");
          }

          const latest = latestSnap.data();

          if (
            latest.dealerId !== req.user.uid ||
            latest.razorpayOrderId !== razorpay_order_id
          ) {
            throw new Error("Dealer order verification failed.");
          }

          if (latest.paymentStatus === "paid") {
            if (latest.razorpayPaymentId !== razorpay_payment_id) {
              throw new Error("A different payment is already recorded.");
            }

            return false;
          }

          transaction.update(orderRef, {
            paymentStatus: "paid",
            paymentId: razorpay_payment_id,
            razorpayPaymentId: razorpay_payment_id,
            paidAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });

          return true;
        }
      );

      if (paymentWasJustMarkedPaid) {
        await sendPaymentConfirmationEmail({
          userId: req.user.uid,
          orderId: req.params.orderId,
          amount: order.razorpayAmount,
          orderType: "Dealer Order",
        });

        await sendPushNotification({
          userId: req.user.uid,
          title: "Payment successful",
          body: "Your Califnco dealer order payment has been received.",
          orderId: req.params.orderId,
          orderType: "dealer",
        });

        await sendUserSms({
          userId: req.user.uid,
          message: `Califnco: Your dealer order ${req.params.orderId} payment of Rs. ${(Number(order.razorpayAmount) / 100).toFixed(2)} was successful. Thank you!`,
        });
      }

      return res.json({
        success: true,
        message: "Dealer payment verified successfully.",
        paymentStatus: "paid",
      });
    } catch (error) {
      console.error("Dealer verification error:", error);

      return res.status(500).json({
        success: false,
        message: "Dealer payment verification failed.",
      });
    }
  }
);

// =====================================================
// CUSTOMER: CREATE PAYMENT ORDER
// =====================================================

app.post(
  "/api/customer-orders/:orderId/payment-order",
  authenticate,
  async (req, res) => {
    try {
      const orderId = req.params.orderId;
      const orderRef = db.collection("orders").doc(orderId);
      const orderSnap = await orderRef.get();

      if (!orderSnap.exists) {
        return res.status(404).json({
          success: false,
          message: "Customer order not found.",
        });
      }

      const order = orderSnap.data();

      if (order.customerId !== req.user.uid) {
        return res.status(403).json({
          success: false,
          message: "You cannot pay for this order.",
        });
      }

      if (order.paymentMethod !== "Razorpay") {
        return res.status(400).json({
          success: false,
          message: "This order is not an online payment order.",
        });
      }

      if (order.paymentStatus === "paid") {
        return res.status(400).json({
          success: false,
          message: "This order is already paid.",
        });
      }

      if (order.razorpayOrderId) {
        return res.json({
          success: true,
          keyId: process.env.RAZORPAY_KEY_ID,
          razorpayOrderId: order.razorpayOrderId,
          amount: order.razorpayAmount,
          currency: "INR",
        });
      }

      const total = Number(order.total);

      if (!Number.isFinite(total) || total <= 0) {
        return res.status(400).json({
          success: false,
          message: "Invalid customer order amount.",
        });
      }

      const amount = Math.round(total * 100);

      const razorpayOrder = await razorpay.orders.create({
        amount,
        currency: "INR",
        receipt: `customer-${orderId}`.substring(0, 40),
        notes: {
          customerOrderId: orderId,
          customerId: req.user.uid,
        },
      });

      await orderRef.update({
        razorpayOrderId: razorpayOrder.id,
        razorpayAmount: amount,
        paymentStatus: "pending",
        updatedAt: FieldValue.serverTimestamp(),
      });

      return res.json({
        success: true,
        keyId: process.env.RAZORPAY_KEY_ID,
        razorpayOrderId: razorpayOrder.id,
        amount,
        currency: "INR",
      });
    } catch (error) {
      console.error("Customer create payment error:", error);

      return res.status(500).json({
        success: false,
        message: "Could not create customer payment order.",
      });
    }
  }
);

// =====================================================
// CUSTOMER: VERIFY PAYMENT
// =====================================================

app.post(
  "/api/customer-orders/:orderId/verify-payment",
  authenticate,
  async (req, res) => {
    try {
      const {
        razorpay_order_id,
        razorpay_payment_id,
        razorpay_signature,
      } = req.body;

      if (
        !razorpay_order_id ||
        !razorpay_payment_id ||
        !razorpay_signature
      ) {
        return res.status(400).json({
          success: false,
          message: "Payment verification details are incomplete.",
        });
      }

      const orderRef = db.collection("orders").doc(req.params.orderId);
      const orderSnap = await orderRef.get();

      if (!orderSnap.exists) {
        return res.status(404).json({
          success: false,
          message: "Customer order not found.",
        });
      }

      const order = orderSnap.data();

      if (order.customerId !== req.user.uid) {
        return res.status(403).json({
          success: false,
          message: "You cannot verify this order.",
        });
      }

      if (order.paymentMethod !== "Razorpay") {
        return res.status(400).json({
          success: false,
          message: "This is not an online payment order.",
        });
      }

      if (order.razorpayOrderId !== razorpay_order_id) {
        return res.status(400).json({
          success: false,
          message: "Razorpay order ID mismatch.",
        });
      }

      if (
        !verifySignature(
          razorpay_order_id,
          razorpay_payment_id,
          razorpay_signature
        )
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid payment signature.",
        });
      }

      const payment = await razorpay.payments.fetch(razorpay_payment_id);

      if (
        payment.order_id !== razorpay_order_id ||
        payment.status !== "captured" ||
        payment.currency !== "INR" ||
        Number(payment.amount) !== Number(order.razorpayAmount)
      ) {
        return res.status(400).json({
          success: false,
          message: "Payment amount or currency does not match.",
        });
      }

      const paymentWasJustMarkedPaid = await db.runTransaction(
        async (transaction) => {
          const latestSnap = await transaction.get(orderRef);

          if (!latestSnap.exists) {
            throw new Error("Customer order no longer exists.");
          }

          const latest = latestSnap.data();

          if (
            latest.customerId !== req.user.uid ||
            latest.paymentMethod !== "Razorpay" ||
            latest.razorpayOrderId !== razorpay_order_id
          ) {
            throw new Error("Customer order verification failed.");
          }

          if (latest.paymentStatus === "paid") {
            if (latest.razorpayPaymentId !== razorpay_payment_id) {
              throw new Error("A different payment is already recorded.");
            }

            return false;
          }

          transaction.update(orderRef, {
            paymentStatus: "paid",
            paymentId: razorpay_payment_id,
            razorpayPaymentId: razorpay_payment_id,
            paidAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });

          return true;
        }
      );

      if (paymentWasJustMarkedPaid) {
        await sendPaymentConfirmationEmail({
          userId: req.user.uid,
          orderId: req.params.orderId,
          amount: order.razorpayAmount,
          orderType: "Customer Order",
        });

        await sendPushNotification({
          userId: req.user.uid,
          title: "Payment successful",
          body: "Your Califnco order payment has been received.",
          orderId: req.params.orderId,
          orderType: "customer",
        });

        await sendOrderSms({
          userId: req.user.uid,
          order,
          message: `Califnco: Your order ${req.params.orderId} payment of Rs. ${(Number(order.razorpayAmount) / 100).toFixed(2)} was successful. Thank you!`,
        });
      }

      return res.json({
        success: true,
        message: "Customer payment verified successfully.",
        paymentStatus: "paid",
      });
    } catch (error) {
      console.error("Customer verification error:", error);

      return res.status(500).json({
        success: false,
        message: "Customer payment verification failed.",
      });
    }
  }
);

// =====================================================
// ORDER NOTIFICATION HELPERS
// =====================================================

async function isAdmin(uid) {
  const snap = await db.collection("users").doc(uid).get();
  return snap.exists && snap.data().role === "admin";
}
// =====================================================
// ADMIN: GOOGLE SHEETS CONNECTION TEST
// =====================================================

app.get(
  "/api/instagram/sheets/test",
  authenticate,
  async (req, res) => {
    try {
      if (!(await isAdmin(req.user.uid))) {
        return res.status(403).json({
          success: false,
          message: "Admin access required.",
        });
      }
      

      const products = await getProductsFromSheet();

      return res.json({
        success: true,
        message: "Google Sheets connected successfully.",
        productsCount: products.length,
        products: products.map((product) => ({
          productId: product.Product_ID || "",
          productName: product.Product_Name || "",
          status: product.Status || "",
        })),
      });
    } catch (error) {
      console.error("Google Sheets test error:", error.message);

      return res.status(500).json({
        success: false,
        message: "Google Sheets connection failed.",
      });
    }
  }
);

async function notifyAllAdmins({ title, body, orderId, orderType }) {
  const admins = await db.collection("users")
    .where("role", "==", "admin")
    .get();

  for (const admin of admins.docs) {
    await sendPushNotification({
      userId: admin.id,
      title,
      body,
      orderId,
      orderType,
    });
  }
}
// =====================================================
// ADMIN: GOOGLE SHEETS CONNECTION TEST
// =====================================================

app.get(
  "/api/instagram/sheets/test",
  authenticate,
  async (req, res) => {
    try {
      if (!(await isAdmin(req.user.uid))) {
        return res.status(403).json({
          success: false,
          message: "Admin access required.",
        });
      }

// =====================================================
// ADMIN: GENERATE AI INSTAGRAM CAPTION
// =====================================================

app.post(
  "/api/instagram/generate-caption",
  authenticate,
  async (req, res) => {
    try {
      if (!(await isAdmin(req.user.uid))) {
        return res.status(403).json({
          success: false,
          message: "Admin access required.",
        });
      }

      const { productId } = req.body;

      if (!productId) {
        return res.status(400).json({
          success: false,
          message: "Product ID is required.",
        });
      }

      const products = await getProductsFromSheet();

      const product = products.find(
        (item) => item.Product_ID === String(productId)
      );

      if (!product) {
        return res.status(404).json({
          success: false,
          message: "Product not found in Google Sheets.",
        });
      }

      const generated = await generateInstagramCaption(product);

      return res.json({
        success: true,
        productName: product.Product_Name,
        caption: generated.caption,
        hashtags: generated.hashtags,
      });
    } catch (error) {
      console.error("AI caption generation error:", error.message);

      return res.status(500).json({
        success: false,
        message: "Could not generate Instagram caption.",
      });
    }
  }
);


      const products = await getProductsFromSheet();

      return res.json({
        success: true,
        message: "Google Sheets connected successfully.",
        productsCount: products.length,
        products: products.map((product) => ({
          productId: product.Product_ID || "",
          productName: product.Product_Name || "",
          status: product.Status || "",
        })),
      });
    } catch (error) {
      console.error("Google Sheets test error:", error.message);

      return res.status(500).json({
        success: false,
        message: "Google Sheets connection failed.",
      });
    }
  }
);

async function notifyAllAdmins({ title, body, orderId, orderType }) {
  const admins = await db.collection("users")
    .where("role", "==", "admin")
    .get();

  for (const admin of admins.docs) {
    await sendPushNotification({
      userId: admin.id,
      title,
      body,
      orderId,
      orderType,
    });
  }
}


// =====================================================
// CUSTOMER: ORDER PLACED NOTIFICATION
// =====================================================

app.post(
  "/api/orders/:orderId/notify-created",
  authenticate,
  async (req, res) => {
    try {
      const orderId = req.params.orderId;
      const orderRef = db.collection("orders").doc(orderId);
      const snap = await orderRef.get();

      if (!snap.exists) {
        return res.status(404).json({
          success: false,
          message: "Customer order not found.",
        });
      }

      const order = snap.data();

      if (order.customerId !== req.user.uid) {
        return res.status(403).json({
          success: false,
          message: "You cannot notify for this order.",
        });
      }

      if (order.orderNotificationSent === true) {
        return res.json({
          success: true,
          message: "Order notification already sent.",
        });
      }

      await notifyAllAdmins({
        title: "New customer order",
        body: "A new customer order has been received.",
        orderId,
        orderType: "customer",
      });

      await sendPushNotification({
        userId: req.user.uid,
        title: "Order placed successfully",
        body: "Your Califnco order has been placed successfully.",
        orderId,
        orderType: "customer",
      });

      await sendOrderSms({
        userId: req.user.uid,
        order,
        message: `Califnco: Your order ${orderId} has been placed successfully. We will notify you when its status changes.`,
      });

      await orderRef.update({
        orderNotificationSent: true,
        orderNotificationSentAt: FieldValue.serverTimestamp(),
      });

      return res.json({
        success: true,
        message: "Customer and admin notifications processed.",
      });
    } catch (error) {
      console.error("Customer order notification error:", error);

      return res.status(500).json({
        success: false,
        message: "Could not process customer order notifications.",
      });
    }
  }
);

// =====================================================
// DEALER: ORDER REQUEST NOTIFICATION
// =====================================================

app.post(
  "/api/dealer-orders/:orderId/notify-created",
  authenticate,
  async (req, res) => {
    try {
      const orderId = req.params.orderId;
      const orderRef = db.collection("dealer_orders").doc(orderId);
      const snap = await orderRef.get();

      if (!snap.exists) {
        return res.status(404).json({
          success: false,
          message: "Dealer order not found.",
        });
      }

      const order = snap.data();

      if (order.dealerId !== req.user.uid) {
        return res.status(403).json({
          success: false,
          message: "You cannot notify for this dealer order.",
        });
      }

      if (order.orderNotificationSent === true) {
        return res.json({
          success: true,
          message: "Dealer notification already sent.",
        });
      }

      await notifyAllAdmins({
        title: "New dealer order request",
        body: "A dealer has submitted a new order request.",
        orderId,
        orderType: "dealer",
      });

      await sendPushNotification({
        userId: req.user.uid,
        title: "Request submitted successfully",
        body: "Your Califnco dealer order request has been submitted.",
        orderId,
        orderType: "dealer",
      });

      await sendUserSms({
        userId: req.user.uid,
        message: `Califnco: Your dealer order request ${orderId} has been submitted successfully. We will notify you when it is reviewed.`,
      });

      await orderRef.update({
        orderNotificationSent: true,
        orderNotificationSentAt: FieldValue.serverTimestamp(),
      });

      return res.json({
        success: true,
        message: "Dealer and admin notifications processed.",
      });
    } catch (error) {
      console.error("Dealer order notification error:", error);

      return res.status(500).json({
        success: false,
        message: "Could not process dealer order notifications.",
      });
    }
  }
);

// =====================================================
// ADMIN: UPDATE ORDER STATUS AND NOTIFY CUSTOMER/DEALER
// =====================================================

app.post(
  "/api/admin/orders/:orderType/:orderId/status",
  authenticate,
  async (req, res) => {
    try {
      if (!(await isAdmin(req.user.uid))) {
        return res.status(403).json({
          success: false,
          message: "Admin access required.",
        });
      }

      const { orderType, orderId } = req.params;
      const { status } = req.body;

      const collections = {
        customer: {
          name: "orders",
          ownerField: "customerId",
          allowed: [
            "Pending",
            "Confirmed",
            "Processing",
            "Shipped",
            "Delivered",
            "Cancelled",
          ],
        },
        dealer: {
          name: "dealer_orders",
          ownerField: "dealerId",
          allowed: ["approved", "rejected"],
        },
      };

      const config = collections[orderType];

      if (!config || !config.allowed.includes(status)) {
        return res.status(400).json({
          success: false,
          message: "Invalid order type or status.",
        });
      }

      const orderRef = db.collection(config.name).doc(orderId);
      const snap = await orderRef.get();

      if (!snap.exists) {
        return res.status(404).json({
          success: false,
          message: "Order not found.",
        });
      }

      const order = snap.data();
      const recipientId = order[config.ownerField];

      if (!recipientId) {
        return res.status(400).json({
          success: false,
          message: "Order recipient not found.",
        });
      }

      await orderRef.update({
        status,
        updatedAt: FieldValue.serverTimestamp(),
        statusUpdatedBy: req.user.uid,
      });

      await sendPushNotification({
        userId: recipientId,
        title: "Order status updated",
        body: `Your Califnco ${orderType} order status is now: ${status}.`,
        orderId,
        orderType,
      });

      if (orderType === "customer") {
        await sendOrderSms({
          userId: recipientId,
          order,
          message: `Califnco: Your ${orderType} order ${orderId} status has been updated to ${status}.`,
        });
      } else {
        await sendUserSms({
          userId: recipientId,
          message: `Califnco: Your ${orderType} order ${orderId} status has been updated to ${status}.`,
        });
      }

      return res.json({
        success: true,
        message: "Order status updated and notification processed.",
        status,
      });
    } catch (error) {
      console.error("Admin order status update error:", error);

      return res.status(500).json({
        success: false,
        message: "Could not update order status.",
      });
    }
  }
);

// =====================================================
// VERCEL SERVERLESS EXPORT
// =====================================================

module.exports = app;
