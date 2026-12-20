
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const path = require("path");

const { initializeApp, cert, getApps } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { getAuth } = require("firebase-admin/auth");

const Razorpay = require("razorpay");
const { sendEmail } = require("./services/emailService");

const app = express();

app.use(cors());
app.use(express.json());

// =====================================================
// FIREBASE INITIALIZATION
// =====================================================

let serviceAccount;

if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
  try {
    serviceAccount = JSON.parse(
      process.env.FIREBASE_SERVICE_ACCOUNT_JSON
    );

    // Handle escaped newlines in environment variables.
    if (serviceAccount.private_key) {
      serviceAccount.private_key =
        serviceAccount.private_key.replace(/\\n/g, "\n");
    }
  } catch (error) {
    throw new Error(
      "FIREBASE_SERVICE_ACCOUNT_JSON contains invalid JSON."
    );
  }
} else if (process.env.FIREBASE_SERVICE_ACCOUNT_PATH) {
  const serviceAccountPath = path.resolve(
    process.env.FIREBASE_SERVICE_ACCOUNT_PATH
  );

  serviceAccount = require(serviceAccountPath);
} else {
  throw new Error("Firebase service account credentials are missing.");
}

const firebaseApp = getApps().length
  ? getApps()[0]
  : initializeApp({
      credential: cert(serviceAccount),
    });

const db = getFirestore(firebaseApp, "default");
const auth = getAuth(firebaseApp);

// =====================================================
// RAZORPAY INITIALIZATION
// =====================================================

if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
  throw new Error("Razorpay credentials are missing.");
}

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

// =====================================================
// EMAIL NOTIFICATION SERVICE
// =====================================================

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => {
    const entities = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };

    return entities[character];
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

    const customerName = escapeHtml(
      user.displayName || "Customer"
    );

    const safeOrderId = escapeHtml(orderId);
    const safeOrderType = escapeHtml(orderType);
    const formattedAmount = Number(amount).toFixed(2);

    const result = await sendEmail({
      to: user.email,
      subject: "Califnco - Payment Successful",
      html: `
        <!DOCTYPE html>
        <html>
          <head>
            <meta charset="UTF-8" />
            <meta name="viewport" content="width=device-width, initial-scale=1.0" />
          </head>

          <body style="font-family: Arial, sans-serif; background: #f5f7fa; padding: 25px; color: #333;">

            <div style="max-width: 600px; margin: auto; background: #ffffff; border: 1px solid #ddd; padding: 25px; border-radius: 10px;">

              <h1 style="color: #1769aa;">Califnco</h1>

              <h2 style="color: #16803c;">Payment Successful!</h2>

              <p>Hello ${customerName},</p>

              <p>
                Your payment has been successfully verified.
                Thank you for choosing Califnco Water Purifier.
              </p>

              <div style="background: #f5f7fa; padding: 18px; border-radius: 8px;">

                <p><strong>Order ID:</strong> ${safeOrderId}</p>

                <p><strong>Order Type:</strong> ${safeOrderType}</p>

                <p><strong>Amount Paid:</strong> ₹${formattedAmount}</p>

                <p><strong>Payment Status:</strong>
                  <span style="color: #16803c;">PAID</span>
                </p>

              </div>

              <p>
                Your order is being processed.
                You can check your order status in the Califnco application.
              </p>

              <p>Thank you for shopping with us!</p>

              <hr style="border: none; border-top: 1px solid #ddd;" />

              <p>
                Regards,<br />
                <strong>Califnco Team</strong>
              </p>

            </div>

          </body>
        </html>
      `,
    });

    if (!result.success) {
      console.error(
        "Payment confirmation email failed:",
        result.error
      );

      return;
    }

    console.log(
      "Payment confirmation email sent:",
      result.emailId
    );

  } catch (error) {
    console.error(
      "Payment confirmation email error:",
      error.message
    );
  }
}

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
  const expected = crypto
    .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest();

  if (
    typeof signature !== "string" ||
    !/^[a-f0-9]{64}$/i.test(signature)
  ) {
    return false;
  }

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
// DEALER: CREATE PAYMENT ORDER
// =====================================================

app.post(
  "/api/dealer-orders/:orderId/payment-order",
  authenticate,
  async (req, res) => {
    try {
      const orderId = req.params.orderId;

      const orderRef = db
        .collection("dealer_orders")
        .doc(orderId);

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

      const orderRef = db
        .collection("dealer_orders")
        .doc(req.params.orderId);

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

      const payment = await razorpay.payments.fetch(
        razorpay_payment_id
      );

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
            if (
              latest.razorpayPaymentId !== razorpay_payment_id
            ) {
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
        void sendPaymentConfirmationEmail({
          userId: req.user.uid,
          orderId: req.params.orderId,
          amount: order.total,
          orderType: "Dealer Order",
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

      const orderRef = db
        .collection("orders")
        .doc(orderId);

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

      const orderRef = db
        .collection("orders")
        .doc(req.params.orderId);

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

      const payment = await razorpay.payments.fetch(
        razorpay_payment_id
      );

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
            if (
              latest.razorpayPaymentId !== razorpay_payment_id
            ) {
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
        void sendPaymentConfirmationEmail({
          userId: req.user.uid,
          orderId: req.params.orderId,
          amount: order.total,
          orderType: "Customer Order",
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
// START SERVER
// =====================================================

const PORT = process.env.PORT || 5000;

app.listen(PORT, "0.0.0.0", () => {
  console.log(
    `Califnco payment backend running on port ${PORT}`
  );
});
