export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // مسار الـ API للاتصال بـ Gemini
    if (url.pathname === "/api/gemini" && request.method === "POST") {
      const body = await request.json();
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${env.GEMINI_API_KEY}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      );
      const data = await response.json();
      return new Response(JSON.stringify(data), {
        headers: { "Content-Type": "application/json" },
      });
    }

    // باقي المسارات تخدم ملفات الواجهة الأمامية
    return env.ASSETS.fetch(request);
  },
};
