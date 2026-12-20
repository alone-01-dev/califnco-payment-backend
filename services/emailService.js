
const { Resend } = require("resend");

const resend = new Resend(process.env.RESEND_API_KEY);

const EMAIL_FROM =
  process.env.EMAIL_FROM || "Califnco <onboarding@resend.dev>";

async function sendEmail({ to, subject, html }) {
  try {
    if (!process.env.RESEND_API_KEY) {
      throw new Error("RESEND_API_KEY is missing.");
    }

    if (!to || !subject || !html) {
      throw new Error("Email recipient, subject and content are required.");
    }

    const result = await resend.emails.send({
      from: EMAIL_FROM,
      to: Array.isArray(to) ? to : [to],
      subject,
      html,
    });

    if (result.error) {
      console.error("Resend email error:", result.error);

      return {
        success: false,
        error: result.error.message || "Email delivery failed.",
      };
    }

    console.log("Califnco email sent:", result.data.id);

    return {
      success: true,
      emailId: result.data.id,
    };
  } catch (error) {
    console.error("Email service error:", error.message);

    return {
      success: false,
      error: error.message,
    };
  }
}

module.exports = { sendEmail };
