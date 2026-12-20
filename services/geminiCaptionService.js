
const { GoogleGenAI } = require("@google/genai");

let aiClient;

function getGeminiClient() {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY is missing.");
  }

  if (!aiClient) {
    aiClient = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
    });
  }

  return aiClient;
}

async function generateInstagramCaption(product) {
  if (!product || !product.Product_Name) {
    throw new Error("Product name is required.");
  }

  const ai = getGeminiClient();

  const prompt = `
You are the Instagram marketing assistant for Califnco,
a water purifier and water accessories brand in India.

Create an attractive Instagram product post.

Product name: ${product.Product_Name}
Price: ${product.Price || "Not provided"}
Description: ${product.Description || "Not provided"}

Rules:
1. Use simple, natural English.
2. Write an engaging caption suitable for Instagram.
3. Highlight only features mentioned in the description.
4. Never invent certifications, discounts or technical claims.
5. Include a clear call to action.
6. Generate 10 to 15 relevant hashtags.
7. Do not invent a price if one is not provided.

Return exactly this format:

CAPTION:
Your caption here.

HASHTAGS:
#Califnco #WaterPurifier
`;

  const response = await ai.interactions.create({
    model: "gemini-3.8-flash",
    input: prompt,
  });

  const generatedText = response.output_text || "";

  const captionMatch = generatedText.match(
    /CAPTION:\s*([\s\S]*?)\s*HASHTAGS:/i
  );

  const hashtagsMatch = generatedText.match(
    /HASHTAGS:\s*([\s\S]*)/i
  );

  const caption = captionMatch?.[1]?.trim();
  const hashtags = hashtagsMatch?.[1]?.trim();

  if (!caption || !hashtags) {
    throw new Error("Gemini returned an unexpected response format.");
  }

  return {
    caption,
    hashtags,
  };
}

module.exports = {
  generateInstagramCaption,
};

