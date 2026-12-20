
const { google } = require("googleapis");

function getSheetsClient() {
  const credentials = JSON.parse(
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON
  );

  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: [
      "https://www.googleapis.com/auth/spreadsheets",
    ],
  });

  return google.sheets({
    version: "v4",
    auth,
  });
}

async function getProductsFromSheet() {
  try {
    const spreadsheetId = process.env.GOOGLE_SHEET_ID;
    const sheetName = process.env.GOOGLE_SHEET_NAME || "Sheet1";

    if (!spreadsheetId) {
      throw new Error("GOOGLE_SHEET_ID is missing.");
    }

    const sheets = getSheetsClient();

    const response = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${sheetName}!A1:L`,
    });

    const rows = response.data.values || [];

    if (rows.length < 2) {
      return [];
    }

    const headers = rows[0];

    return rows.slice(1).map((row) => {
      const product = {};

      headers.forEach((header, index) => {
        product[header] = row[index] || "";
      });

      return product;
    });
  } catch (error) {
    console.error("Google Sheets read error:", error.message);
    throw error;
  }
}

async function updateProductRow(rowNumber, values) {
  const spreadsheetId = process.env.GOOGLE_SHEET_ID;
  const sheetName = process.env.GOOGLE_SHEET_NAME || "Sheet1";

  const sheets = getSheetsClient();

  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `${sheetName}!H${rowNumber}:L${rowNumber}`,
    valueInputOption: "USER_ENTERED",
    requestBody: {
      values: [[
        values.caption || "",
        values.hashtags || "",
        values.generatedImageUrl || "",
        values.status || "",
        values.publishedUrl || "",
      ]],
    },
  });
}

module.exports = {
  getProductsFromSheet,
  updateProductRow,
};
