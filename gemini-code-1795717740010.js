import 'dotenv/config';

const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';

export async function analyzeClothingBuffer(buffer, mimeType = 'image/jpeg') {
  const apiKey = process.env.GROQ_API_KEY;
  const model = process.env.GROQ_MODEL || 'qwen/qwen3.8-27b';

  if (!apiKey) {
    throw new Error('GROQ_API_KEY is missing in environment variables');
  }

  const base64Image = buffer.toString('base64');

  const response = await fetch(GROQ_API_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content:
            'أنت مساعد خبير في تصنيف الأزياء. حلل صورة اللباس وأرجع JSON فقط بالمفاتيح التالية: category, gender, primary_color, secondary_colors, pattern, style, keywords.',
        },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'استخرج خصائص القطعة الملبسية الرئيسية في الصورة بدقة بصيغة JSON.',
            },
            {
              type: 'image_url',
              image_url: {
                url: `data:${mimeType};base64,${base64Image}`,
              },
            },
          ],
        },
      ],
    }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Groq API error (${response.status}): ${errorText}`);
  }

  const data = await response.json();
  const rawContent = data?.choices?.[0]?.message?.content ?? '{}';
  return JSON.parse(rawContent);
}