import "dotenv/config";
import Groq from "groq-sdk";

const apiKey = process.env.GROQ_API_KEY?.trim();

if (!apiKey) {
  console.error("GROQ_API_KEY is missing");
  process.exit(1);
}

const groq = new Groq({ apiKey, timeout: 30000 });

try {
  const response = await groq.chat.completions.create({
    model: process.env.GROQ_MODEL || "qwen/qwen3.8-27b",
    messages: [
      {
        role: "user",
        content: 'Return this JSON: {"ok": true}',
      },
    ],
    response_format: { type: "json_object" },
    temperature: 0,
  });

  console.log("Status: 200");
  console.log("Response:", response.choices[0]?.message?.content);
  console.log("Model:", response.model);
} catch (error) {
  console.error("Groq request failed:", {
    status: error.status,
    message: error.message,
  });
  if (error.status === 403) {
    console.error(
      "A 403 is an access/authorization issue; the SDK cannot bypass it. Verify the API key, model access, and account restrictions."
    );
  }
  process.exitCode = 1;
}