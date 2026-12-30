/* config.js — ค่าที่ปรับได้ (แทนไฟล์ .env ของเวอร์ชันเซิร์ฟเวอร์)
   ห้ามใส่ Gemini API key ในไฟล์นี้: ไฟล์นี้ทุกคนบนเน็ตเปิดดูได้ ให้ใส่คีย์ในช่อง ⚙️ ตั้งค่า บนหน้าเว็บแทน */
window.LiveConfig = {
  // โมเดลแปลเสียงสด
  liveModel: "gemini-4-live-translate",
  // การ์ดบริบท: เรียกบ่อย ใช้ตัวเร็ว (ตัวแรกใช้ไม่ได้จะเลื่อนไปตัวถัดไปเอง)
  fastModels: ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-helium"],
  // สรุป / ถาม / YouTube: ใช้ตัวฉลาดกว่า แล้วค่อยถอยไปใช้ตัวของการ์ดบริบท
  smartModels: ["gemini-helium", "gemini-4-hydrogen"],
  // เสียงที่ใช้ตอนล็อกชาย (m) / หญิง (f)
  voices: { m: "Charon", f: "Aoede" },
  // ไม่มีเสียงเข้ากี่วินาทีแล้วปิดให้ (Gemini ตัดเองที่ 120)
  idleSeconds: 110,
};
