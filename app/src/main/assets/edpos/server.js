// ED POS — ระบบสั่งอาหาร + พิมพ์ใบเสร็จ + KDS
// รันด้วย: node server.js   (ไม่ต้องติดตั้ง package เพิ่ม)
const http = require('http');
const fs = require('fs');
const path = require('path');
const net = require('net');
const os = require('os');
const crypto = require('crypto');
const https = require('https');
const dgram = require('dgram');
const zlib = require('zlib');

const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'data.json');
const BACKUP_DIR = path.join(__dirname, 'backup');
const PUBLIC_DIR = path.join(__dirname, 'public');

// ---------- ข้อมูล ----------
// ผังโต๊ะเริ่มต้น (ตำแหน่งตามผังร้านจริง) · x,y,w,h เป็นพิกัดบนผืนผ้าใบ LAYOUT_W x LAYOUT_H
// type: 'table' = โต๊ะ (กดได้) · 'wall' = ฉากกั้น/ผนัง · 'label' = ป้ายข้อความ
const LAYOUT_W = 1520, LAYOUT_H = 740;
function defaultLayout() {
  // [ชื่อ, x, y, w, h] วัดจากรูปผัง (ต้นทาง 309,225)
  const T = [
    ['1', 667, 239, 72, 72], ['2', 746, 242, 72, 72], ['3', 834, 236, 72, 72], ['4', 910, 238, 72, 72],
    ['5', 677, 328, 72, 72], ['6', 675, 404, 72, 72],
    ['7ติดป้าย', 667, 501, 72, 72], ['7กลาง', 748, 500, 72, 72], ['8', 825, 500, 72, 72],
    ['9', 1027, 245, 72, 72], ['10', 1027, 327, 72, 72],
    ['11', 978, 468, 72, 72], ['12', 1059, 464, 72, 72], ['15', 1138, 463, 72, 72], ['16', 1221, 463, 72, 72],
    ['13', 1188, 227, 72, 72], ['14', 1188, 301, 72, 72],
    ['17', 1348, 227, 72, 72], ['18', 1346, 302, 72, 72],
    ['19', 1330, 402, 72, 72], ['19//2', 1412, 402, 72, 72], ['20', 1330, 480, 72, 72], ['20//2', 1412, 482, 72, 72],
    ['21', 1623, 227, 72, 72], ['22', 1623, 301, 72, 72], ['23', 1612, 384, 72, 72], ['24', 1610, 460, 72, 72],
    ['25', 1731, 325, 95, 95],
    ['45', 533, 330, 72, 72], ['46', 460, 328, 72, 72], ['47', 384, 327, 72, 72], ['48', 310, 329, 72, 72],
    ['35', 1217, 696, 95, 95], ['34', 1320, 696, 95, 95], ['33', 1421, 696, 95, 95],
    ['32', 1524, 692, 95, 95], ['31', 1626, 692, 95, 95], ['30', 1727, 692, 95, 95],
    ['39', 1404, 837, 95, 95], ['38', 1504, 837, 95, 95], ['37', 1602, 836, 95, 95], ['36', 1727, 832, 95, 95],
    ['44', 331, 808, 95, 95], ['43', 437, 810, 95, 95], ['42', 538, 809, 95, 95], ['41', 641, 807, 95, 95], ['40', 741, 809, 95, 95],
  ];
  const sn = v => Math.round(v / 2) * 2;
  const items = T.map(([name, x, y, w, h]) => ({ type: 'table', name, x: sn(x - 309), y: sn(y - 225), w, h }));
  items.push({ type: 'wall', name: 'ฉากกั้น', x: 299, y: 5, w: 50, h: 410 });
  return { w: LAYOUT_W, h: LAYOUT_H, items };
}
// ตรวจผังที่ส่งมา: ชื่อโต๊ะห้ามซ้ำ/ว่าง, ไม่ขึ้นต้นด้วย TA (ใช้เป็นรหัสกลับบ้าน)
function cleanLayout(l) {
  const n = (v, lo, hi, d) => { v = Math.round(Number(v)); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };
  const seen = new Set(), items = [];
  for (const it of Array.isArray(l?.items) ? l.items.slice(0, 400) : []) {
    const type = ['table', 'wall', 'label'].includes(it.type) ? it.type : 'table';
    let name = String(it.name ?? '').trim().slice(0, 20);
    if (type === 'table') {
      if (!name) throw new Error('มีโต๊ะที่ยังไม่ได้ตั้งชื่อ');
      if (/^TA/i.test(name)) throw new Error(`ชื่อโต๊ะ "${name}" ห้ามขึ้นต้นด้วย TA (ใช้สำหรับกลับบ้าน)`);
      if (seen.has(name)) throw new Error(`ชื่อโต๊ะ "${name}" ซ้ำกัน`);
      seen.add(name);
    }
    items.push({ type, name, x: n(it.x, -200, 4000, 0), y: n(it.y, -200, 4000, 0), w: n(it.w, 16, 2000, 72), h: n(it.h, 16, 2000, 72) });
  }
  return { w: n(l?.w, 400, 4000, LAYOUT_W), h: n(l?.h, 300, 4000, LAYOUT_H), items };
}
const IMG_RE = /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/;

const defaultData = {
  settings: {
    shopName: 'ร้านของฉัน',
    shopInfo: 'ขอบคุณที่ใช้บริการ',
    // เครื่องพิมพ์ เพิ่มได้ไม่จำกัด · id ใช้อ้างจากเมนู (menu.printers) จึงไม่เปลี่ยนแม้เปลี่ยนชื่อ
    // dots: กระดาษ 80mm = 576, 58mm = 384 · copies = จำนวนใบสั่งอาหารที่พิมพ์ต่อครั้ง
    printers: [
      { id: 'front', name: 'หน้าร้าน', ip: '192.168.1.100', port: 9100, dots: 576, copies: 1 },
      { id: 'kitchen', name: 'ครัว', ip: '192.168.1.101', port: 9100, dots: 576, copies: 1 },
    ],
    receiptPrinter: 'front', // ใบเสร็จ/ใบแจ้งยอดออกเครื่องนี้
    receiptCopies: 1,        // ใบเสร็จที่จ่ายแล้วพิมพ์กี่ใบ (ใบแจ้งยอดพิมพ์ใบเดียวเสมอ)
    // จอครัว (KDS) หลายจอ เช่น ครัว / บาร์น้ำ · เปิด /kds.html?screen=<id> · เมนูเลือกได้ว่าขึ้นจอไหน (menu.screens)
    kdsScreens: [{ id: 'main', name: 'ครัว' }],
    printTickets: true, // พิมพ์ใบสั่งทุกครั้งที่ส่งออเดอร์
    layout: null,   // ผังโต๊ะ (สร้างตอนเริ่มจาก defaultLayout)
    takeaway: true,
    // รูปแบบใบเสร็จ (รูปเก็บใน receipt.images แต่ไม่ส่งไปกับ /api/state)
    receipt: {
      logoMode: 'dither', logoWidth: 60,       // dither = ภาพถ่าย · threshold = โลโก้ขาวดำคมชัด
      footerImgMode: 'threshold', footerImgWidth: 50,
      nameSize: 36, header: '',                // header = บรรทัดใต้ชื่อร้าน (ที่อยู่ โทร เลขผู้เสียภาษี)
      footerSize: 22,
      showNo: true, showTime: true, showTable: true, showType: true,   // showType = ป้าย ทานที่ร้าน / 🏠 กลับบ้าน (test-1.96)
      lang: 'th', headerEn: '', footerEn: '',  // ภาษาใบแจ้งยอด/ใบเสร็จ th | en | both (แต่ละบิลเปลี่ยนเองได้ order.lang)
      images: {},
    },
    // คำแปลชื่อเมนู/ตัวเลือก สำหรับใบเสร็จ {en: {คำไทย: English}} (เพิ่มภาษาอื่นได้ เช่น zh)
    i18n: { en: {} },
    // หมวดใหญ่บนหน้าสั่งอาหาร [{name: 'อาหาร', cats: ['ข้าว', 'เส้น']}] · [] = แถบละหมวดเหมือนเดิม
    catGroups: [],
    // วิธีชำระเงินที่เปิดใช้ + ค่าธรรมเนียมบัตร (%)
    payments: { cash: true, transfer: true, card: true, cardFeePct: 3 },
    // ปุ่มหมายเหตุด่วนตอนสั่ง (ใช้ได้ทุกเมนู)
    quickNotes: ['พิเศษ', 'ไม่ผัก', 'ไม่ใส่หอม', 'แยกน้ำ'],
  },
  categories: ['จานเดียว', 'เพิ่ม', 'ของทอด', 'เครื่องดื่ม', 'ของหวาน'],
  // ชุดตัวเลือกสำเร็จรูป ผูกกับหลายเมนูได้ แก้ที่เดียวเปลี่ยนทุกเมนู
  optionSets: [
    { id: 'os1', name: 'ความเผ็ด', type: 'single', required: false, alert: false,
      choices: [{ name: 'ไม่เผ็ด', add: 0 }, { name: 'เผ็ดน้อย', add: 0 }, { name: 'เผ็ดกลาง', add: 0 }, { name: 'เผ็ดมาก', add: 0 }] },
    { id: 'os2', name: 'แพ้อาหาร', type: 'multi', required: false, alert: true,
      choices: [{ name: 'แพ้ถั่ว', add: 0 }, { name: 'แพ้กุ้ง/อาหารทะเล', add: 0 }, { name: 'แพ้นม', add: 0 },
                { name: 'แพ้ไข่', add: 0 }, { name: 'ไม่ใส่ผงชูรส', add: 0 }] },
  ],
  menu: [
    // printers = พิมพ์ใบสั่งออกเครื่องไหนบ้าง (id ของเครื่องพิมพ์ ใส่ได้หลายเครื่อง, [] = ไม่พิมพ์)
    // screens = ขึ้นจอครัวจอไหน ([] = ไม่ขึ้นจอ เช่น เครื่องดื่ม) · available = false คือของหมด
    // groups = กลุ่มตัวเลือก: type 'single' เลือกได้ 1 / 'multi' เลือกได้หลายอย่าง, required = ต้องเลือก
    { id: 'm1', name: 'กะเพรา', category: 'จานเดียว', price: 60, printers: ['kitchen'], screens: ['main'], available: true,
      groups: [
        { name: 'เนื้อสัตว์', type: 'single', required: true,
          choices: [{ name: 'หมู', add: 0 }, { name: 'ไก่', add: 0 }, { name: 'หมูกรอบ', add: 10 }, { name: 'กุ้ง', add: 20 }] },
        { name: 'เพิ่ม', type: 'multi', required: false,
          choices: [{ name: 'ไข่ดาว', add: 10 }, { name: 'ไข่เจียว', add: 10 }] },
        { ref: 'os1' }, { ref: 'os2' },
      ] },
    { id: 'm2', name: 'ข้าวผัด', category: 'จานเดียว', price: 60, printers: ['kitchen'], screens: ['main'], available: true,
      groups: [{ name: 'เนื้อสัตว์', type: 'single', required: true,
        choices: [{ name: 'หมู', add: 0 }, { name: 'ไก่', add: 0 }, { name: 'กุ้ง', add: 20 }] }, { ref: 'os2' }] },
    { id: 'm3', name: 'ไข่ดาว', category: 'เพิ่ม', price: 10, printers: ['kitchen'], screens: ['main'], available: true, groups: [] },
    { id: 'm5', name: 'เฟรนช์ฟรายส์', category: 'ของทอด', price: 59, printers: ['front'], screens: ['main'], available: true, groups: [] },
    { id: 'm6', name: 'ไก่ทอด', category: 'ของทอด', price: 79, printers: ['front'], screens: ['main'], available: true, groups: [] },
    { id: 'm4', name: 'น้ำเปล่า', category: 'เครื่องดื่ม', price: 10, printers: ['front'], screens: [], available: true, groups: [] },
    { id: 'm7', name: 'ชาเย็น', category: 'เครื่องดื่ม', price: 35, printers: ['front'], screens: [], available: true,
      groups: [{ name: 'ความหวาน', type: 'single', required: true,
        choices: [{ name: 'หวานปกติ', add: 0 }, { name: 'หวานน้อย', add: 0 }, { name: 'ไม่หวาน', add: 0 }] }] },
    { id: 'm8', name: 'บัวลอย', category: 'ของหวาน', price: 35, printers: ['front'], screens: [], available: true, groups: [] },
  ],
  // status 'void' = ยกเลิกทั้งโต๊ะ (ลูกค้าไม่เอาแล้ว) เก็บ voidedAt, voidReason ไว้ดูย้อนหลัง ไม่นับเป็นยอดขาย
  orders: [], // {id, table, status:'open'|'paid'|'void', createdAt, paidAt, payMethod, received, kdsCleared}
  // items: printers/screens คัดลอกจากเมนูตอนสั่ง (แก้เมนูทีหลังไม่กระทบจานที่สั่งไปแล้ว)
  items: [],  // {id, orderId, menuId, name, option, note, qty, price, printers:[], screens:[], status:'new'|'done'|'cancelled', createdAt, doneAt, cancelledAt}
  events: [], // แจ้งเตือนสำหรับ KDS: {id, type:'cancel'|'move', text, at}
  daily: {},  // สรุปยอดขายรายวันของวันที่เก่ากว่า 7 วัน: {'2026-10-01': {...}}
  seq: 1,
};

let data;
// โหลดข้อมูล (จากไฟล์ตอนเปิดโปรแกรม หรือจากไฟล์สำรองตอนกู้คืน) แล้วแปลงรูปแบบรุ่นเก่าให้เป็นปัจจุบัน
function loadData(raw) {
  if (raw) {
    const hadCats = Array.isArray(raw.categories);
    data = { ...JSON.parse(JSON.stringify(defaultData)), ...raw, settings: { ...defaultData.settings, ...raw.settings } };
    if (!hadCats) data.categories = []; // ไฟล์รุ่นเก่า: สร้างหมวดจากเมนูที่มีจริงเท่านั้น
  } else data = JSON.parse(JSON.stringify(defaultData));
  migrateData();
}
// แปลงข้อมูลจากเวอร์ชันเครื่องพิมพ์เดียว
function migrateData() {
  const s = data.settings;
  // test-1.96 ใบสั่งครัว: ป้าย ทานที่ร้าน / 🏠 กลับบ้าน แบบกล่องใหญ่ → เปิดให้ครั้งเดียว (ปิดเองได้ที่หลังร้าน > ใบสั่งครัว)
  if (s && s.ticket && typeof s.ticket === 'object' && !s.ticket.typeV) { s.ticket.showType = true; s.ticket.typeV = 1; }
  // test-1.93 ซ่อมบิลที่เกิดจากบัคย้ายโต๊ะ: เลขโต๊ะเป็นตัวเลข → ข้อความ · โต๊ะเดียวกันมีบิลเปิด 2 ใบ (ยังไม่มีการจ่าย) → รวมเป็นใบเดียว
  for (const o of data.orders || []) if (typeof o.table === 'number') o.table = String(o.table);
  const firstOpen = new Map();
  for (const o of [...(data.orders || [])].filter(o => o.status === 'open').sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))) {
    const t = firstOpen.get(o.table);
    if (!t) { firstOpen.set(o.table, o); continue; }
    if (t.payments?.length || o.payments?.length) continue;
    for (const i of data.items || []) if (i.orderId === o.id) { i.orderId = t.id; i.movedFrom = o.id; }
    t.kdsDone = false; t.kdsDoneOn = {}; t.kdsCleared = false;
    data.orders = data.orders.filter(x => x !== o);
    console.log(`[migrate] รวมบิลซ้อนโต๊ะ ${o.table}`);
  }
  // เลิกระบบสต๊อก (1 พ.ย. 2569): ลบคงเหลือ/ประวัติ · ราคาต่อหน่วย (cost) เก็บไว้ใช้คิดต้นทุน · เปิดเมนูที่ระบบสต๊อกปิดไว้คืน
  if (data.stockLog) delete data.stockLog;
  if (s.stock) delete s.stock;
  for (const g of data.ingredients || []) for (const f of ['stock', 'min', 'costPrev', 'perKg']) delete g[f];
  for (const m of data.menu || []) if (m.stockOff) { m.available = true; delete m.stockOff; }
  // รุ่นแรกสุด: เครื่องพิมพ์เดียว
  if (s.printerIp) {
    s.printers = { front: { ip: s.printerIp, port: s.printerPort || 9100, dots: s.paperDots || 576 },
      kitchen: { ip: '192.168.1.101', port: 9100, dots: 576 } };
    delete s.printerIp; delete s.printerPort; delete s.paperDots;
  }
  // รุ่นก่อน: เครื่องพิมพ์ตายตัว 2 เครื่อง {front, kitchen} → รายการเครื่องพิมพ์ (คง id เดิมไว้ เมนูเก่าจึงชี้ถูกเครื่อง)
  if (s.printers && !Array.isArray(s.printers)) {
    const names = { front: 'หน้าร้าน', kitchen: 'ครัว' };
    s.printers = Object.entries(s.printers).map(([id, pr]) => ({ id, name: names[id] || id, ...pr }));
  }
  s.printers = cleanPrinters(Array.isArray(s.printers) ? s.printers : defaultData.settings.printers);
  s.kdsScreens = cleanScreens(Array.isArray(s.kdsScreens) && s.kdsScreens.length ? s.kdsScreens : defaultData.settings.kdsScreens);
  if (!s.printers.some(p => p.id === s.receiptPrinter)) s.receiptPrinter = s.printers[0]?.id || '';
  s.receiptCopies = Math.min(5, Math.max(1, Number(s.receiptCopies) || 1));
  // เมนูรุ่นก่อน: station ('front'|'kitchen') + kds (true/false) → printers[] + screens[]
  for (const m of data.menu) {
    if (!Array.isArray(m.printers)) m.printers = [m.station || (m.kitchen === false ? 'front' : 'kitchen')];
    if (!Array.isArray(m.screens)) {
      const kds = typeof m.kds === 'boolean' ? m.kds : !isNoKdsCategory(m.category);
      m.screens = kds ? [s.kdsScreens[0].id] : [];
    }
    delete m.station; delete m.kitchen; delete m.kds;
  }
  fixMenuRefs();
  // ตัวเลือกแบบเดิม (options ชุดเดียว) → กลุ่มตัวเลือก
  for (const m of data.menu) {
    if (!Array.isArray(m.groups)) {
      m.groups = (m.options || []).length
        ? [{ name: 'ตัวเลือก', type: 'single', required: true, choices: m.options }] : [];
    }
    delete m.options;
    if (typeof m.available !== 'boolean') m.available = true;
  }
  if (!Array.isArray(data.categories)) data.categories = [];
  for (const m of data.menu) if (m.category && !data.categories.includes(m.category)) data.categories.push(m.category);
  s.payments = { ...defaultData.settings.payments, ...(s.payments || {}) };
  s.receipt = { ...defaultData.settings.receipt, ...(s.receipt || {}), images: { ...(s.receipt?.images || {}) } };
  s.i18n = cleanI18n(s.i18n);
  if (!Array.isArray(s.layout?.items)) s.layout = defaultLayout();
  delete s.tables;
  if (!Array.isArray(data.optionSets)) data.optionSets = JSON.parse(JSON.stringify(defaultData.optionSets));
  if (!Array.isArray(s.quickNotes)) s.quickNotes = [...defaultData.settings.quickNotes];
}
// ---------- โหลดข้อมูลร้านตอนเปิดโปรแกรม ----------
// ไฟล์ข้อมูลอ่านไม่ได้ (ไฟดับ/เมมเต็ม/แตกไฟล์ทับผิด) → ห้ามเริ่มเป็นร้านเปล่าแล้วบันทึกทับ
// เก็บไฟล์เสียแยกไว้ (data-broken-เวลา.json) แล้วใช้ไฟล์สำรองล่าสุดที่อ่านได้แทน · แจ้งในหลังร้านและ LINE
let startupWarn = '';
{
  const readOk = f => { try { const r = JSON.parse(fs.readFileSync(f, 'utf8')); return r && typeof r === 'object' && r.settings && Array.isArray(r.menu) ? r : null; } catch { return null; } };
  let raw = null;
  if (fs.existsSync(DATA_FILE)) {
    raw = readOk(DATA_FILE);
    if (!raw) {
      const aside = path.join(__dirname, `data-broken-${Date.now()}.json`);
      try { fs.renameSync(DATA_FILE, aside); } catch {}
      let backups = [];
      try { backups = fs.readdirSync(BACKUP_DIR).filter(n => /\.json$/.test(n)).map(n => path.join(BACKUP_DIR, n)); } catch {}
      const cands = [DATA_FILE + '.tmp', ...backups.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)];
      let from = '';
      for (const f of cands) { if (fs.existsSync(f) && (raw = readOk(f))) { from = path.basename(f); break; } }
      startupWarn = from ? `ไฟล์ข้อมูลเสีย เปิดโปรแกรมด้วยข้อมูลจากไฟล์สำรอง ${from} แทน (บิลหลังจากไฟล์สำรองนั้นอาจหาย) · ไฟล์เสียเก็บไว้ที่ ${path.basename(aside)}`
        : `ไฟล์ข้อมูลเสีย และไม่มีไฟล์สำรองที่ใช้ได้ เริ่มเป็นร้านใหม่ · ไฟล์เสียเก็บไว้ที่ ${path.basename(aside)} ติดต่อผู้ดูแลระบบ`;
      console.log('⚠ ' + startupWarn);
    }
  }
  loadData(raw);
}
// ---------- โปรแกรมไม่ดับเพราะ error ที่ไม่ได้ดักไว้ (จดลง error.log แทน) ----------
// ในแอป MAMA POS เปิด Node ใหม่ในกระบวนการเดิมไม่ได้ การไม่ดับจึงสำคัญมาก
const ERR_LOG = path.join(__dirname, 'error.log');
function logError(kind, e) {
  const line = `[${new Date().toISOString()}] ${kind}: ${e?.stack || e}\n`;
  console.error(line);
  try { if (fs.existsSync(ERR_LOG) && fs.statSync(ERR_LOG).size > 1e6) fs.renameSync(ERR_LOG, ERR_LOG + '.old'); fs.appendFileSync(ERR_LOG, line); } catch {}
}
process.on('uncaughtException', e => { logError('uncaughtException', e); healthEvent('error', { msg: String(e?.message || e).slice(0, 200) }); });
process.on('unhandledRejection', e => logError('unhandledRejection', e));
const r2 = n => Math.round(n * 100) / 100;

// ================= สุขภาพระบบ (หน้ายอดขาย > ระบบ) =================
// health.json แยกจาก data.json (ไม่ซิงก์ไปเครื่องสำรอง ไม่ทำให้ไฟล์ข้อมูลร้านใหญ่) · แต่ละเครื่องเก็บของตัวเอง
// alive = ชีพจรทุก 1 นาที → เปิดใหม่แล้วรู้ว่าดับไปนานแค่ไหน · events = เหตุการณ์ย้อนหลัง 120 วัน
// prints = {วันขาย: {printerId: {ok, fail}}} · bat = แบตเครื่องหลักล่าสุด (แอปส่งมาทุก 2 นาที) · batDay = {วันขาย: {min, max}}
const HEALTH_FILE = path.join(__dirname, 'health.json');
let health = { events: [], prints: {}, batDay: {} };
try { health = { ...health, ...JSON.parse(fs.readFileSync(HEALTH_FILE, 'utf8')) }; } catch {}
let healthDirty = false;
const BOOT = Date.now();
function healthEvent(k, extra = {}) {
  health.events.push({ t: Date.now(), k, ...extra });
  const keep = Date.now() - 120 * 86400000;
  if (health.events.length > 3000 || health.events[0]?.t < keep) health.events = health.events.filter(e => e.t >= keep).slice(-3000);
  healthDirty = true;
}
function saveHealth() {
  try { fs.writeFileSync(HEALTH_FILE + '.tmp', JSON.stringify(health)); fs.renameSync(HEALTH_FILE + '.tmp', HEALTH_FILE); healthDirty = false; } catch {}
}
// เปิดเซิร์ฟเวอร์: ชีพจรล่าสุดเก่ากว่า 3 นาที = ดับไปช่วงหนึ่ง (ปิดเครื่อง/แอปถูกปิด/ไฟดับ)
healthEvent('start', health.alive && BOOT - health.alive > 180000 ? { down: Math.round((BOOT - health.alive) / 60000), since: health.alive } : {});
health.alive = BOOT; saveHealth();
setInterval(() => { health.alive = Date.now(); saveHealth(); }, 60000);
setInterval(() => { if (healthDirty) saveHealth(); }, 10000);

// ================= รหัส PIN 4 หลัก =================
// staff = หน้าสั่งอาหาร · admin = หลังร้าน (รหัสเจ้าของร้านเข้าได้ทุกหน้า)
// เก็บเฉพาะค่าแฮช · โทเค็นที่ให้เครื่องที่ใส่รหัสถูก = HMAC(secret, ระดับ + รุ่น) จึงใช้ได้หลังรีสตาร์ต
// และใช้กับเครื่องสำรองได้ด้วย (ข้อมูลซิงก์ไปด้วย) · เปลี่ยนรหัส = รุ่นเปลี่ยน → ทุกเครื่องต้องใส่รหัสใหม่
if (!data.auth?.secret) {
  data.auth = { salt: crypto.randomBytes(16).toString('hex'), secret: crypto.randomBytes(32).toString('hex'),
    admin: null, staff: null, ver: { admin: 1, staff: 1 } };
}
// ลืมรหัส: พิมพ์ใน Termux ของเครื่องหลัก  node server.js --reset-pin  แล้วเปิดโปรแกรมใหม่ จะให้ตั้งรหัสใหม่
// ในแอป MAMA POS: หน้าตั้งค่าของแอปสร้างไฟล์ reset-pin.flag แล้วเปิดเซิร์ฟเวอร์ใหม่ (ไม่ต้องพิมพ์คำสั่ง)
const RESET_FLAG = path.join(__dirname, 'reset-pin.flag');
const pinResetByFlag = fs.existsSync(RESET_FLAG);
if (process.argv.includes('--reset-pin') || pinResetByFlag) {
  data.auth.admin = null; data.auth.staff = null;
  data.auth.ver = { admin: (data.auth.ver?.admin || 1) + 1, staff: (data.auth.ver?.staff || 1) + 1 };
  for (const s of data.auth.staffs || []) s.ver = (s.ver || 1) + 1;
  data.rev = (data.rev || 0) + 1;
  fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(data)); fs.renameSync(DATA_FILE + '.tmp', DATA_FILE);
  try { fs.unlinkSync(RESET_FLAG); } catch {}
  console.log('ล้างรหัสแล้ว · เปิดหลังร้าน จะให้ตั้งรหัสเจ้าของร้านใหม่');
  if (!pinResetByFlag) process.exit(0);
}
const LEVELS = { staff: 1, admin: 2 };
const pinHash = pin => crypto.createHash('sha256').update(data.auth.salt + ':' + pin).digest('hex');
// พนักงานรายคน: data.auth.staffs = [{id, name, hash, lead, ver}] · lead = หัวหน้า (อนุมัติยกเลิกทั้งโต๊ะได้)
// โทเค็น: admin.<hmac> = เจ้าของร้าน (หลังร้าน) · staff.<hmac> = รหัสรวม (ไม่รู้ว่าใคร)
//         staff.owner.<hmac> = เจ้าของร้านเข้าหน้าสั่งอาหาร · staff.<id>.<hmac> = พนักงานคนนั้น
// เปลี่ยนรหัส/ลบพนักงาน = ver ของคนนั้นเปลี่ยน · "ออกจากระบบทุกเครื่อง" = ver.staff เปลี่ยน ทุกโทเค็นหน้าสั่งอาหารใช้ไม่ได้
if (!Array.isArray(data.auth.staffs)) data.auth.staffs = [];
const staffById = id => data.auth.staffs.find(s => s.id === id);
const tokenFor = (level, who) => {
  const v = who === 'owner' ? 'o' + (data.auth.ver?.admin || 1) : who ? 's' + (staffById(who)?.ver || 1) : '';
  return level + '.' + (who ? who + '.' : '') + crypto.createHmac('sha256', data.auth.secret)
    .update(level + ':' + (data.auth.ver?.[level] || 1) + (who ? ':' + who + ':' + v : '')).digest('hex').slice(0, 40);
};
// โทเค็นนี้เป็นใคร · level 0 = ไม่มี/ใช้ไม่ได้แล้ว
function tokenInfo(t) {
  const parts = String(t || '').split('.'), level = parts[0], who = parts.length === 3 ? parts[1] : '';
  const none = { level: 0, id: '', name: '', lead: false };
  if (!LEVELS[level] || !data.auth.admin || (who && (level !== 'staff' || (who !== 'owner' && !staffById(who))))) return none;
  const a = Buffer.from(String(t)), b = Buffer.from(tokenFor(level, who || undefined));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return none;
  if (level === 'admin' || who === 'owner') return { level: LEVELS[level], id: 'owner', name: 'เจ้าของร้าน', lead: true };
  if (who) { const s = staffById(who); return { level: 1, id: s.id, name: s.name, lead: !!s.lead }; }
  return { level: 1, id: 'staff', name: 'พนักงาน (รหัสรวม)', lead: false };
}
const tokenLevel = t => tokenInfo(t).level;
const whoOf = req => tokenInfo(req?.headers?.['x-pin-token']);
// รหัสทุกคนต้องไม่ซ้ำกัน (ใส่รหัสแล้วต้องรู้ว่าเป็นใคร) · except = id ที่กำลังแก้
function pinTaken(h, except) {
  if (except !== 'owner' && h === data.auth.admin) return 'เจ้าของร้าน';
  if (except !== 'staff' && h === data.auth.staff) return 'รหัสรวมพนักงาน';
  return data.auth.staffs.find(s => s.id !== except && s.hash === h)?.name || '';
}
// ใส่ผิด 5 ครั้ง → พัก 30 วินาที (ครั้งต่อไปนานขึ้น) กันการไล่กดทุกรหัส
const pinFails = new Map();
function checkPinLimit(ip) {
  const f = pinFails.get(ip);
  if (f && f.until > Date.now()) throw new Error(`ใส่รหัสผิดหลายครั้ง รออีก ${Math.ceil((f.until - Date.now()) / 1000)} วินาที`);
}
function pinFailed(ip) {
  const f = pinFails.get(ip) || { n: 0, until: 0 };
  f.n++;
  if (f.n % 5 === 0) f.until = Date.now() + 30000 * Math.min(10, f.n / 5);
  pinFails.set(ip, f);
  const left = 5 - (f.n % 5);
  throw new Error(f.until > Date.now() ? 'ใส่รหัสผิดหลายครั้ง รอ 30 วินาทีแล้วลองใหม่' : `รหัสไม่ถูกต้อง${left <= 2 ? ` (เหลืออีก ${left} ครั้ง)` : ''}`);
}
const cleanPin = p => { p = String(p ?? ''); if (!/^\d{4}$/.test(p)) throw new Error('รหัสต้องเป็นตัวเลข 4 หลัก'); return p; };
const clientIp = req => String(req.socket.remoteAddress || '').replace('::ffff:', '');

// เลขใบเสร็จ: วันที่-ลำดับ เช่น 20261012-007 (นับต่อเนื่องในวัน รวมใบเสร็จจากการแยกจ่าย)
function nextReceiptNo() {
  const d = dayKey(Date.now()).replace(/-/g, '');   // นับเลขต่อเนื่องทั้งวันขาย (ไม่เริ่ม 001 ใหม่ตอนเที่ยงคืน)
  if (!data.rcpt || data.rcpt.day !== d) {
    // เริ่มวันใหม่ หรือข้อมูลรุ่นเก่า: นับต่อจากใบเสร็จที่มีอยู่แล้วในวันนี้
    const nums = [];
    for (const o of data.orders) {
      for (const r of [o.receiptNo, ...(o.payments || []).map(p => p.receiptNo)])
        if (r && r.startsWith(d + '-')) nums.push(Number(r.slice(d.length + 1)) || 0);
    }
    data.rcpt = { day: d, n: nums.length ? Math.max(...nums) : 0 };
  }
  data.rcpt.n++;
  return `${d}-${String(data.rcpt.n).padStart(3, '0')}`;
}
// จำนวนที่จ่ายไปแล้วของแต่ละจาน (จากการแยกจ่ายตามรายการ)
function paidQtyOf(order) {
  const q = {};
  for (const p of order.payments || []) for (const l of p.lines || []) q[l.id] = (q[l.id] || 0) + l.qty;
  return q;
}

// กลุ่มตัวเลือกของเมนู: กลุ่มที่เขียนในเมนูเอง + ชุดสำเร็จรูปที่ผูกไว้ ({ref: id})
function groupsOf(m) {
  return (m.groups || []).map(g => (g.ref ? data.optionSets.find(s => s.id === g.ref) : g)).filter(Boolean);
}
function cleanGroup(g) {
  return {
    name: String(g.name || '').trim() || 'ตัวเลือก',
    type: g.type === 'multi' ? 'multi' : 'single',
    required: !!g.required,
    alert: !!g.alert,   // เตือนครัวเป็นสีแดง เช่น แพ้อาหาร
    // printers = พิมพ์ใบแยกที่เครื่องนี้ด้วยเมื่อเลือกตัวเลือกนี้ (เช่น ไข่ดาว → หน้าร้าน) · [] = ไม่แยก
    choices: (g.choices || []).map(c => {
      const printers = pickIds(c.printers, data.settings.printers || []);
      // addTh = บวกราคาเมื่อสั่งราคาคนไทย (เช่น ไข่ดาว ฝรั่งฟรี คนไทย +10) · ไม่ใส่ = บวกเท่าราคาปกติ
      const th = c.addTh === '' || c.addTh == null ? NaN : Number(c.addTh);
      return { name: String(c.name || '').trim(), add: r2(Number(c.add) || 0), ...(th >= 0 ? { addTh: r2(th) } : {}),
        ...(printers.length ? { printers } : {}), ...(c.prep ? { prep: typeof c.prep === 'string' && c.prep.trim() ? c.prep.trim().slice(0, 40) : true } : {}) };
      // test-1.83 prep = เลือกตัวเลือกนี้แล้วขึ้นจอคนเสิร์ฟ (เตรียมให้ครัว) · test-1.85 ข้อความ เช่น "เตรียมข้าวราด" (true = "เตรียม"+ชื่อตัวเลือก)
    }).filter(c => c.name),
  };
}

// เลือกเฉพาะ id ที่มีอยู่จริง ไม่ซ้ำ
const pickIds = (ids, list) => [...new Set((Array.isArray(ids) ? ids : []).filter(id => list.some(x => x.id === id)))];
// ทำให้ข้อมูลเมนูที่ส่งมาจากหน้าตั้งค่าถูกรูปแบบเสมอ
function cleanMenuItem(m) {
  const name = String(m.name || '').trim();
  if (!name) throw new Error('ใส่ชื่อเมนูก่อน');
  const price = Number(m.price);
  if (!(price >= 0)) throw new Error('ราคาไม่ถูกต้อง');
  const seen = new Set();
  const groups = (m.groups || []).map(g => {
    if (g.ref) {   // ผูกชุดสำเร็จรูป: เก็บแค่รหัส ไม่ซ้ำ
      if (seen.has(g.ref) || !data.optionSets.some(s => s.id === g.ref)) return null;
      seen.add(g.ref); return { ref: g.ref };
    }
    const c = cleanGroup(g); return c.choices.length ? c : null;
  }).filter(Boolean);
  let id = m.id;
  if (!id) do { id = newId('m'); } while (data.menu.some(x => x.id === id));  // กันชนกับเมนูที่มีอยู่
  const grid = cleanGrid(m.grid, groupsOf({ groups }));
  return {
    id, name,
    category: String(m.category || '').trim() || 'อื่นๆ',
    price: grid ? Math.min(...Object.values(grid.prices)) : r2(price),   // มีตารางราคา: ราคาเริ่มต้น = ถูกสุดในตาราง
    printers: pickIds(m.printers, data.settings.printers), screens: pickIds(m.screens, data.settings.kdsScreens),
    available: m.available !== false, groups, ...(grid ? { grid } : {}),
    ...(m.noNote ? { noNote: true } : {}),   // ไม่มีช่องหมายเหตุตอนสั่ง (เช่น น้ำเปล่า)
    ...(m.solo ? { solo: true } : {}),
    // test-1.81/1.82 สั่งเมนูนี้แล้วขึ้นจอคนเสิร์ฟทันที ให้เตรียมของให้ครัว (แสดงชื่อเมนูเลย)
    ...(m.prep ? { prep: typeof m.prep === 'string' && m.prep.trim() ? m.prep.trim().slice(0, 40) : true } : {}),   // test-1.86 ข้อความ เช่น "เตรียมข้าวราด" (รวมการ์ดเดียวกับตัวเลือกราดข้าว)       // test-1.80 พิมพ์ใบสั่งแยกใบของเมนูนี้เสมอ (ไม่รวมกับจานอื่น)
    // ราคาคนไทย (ไม่ใส่ = เมนูนี้มีราคาเดียว) · เมนูที่ใช้ตารางราคาเก็บใน grid.pricesTh แทน
    ...(!grid && m.priceTh !== '' && m.priceTh != null && Number(m.priceTh) >= 0 ? { priceTh: r2(Number(m.priceTh)) } : {}),
  };
}

// ---------- ตารางราคา: ราคาขึ้นกับตัวเลือก 1–2 กลุ่มพร้อมกัน (เช่น เนื้อสัตว์ × ขนาด S/M/L) ----------
// grid = {groups: [ชื่อกลุ่ม, ชื่อกลุ่ม], prices: {'ทะเล|S': 150, 'ไก่/หมู|S': 120, ...}}
// ช่องที่ไม่มีในตาราง = ไม่มีขาย (เช่น ผัดน้ำมันหอยไม่มีเจ) · กลุ่มในตารางต้องเป็นแบบ "เลือก 1"
// ราคาจาน = ราคาในตาราง + "บวกราคา" ของกลุ่มอื่นที่ไม่อยู่ในตาราง
function cleanGrid(grid, groups) {
  if (!grid || !Array.isArray(grid.groups) || !grid.prices || typeof grid.prices !== 'object') return undefined;
  const names = [...new Set(grid.groups.map(String))].slice(0, 2);
  const gs = names.map(n => groups.find(g => g.name === n));
  if (!names.length || gs.some(g => !g)) return undefined;
  // กลุ่มแบบ "หลายอย่าง" ใช้ได้ (เช่น เนื้อสัตว์ผสม ไก่ + กุ้ง) → คิดราคาของตัวที่แพงที่สุด
  const prices = {};
  for (const [k, v] of Object.entries(grid.prices)) {
    const parts = k.split('|'), n = Number(v);
    if (parts.length !== gs.length || v === '' || v == null || !(n >= 0)) continue;
    if (parts.every((c, i) => gs[i].choices.some(x => x.name === c))) prices[k] = r2(n);
  }
  if (!Object.keys(prices).length) return undefined;
  // ราคาคนไทย: เฉพาะช่องที่มีราคาปกติ · ไม่ใส่ = ใช้ราคาปกติ
  // thaiSkip = ราคาคนไทยไม่แยกตามกลุ่มนี้ (เช่น "ขนาด") → ตารางราคาไทยใช้กลุ่มที่เหลือ ('' = ราคาเดียว) · ช่องไม่ใส่ = ไม่มีราคาไทย
  const skip = names.length && names.includes(String(grid.thaiSkip || '')) ? String(grid.thaiSkip) : undefined;
  const remG = skip ? gs.filter((g, i) => names[i] !== skip) : gs;
  const pricesTh = {};
  for (const [k, v] of Object.entries(grid.pricesTh && typeof grid.pricesTh === 'object' ? grid.pricesTh : {})) {
    const n = Number(v);
    if (v === '' || v == null || !(n >= 0)) continue;
    if (!skip) { if (k in prices) pricesTh[k] = r2(n); continue; }
    const parts = k === '' ? [] : k.split('|');
    if (parts.length === remG.length && parts.every((c, i) => remG[i].choices.some(x => x.name === c))) pricesTh[k] = r2(n);
  }
  return { groups: names, prices, ...(Object.keys(pricesTh).length ? { pricesTh } : {}), ...(skip ? { thaiSkip: skip } : {}) };
}

// ตรวจตัวเลือกที่ลูกค้าเลือก แล้วคิดราคา
// thai = ใช้ราคาคนไทย (เฉพาะเมนูที่ตั้งราคาคนไทยไว้ · ตัวเลือกบวกตาม addTh ถ้าตั้งไว้ ไม่งั้นบวกเท่าราคาปกติ)
function resolveChoices(m, picked, thai = false) {
  // picked: [{g: ชื่อกลุ่ม, c: ชื่อตัวเลือก}] · รองรับแบบเก่า: string ชื่อตัวเลือกเดียว
  const groups = groupsOf(m);
  if (typeof picked === 'string') picked = picked ? [{ g: groups[0]?.name, c: picked }] : [];
  picked = Array.isArray(picked) ? picked : [];
  const names = [], parts = [], opts = [], alerts = [], split = [];
  const grid = m.grid?.groups?.length ? m.grid : null, key = {};
  let add = 0;
  // ราคาคนไทยที่ไม่แยกตามกลุ่มหนึ่ง (เช่น ไม่มีไซส์): ข้ามกลุ่มนั้นทั้งการบังคับเลือกและราคา
  const skip = thai && grid?.thaiSkip && Object.keys(grid.pricesTh || {}).length ? grid.thaiSkip : null;
  for (const g of groups) {
    if (g.name === skip) continue;
    const sel = g.choices.filter(c => picked.some(p => p.g === g.name && p.c === c.name));
    const inGrid = grid?.groups.includes(g.name);
    if ((g.required || inGrid) && !sel.length) throw new Error(`${m.name}: ต้องเลือก${g.name}`);
    if (g.type === 'single' && sel.length > 1) throw new Error(`${m.name}: ${g.name} เลือกได้อย่างเดียว`);
    for (const c of sel) {
      names.push(c.name); (g.alert ? alerts : opts).push(c.name); if (!inGrid) add += addOf(c, thai);
      if (c.printers?.length) split.push({ name: c.name, printers: [...c.printers] });
    }
    if (inGrid) key[g.name] = sel.map(c => c.name);
    if (sel.length) parts.push({ g: g.name, c: sel.map(c => c.name) });
  }
  let base = thai && m.priceTh != null ? m.priceTh : m.price;
  if (grid && skip) {
    // ราคาคนไทยตามกลุ่มที่เหลือ (เช่น ตามเนื้อสัตว์) · เนื้อสัตว์ผสม = แพงสุด
    let combos = [[]];
    for (const n of grid.groups.filter(n => n !== skip)) combos = combos.flatMap(c => (key[n] || []).map(x => [...c, x]));
    base = -1;
    for (const c of combos) {
      const p = grid.pricesTh[c.join('|')];
      if (p == null) throw new Error(`${m.name}: ยังไม่ได้ตั้งราคาคนไทยของ ${c.join(' ') || 'เมนูนี้'}`);
      base = Math.max(base, p);
    }
    if (base < 0) throw new Error(`${m.name}: เลือกตัวเลือกให้ครบ`);
  } else if (grid) {
    // ทุกคู่ที่เลือก (เนื้อสัตว์ผสมได้หลายอย่าง × ขนาด) ต้องมีในตาราง · ราคา = แพงสุด
    let combos = [[]];
    for (const n of grid.groups) combos = combos.flatMap(c => (key[n] || []).map(x => [...c, x]));
    base = -1;
    for (const c of combos) {
      const k = c.join('|'), p = grid.prices[k];
      if (p == null) throw new Error(`${m.name}: ไม่มี ${c.join(' ')}`);
      if (thai && grid.pricesTh?.[k] != null) { base = Math.max(base, grid.pricesTh[k]); continue; }   // ช่องที่ไม่ได้ใส่ราคาไทย = ราคาปกติ
      base = Math.max(base, p);
    }
    if (base < 0) throw new Error(`${m.name}: เลือกตัวเลือกให้ครบ`);
  }
  return { names, add, parts, opts, alerts, base, split };
}
const addOf = (c, thai) => (thai && c.addTh != null ? c.addTh : c.add);
// มีราคาคนไทย = ตั้งราคาเมนู/ตารางราคาไทย หรือมีตัวเลือกที่บวกราคาคนไทยต่างจากปกติ
const hasThaiPrice = m => m.priceTh != null || !!(m.grid?.pricesTh && Object.keys(m.grid.pricesTh).length)
  || groupsOf(m).some(g => g.choices.some(c => c.addTh != null));
function isNoKdsCategory(c) { return /เครื่องดื่ม|ของหวาน|น้ำ|ขนม/.test(c || ''); }

// ---------- เครื่องพิมพ์ / จอครัว ----------
// จานที่สั่งก่อนอัปเดต ใช้ station/kitchen แบบเก่า → แปลงตอนอ่าน
function itemPrinters(i) { return Array.isArray(i.printers) ? i.printers : [i.station || 'kitchen']; }
function itemScreens(i) { return Array.isArray(i.screens) ? i.screens : i.kitchen ? [data.settings.kdsScreens?.[0]?.id || 'main'] : []; }
const onScreen = i => itemScreens(i).length > 0;   // ครัวต้องทำ (ติดตามสถานะ รอทำ/เสร็จ)
const kdsScreenOf = id => (id === 'all' ? 'all' : data.settings.kdsScreens.some(k => k.id === id) ? id : data.settings.kdsScreens[0].id);
// ---------- ภาษาใบเสร็จ ----------
const LANGS = ['th', 'en', 'both'];
// {en: {คำไทย: English}} · ตัดคำว่าง/ยาวเกิน · ภาษาละไม่เกิน 3000 คำ
function cleanI18n(v) {
  const out = { en: {} };
  for (const [lang, dict] of Object.entries(v && typeof v === 'object' ? v : {})) {
    if (!/^[a-z]{2}$/.test(lang) || !dict || typeof dict !== 'object') continue;
    const d = {};
    for (const [k, t] of Object.entries(dict).slice(0, 3000)) {
      const kk = String(k).trim().slice(0, 80), tt = String(t ?? '').trim().slice(0, 80);
      if (kk && tt) d[kk] = tt;
    }
    out[lang] = d;
  }
  return out;
}
// ---------- หน้าตาหน้าสั่งอาหาร (หลังร้าน > หน้าสั่งอาหาร) ----------
const voiceKey = s => String(s || '').toLowerCase().replace(/[\s.,!?'"“”]/g, '').slice(0, 40);
function cleanOrderUi(u) {
  u = u && typeof u === 'object' ? u : {};
  const pick = (v, list, d) => (list.includes(v) ? v : d);
  return {
    theme: pick(u.theme, ['classic', 'dark', 'green', 'blue', 'pink'], 'classic'),
    size: pick(u.size, ['sm', 'md', 'lg', 'xl'], 'md'), font: pick(u.font, ['sm', 'md', 'lg'], 'md'),
    cols: pick(String(u.cols), ['auto', '2', '3', '4', '5', '6'], 'auto'),
    showEn: u.showEn !== false, showPrice: u.showPrice !== false, showSearch: u.showSearch !== false,
    abroad: u.abroad !== false,   // ปุ่ม "กลับต่างประเทศ"
    voice: u.voice !== false,     // ปุ่มไมค์ สั่งด้วยเสียง (เฉพาะในแอป MAMA POS)
  };
}
// ---------- รูปแบบใบสั่งครัว (หลังร้าน > ใบสั่งครัว) ----------
function cleanTicket(t) {
  t = t && typeof t === 'object' ? t : {};
  const pick = (v, list, d) => (list.includes(v) ? v : d);
  const num = (v, lo, hi, d) => { v = Number(v); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : d; };
  const on = (v, d) => (typeof v === 'boolean' ? v : d);
  return {
    lang: pick(t.lang, LANGS, 'th'),
    sizeTable: num(t.sizeTable, 28, 72, 44), sizeItem: num(t.sizeItem, 24, 60, 36), sizeOpt: num(t.sizeOpt, 20, 48, 30),
    showTime: on(t.showTime, true), showType: on(t.showType, true), showRound: on(t.showRound, false),
    typeV: 1,   // test-1.96 ป้ายทานที่ร้าน/กลับบ้านแบบกล่องใหญ่ (ย้ายค่าเดิมแล้ว)
    showStation: on(t.showStation, false), showCount: on(t.showCount, false), divider: on(t.divider, false), showThai: on(t.showThai, true),
    qtyPos: pick(t.qtyPos, ['front', 'back'], 'front'), optStyle: pick(t.optStyle, ['inline', 'line'], 'inline'),
    noteStyle: pick(t.noteStyle, ['normal', 'bold', 'invert'], 'normal'), alertStyle: pick(t.alertStyle, ['bold', 'invert'], 'bold'),
    mode: pick(t.mode, ['all', 'cat', 'grp', 'each'], 'all'),
    price: pick(t.price, ['off', 'all', 'thai'], 'all'),   // ราคาบนใบสั่งที่พิมพ์ (จอครัวไม่แสดง)
    footer: String(t.footer || '').slice(0, 200),
    feed: num(t.feed, 0, 10, 4), beep: num(t.beep, 0, 5, 0),
  };
}
function slug(prefix, taken) { let k = 1; while (taken.has(prefix + k)) k++; return prefix + k; }
function cleanPrinters(list) {
  const ids = new Set(), out = [];
  for (const p of (list || []).slice(0, 20)) {
    let id = String(p.id || '').replace(/[^\w-]/g, '').slice(0, 20);
    if (!id || ids.has(id)) id = slug('p', ids);
    ids.add(id);
    const port = Math.round(Number(p.port));
    out.push({ id, name: String(p.name || '').trim().slice(0, 30) || 'เครื่องพิมพ์ ' + (out.length + 1),
      ip: String(p.ip || '').trim().slice(0, 64), port: port > 0 && port < 65536 ? port : 9100,
      dots: Number(p.dots) === 384 ? 384 : 576, copies: Math.min(5, Math.max(1, Math.round(Number(p.copies)) || 1)),
      // การแบ่งใบของเครื่องนี้ · '' = ตามหลังร้าน > ใบสั่งครัว
      slip: ['all', 'cat', 'grp', 'each'].includes(p.slip) ? p.slip : '' });
  }
  return out;
}
function cleanScreens(list) {
  const ids = new Set(), out = [];
  for (const k of (list || []).slice(0, 10)) {
    let id = String(k.id || '').replace(/[^\w-]/g, '').slice(0, 20);
    if (!id || ids.has(id)) id = slug('k', ids);
    ids.add(id);
    out.push({ id, name: String(k.name || '').trim().slice(0, 30) || 'จอ ' + (out.length + 1) });
  }
  if (!out.length) throw new Error('ต้องมีจอครัวอย่างน้อย 1 จอ');
  return out;
}
// ลบเครื่องพิมพ์/จอแล้ว เอาออกจากเมนูที่อ้างถึงด้วย
function fixMenuRefs() {
  const P = new Set(data.settings.printers.map(p => p.id)), K = new Set(data.settings.kdsScreens.map(k => k.id));
  for (const m of data.menu) {
    m.printers = [...new Set((m.printers || []).filter(id => P.has(id)))];
    m.screens = [...new Set((m.screens || []).filter(id => K.has(id)))];
  }
  // ตัวเลือกที่ตั้งให้พิมพ์แยกไปเครื่องที่ถูกลบ → เลิกพิมพ์แยก
  const fixChoices = g => { for (const c of g?.choices || []) if (c.printers) { c.printers = c.printers.filter(id => P.has(id)); if (!c.printers.length) delete c.printers; } };
  for (const m of data.menu) for (const g of m.groups || []) if (!g.ref) fixChoices(g);
  for (const s of data.optionSets || []) fixChoices(s);
}

function saveRaw() {
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, DATA_FILE); // เขียนแบบปลอดภัย ไฟล์ไม่พังถ้าไฟดับกลางคัน
}
function save() {
  data.rev = (data.rev || 0) + 1;   // เลขรุ่นของข้อมูล เครื่องสำรองใช้ดูว่ามีอะไรเปลี่ยน
  saveRaw();
}

// ================= เครื่องหลัก / เครื่องสำรอง =================
// เครื่องสำรองดึงข้อมูลจากเครื่องหลักทุก 2 วินาที ถ้าเครื่องหลักพัง กด "ใช้เครื่องนี้เป็นเครื่องหลัก"
// epoch เพิ่มทุกครั้งที่สลับเครื่อง ถ้าเครื่องเก่ากลับมา มันจะเห็นว่าอีกเครื่อง epoch สูงกว่า แล้วลดตัวเองเป็นเครื่องสำรอง
const ROLE_FILE = path.join(__dirname, 'role.json');
const normUrl = u => {
  u = String(u || '').trim().replace(/\/+$/, '');
  if (!u) return '';
  if (!/^https?:\/\//.test(u)) u = 'http://' + u;
  if (!/:\d+$/.test(u.replace(/^https?:\/\//, ''))) u += ':3000';
  return u;
};
let role = { role: 'main', peer: '' };
try { role = { ...role, ...JSON.parse(fs.readFileSync(ROLE_FILE, 'utf8')) }; } catch {}
{
  const i = process.argv.indexOf('--standby');
  if (i > 0) role = { role: 'standby', peer: normUrl(process.argv[i + 1] || role.peer || data.settings.nodes?.main) };
  if (process.argv.includes('--main')) role = { role: 'main', peer: role.peer };
  if (role.role === 'standby' && !role.peer) {
    console.log('ใส่ที่อยู่เครื่องหลักด้วย เช่น: node server.js --standby 192.168.1.50:3000'); process.exit(1);
  }
}
if (!data.epoch) data.epoch = 1;
const saveRole = () => { try { fs.writeFileSync(ROLE_FILE, JSON.stringify(role)); } catch {} };
saveRole();
const myIps = () => Object.values(os.networkInterfaces()).flat()
  .filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);
const myUrls = () => [...myIps(), 'localhost', '127.0.0.1'].map(ip => `http://${ip}:${PORT}`);
function peerUrl() {
  const mine = new Set(myUrls());
  return [role.peer, data.settings.nodes?.main, data.settings.nodes?.standby].map(normUrl).find(u => u && !mine.has(u)) || '';
}
const repl = { lastSync: 0, syncErr: '', standbySeen: 0, standbyIp: '', peerRole: null, peerSeen: 0, conflict: false,
  needPair: false, pairAsk: 0, pairAskIp: '' };
// กุญแจคัดลอกข้อมูล: /api/sync ส่งข้อมูลทั้งร้านให้เฉพาะเครื่องที่มีกุญแจนี้
// คำนวณจาก auth.secret ของข้อมูลร้าน → เครื่องสำรองที่เคยคัดลอกแล้วมีอยู่แล้ว (สลับเครื่องหลักไปมาก็ใช้ต่อได้)
// เครื่องสำรองใหม่ (ยังไม่เคยคัดลอก) จับคู่ครั้งแรกด้วยรหัสเจ้าของร้านของเครื่องหลัก → ได้กุญแจเก็บไว้ใน role.key
const syncKey = () => crypto.createHmac('sha256', data.auth.secret).update('edpos-sync').digest('hex');
const syncKeyOk = k => { const a = Buffer.from(String(k || '')), b = Buffer.from(syncKey()); return a.length === b.length && crypto.timingSafeEqual(a, b); };
const getJSON = async (u, { ms = 3000, ...opt } = {}) => {
  // test-1.95 ดึงข้อมูลทั้งร้าน (เครื่องสำรอง) ให้เวลา 15 วิ · เดิม 3 วิ ข้อมูล 7 วันช่วงคนเยอะโหลดไม่ทัน → ขึ้นว่าติดต่อเครื่องหลักไม่ได้
  const r = await fetch(u, { ...opt, signal: AbortSignal.timeout(ms) });
  return r.json();
};

// ================= ค้นหาเครื่องหลักในวง Wi-Fi (IP เปลี่ยนหลังเราเตอร์ดับ) =================
// รหัสร้าน (ไม่บอกความลับ): เครื่องหลัก/สำรองของร้านเดียวกันได้ค่าเดียวกัน · ใช้แยกร้านเวลามีหลายร้านในวงเดียวกัน
const shopTag = () => crypto.createHmac('sha256', data.auth.secret).update('edpos-shop').digest('hex').slice(0, 16);
// ทุกเครื่องตอบคำถาม "EDPOS?" (UDP broadcast พอร์ตเดียวกับเว็บ) ว่าเป็นเครื่องหลัก/สำรอง ของร้านไหน
try {
  const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  udp.on('message', (m, r) => {
    if (String(m).slice(0, 6) !== 'EDPOS?') return;
    const out = Buffer.from(JSON.stringify({ edpos: 1, role: role.role, port: +PORT, shop: shopTag(), name: data.settings.shopName || '', epoch: data.epoch }));
    udp.send(out, r.port, r.address, () => {});
  });
  udp.on('error', e => console.log('ค้นหาเครื่อง (UDP) ใช้ไม่ได้: ' + e.message));
  udp.bind(+PORT, () => { try { udp.setBroadcast(true); } catch {} });
} catch {}
// ค้นหาเครื่องของร้านนี้ในวง: ตะโกนถามก่อน · ไม่เจอที่ต้องการ → ไล่ถาม /api/role ทุกเลขในวง (x.x.x.1–254)
// คืนรายการ [{ url, role, epoch }] ของร้านเดียวกัน (ไม่รวมเครื่องนี้) · stop(j) = เจอเครื่องที่ต้องการแล้ว หยุดค้น
// การ์ดเครือข่ายในวง Wi-Fi/LAN ของร้าน (ไม่นับเน็ตมือถือ rmnet/ccmni)
const lanIfs = () => Object.entries(os.networkInterfaces()).filter(([n]) => !/^(rmnet|ccmni|pdp|v4-rmnet|dummy|tun)/.test(n))
  .flatMap(([, l]) => l || []).filter(i => i && i.family === 'IPv4' && !i.internal && /^(10|172\.(1[6-9]|2\d|3[01])|192\.168)\./.test(i.address));
async function discover(shop, stop) {
  const lan = lanIfs();
  const mine = new Set(lan.map(i => i.address)), seen = new Map();
  const add = (ip, j) => {
    if (!j || !j.role || mine.has(ip) || (shop && j.shop !== shop)) return false;
    const url = `http://${ip}:${j.port || PORT}`;
    if (!seen.has(url)) seen.set(url, { url, role: j.role, epoch: +j.epoch || 0 });
    return stop(seen.get(url));
  };
  let done = await new Promise(fin => {
    let s; try { s = dgram.createSocket('udp4'); } catch { return fin(false); }
    let over = false;
    const end = v => { if (over) return; over = true; clearTimeout(t); clearInterval(iv); try { s.close(); } catch {} fin(v); };
    s.on('error', () => end(false));
    s.on('message', (m, r) => { try { if (add(r.address, JSON.parse(String(m)))) end(true); } catch {} });
    const q = Buffer.from('EDPOS?');
    const targets = ['255.255.255.255', ...lan.map(i => i.address.split('.').map((x, k) => (+x | (~i.netmask.split('.')[k] & 255))).join('.'))];
    const send = () => targets.forEach(a => { try { s.send(q, +PORT, a, () => {}); } catch {} });
    s.bind(() => { try { s.setBroadcast(true); } catch {} send(); });
    const iv = setInterval(send, 600), t = setTimeout(() => end(false), 1800);
  });
  if (!done) {
    const hosts = [];
    for (const i of lan) { const p = i.address.split('.').slice(0, 3).join('.'); for (let x = 1; x <= 254; x++) if (!mine.has(`${p}.${x}`)) hosts.push(`${p}.${x}`); }
    let k = 0;
    await Promise.all(Array.from({ length: 32 }, async () => {
      while (!done && k < hosts.length) {
        const h = hosts[k++];
        try { const r = await fetch(`http://${h}:${PORT}/api/role`, { signal: AbortSignal.timeout(700) }); if (add(h, await r.json())) done = true; } catch {}
      }
    }));
  }
  return [...seen.values()];
}
const discoverMain = async shop => (await discover(shop, j => j.role === 'main')).find(j => j.role === 'main')?.url || null;

// ================= ตรวจเราเตอร์ / Wi-Fi =================
// เครื่องในวงตอบ = ต่อ TCP ได้ หรือถูกปฏิเสธทันที (ECONNREFUSED = มีเครื่องอยู่ แค่ไม่ได้เปิดพอร์ตนั้น)
const tcpAlive = (host, port, ms = 800) => new Promise(done => {
  let fin = false;
  const s = net.connect({ host, port });
  const end = v => { if (fin) return; fin = true; clearTimeout(t); s.destroy(); done(v); };
  s.on('connect', () => end(true));
  s.on('error', e => end(e.code === 'ECONNREFUSED'));
  const t = setTimeout(() => end(false), ms);
});
let netHint = { gw: '', at: 0 };   // แอปในเครื่องนี้บอก IP เราเตอร์ตัวจริง (ส่งมากับ /api/role?gw=)
// ok = เครื่องนี้ต่อ Wi-Fi อยู่ และมีอย่างน้อยหนึ่งเครื่องในวงตอบ (เราเตอร์ .1/.254 · IP เราเตอร์ที่แอปบอก · เครื่องพิมพ์)
async function netProbe() {
  const lan = lanIfs();
  if (!lan.length) return { ok: false, why: 'wifi' };
  const sub = a => a.split('.').slice(0, 3).join('.');
  const subs = new Set(lan.map(i => sub(i.address))), mine = new Set(lan.map(i => i.address)), hosts = new Map();
  const add = (h, ports) => { if (h && subs.has(sub(h)) && !mine.has(h)) hosts.set(h, [...new Set([...(hosts.get(h) || []), ...ports])]); };
  if (netHint.gw && Date.now() - netHint.at < 15 * 60000) add(netHint.gw, [80, 53, 443]);
  for (const p of subs) { add(p + '.1', [80, 53, 443]); add(p + '.254', [80, 53, 443]); }
  for (const pr of data.settings.printers || []) if (pr.ip) add(String(pr.ip).trim(), [+pr.port || 9100]);
  const tries = [...hosts].flatMap(([h, ps]) => ps.map(pt => tcpAlive(h, pt)));
  const ok = tries.length ? (await Promise.all(tries)).some(Boolean) : true;
  return { ok, why: ok ? '' : 'router' };
}

// เครื่องสำรอง: ดึงข้อมูลล่าสุด
async function syncTick() {
  if (role.role !== 'standby') return;
  try {
    // ลองกุญแจจากข้อมูลของเครื่องนี้ก่อน ไม่ผ่านค่อยใช้กุญแจที่ได้ตอนจับคู่ (ซึ่งต้องดึงข้อมูลทั้งชุด rev=-1)
    let j = null;
    for (const k of [...new Set([syncKey(), role.key].filter(Boolean))]) {
      j = await getJSON(`${role.peer}/api/sync?rev=${k === syncKey() ? data.rev || 0 : -1}`, { headers: { 'X-Sync-Key': k, 'X-Me': myUrls()[0] || '' }, ms: 15000 });
      if (!j.auth) break;
    }
    if (j.role === 'main' && j.auth) {
      repl.needPair = true; repl.syncErr = 'ยังไม่ได้จับคู่กับเครื่องหลัก ใส่รหัสเจ้าของร้านที่หน้าเครื่องสำรอง'; return;
    }
    repl.needPair = false;
    if (j.role !== 'main') { repl.syncErr = 'เครื่องที่ตั้งไว้ไม่ได้เป็นเครื่องหลัก'; return; }
    if (j.data) {
      data = j.data; data.syncedAt = Date.now(); saveRaw(); broadcast();
      if (role.key) { delete role.key; saveRole(); }   // ข้อมูลชุดนี้มีกุญแจของเครื่องหลักแล้ว
    }
    repl.lastSync = Date.now(); repl.syncErr = ''; repl.failSince = 0;
  } catch {
    repl.syncErr = 'ติดต่อเครื่องหลักไม่ได้';
    // ติดต่อเครื่องหลักไม่ได้เกิน 30 วิ → ค้นหาเครื่องหลักของร้านนี้ในวง Wi-Fi (IP อาจเปลี่ยนหลังเราเตอร์ดับ) · ค้นซ้ำทุก 1 นาที
    if (!repl.failSince) repl.failSince = Date.now();
    if (Date.now() - repl.failSince > 30000 && Date.now() - (repl.findAt || 0) > 60000 && !repl.finding) {
      repl.finding = true; repl.findAt = Date.now();
      discoverMain(data.auth.admin ? shopTag() : '').then(u => {
        if (u && u !== role.peer && !myUrls().includes(u)) {
          console.log(`เครื่องหลักย้ายไป ${u} (เดิม ${role.peer}) → คัดลอกจากที่อยู่ใหม่`);
          healthEvent('standby', { ok: true, moved: u });
          role.peer = u; saveRole(); repl.failSince = 0; syncTick();
        }
      }).catch(() => {}).finally(() => { repl.finding = false; });
    }
  }
}
setInterval(syncTick, 2000);

// เครื่องหลัก: คอยดูอีกเครื่อง ถ้าอีกเครื่องรับงานแทนไปแล้ว (epoch สูงกว่า) ให้ตัวเองเป็นเครื่องสำรอง
async function peerTick() {
  if (role.role !== 'main') return;
  const peer = peerUrl(); if (!peer) return;
  try {
    const j = await getJSON(`${peer}/api/role`);
    repl.peerRole = j.role; repl.peerSeen = Date.now();
    repl.conflict = j.role === 'main' && j.epoch === data.epoch;
    if (j.role === 'main' && j.epoch > data.epoch) {
      console.log(`เครื่อง ${peer} รับงานแทนแล้ว → เครื่องนี้เปลี่ยนเป็นเครื่องสำรอง`);
      await yieldTo(peer);
    }
  } catch { repl.peerRole = null; }
}
setInterval(peerTick, 5000);

// ================= เครื่องหลักเดิมกลับมา: ส่งออเดอร์ที่ทำระหว่างแยกกันไปรวม แล้วเป็นเครื่องสำรอง =================
// (เช่น แท็บเล็ตเครื่องหลักหลุด Wi-Fi แต่พนักงานยังสั่งที่เครื่องนี้ ขณะที่อีกเครื่องรับงานแทนไปแล้ว)
// 1) เก็บข้อมูลทั้งหมดของเครื่องนี้ไว้ใน backup/data-split-*.json ก่อน (กู้คืนเองได้ที่ หลังร้าน > สำรองข้อมูล)
// 2) ส่งบิลที่เปิดอยู่/ปิดภายใน 24 ชม. ไปให้เครื่องหลักตัวใหม่รวม (POST /api/merge) · เครื่องนั้นเลือกเองว่าอะไรใหม่
// 3) เปลี่ยนเป็นเครื่องสำรอง → ข้อมูลเครื่องนี้ถูกแทนด้วยของเครื่องหลักตัวใหม่ (ที่รวมแล้ว)
let yielding = false;
async function yieldTo(url) {
  if (yielding || role.role !== 'main') return;
  yielding = true;
  try {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
    try { fs.mkdirSync(BACKUP_DIR, { recursive: true }); fs.writeFileSync(path.join(BACKUP_DIR, `data-split-${stamp}.json`), JSON.stringify(data)); } catch {}
    const since = Date.now() - 24 * 3600000;
    const orders = data.orders.filter(o => o.status === 'open' || o.createdAt >= since || (o.paidAt || o.voidedAt || 0) >= since);
    const ids = new Set(orders.map(o => o.id));
    const body = JSON.stringify({ mergeId: crypto.randomBytes(8).toString('hex'), from: myUrls()[0] || '', orders, items: data.items.filter(i => ids.has(i.orderId)) });
    let res = null;
    for (let t = 0; t < 3 && !res; t++) {
      try {
        const r = await fetch(`${url}/api/merge`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Sync-Key': syncKey() }, body, signal: AbortSignal.timeout(10000) });
        const j = await r.json();
        if (r.ok) res = j; else if (r.status < 500) break;
      } catch { await new Promise(z => setTimeout(z, 1500)); }
    }
    console.log(res ? `ส่งออเดอร์ไปรวมที่ ${url} แล้ว: ${res.items || 0} จาน · ${res.bills || 0} บิล · ต้องตรวจ ${res.review?.length || 0}`
      : `ส่งออเดอร์ไปรวมที่ ${url} ไม่สำเร็จ · ข้อมูลเดิมเก็บไว้ที่ backup/data-split-${stamp}.json`);
    healthEvent('yield', { to: url, ok: !!res, items: res?.items || 0, bills: res?.bills || 0, file: `data-split-${stamp}.json` });
    if (role.role !== 'main') return;
    role = { role: 'standby', peer: url }; saveRole(); broadcast(); syncTick();
  } finally { yielding = false; }
}

// รวมออเดอร์จากเครื่องหลักเดิม (b = { mergeId, from, orders, items } ของเครื่องนั้น)
// ของเครื่องนี้ตั้งแต่ก่อนแยก (splitAt) มีอยู่แล้ว → รวมเฉพาะที่ทำที่เครื่องเดิมหลังแยก:
//  · จานที่สั่งเพิ่ม → เข้าบิลเปิดของโต๊ะเดียวกัน (ไม่มี = เปิดบิลใหม่) · ไม่พิมพ์ซ้ำ
//  · บิลที่ปิด (จ่ายเงิน/ยกเลิกทั้งโต๊ะ) ที่เครื่องเดิม → ปิดที่นี่ด้วย ถ้าที่นี่ไม่ได้แตะโต๊ะนั้น · ทั้งสองเครื่องแตะ → ใส่รายการ "ต้องตรวจ"
// จานกับบิลจับคู่กันด้วย รหัส+เวลาสร้าง (หลังแยก ทั้งสองเครื่องออกรหัสเลขเดียวกันได้)
function mergeFrom(b) {
  const log = (data.mergeLog ||= []);
  const seen = log.find(x => x.id === b.mergeId);
  if (seen) return seen;   // ส่งซ้ำ (เช่น รอบก่อนหมดเวลา) → ไม่รวมซ้ำ
  const cut = (data.splitAt || 0) - 10000;
  const key = x => x.id + '@' + x.createdAt;
  const myItems = new Map(data.items.map(i => [key(i), i])), myOrders = new Map(data.orders.map(o => [key(o), o]));
  const out = { id: b.mergeId, at: Date.now(), from: String(b.from || ''), items: 0, bills: 0, tables: [], review: [] };
  const tables = new Set();
  const used = new Set();
  for (const o of data.orders) { if (o.receiptNo) used.add(o.receiptNo); for (const p of o.payments || []) if (p.receiptNo) used.add(p.receiptNo); }
  // เลขใบเสร็จชนกับที่นี่ → ออกเลขใหม่ · เลขที่พิมพ์ไปแล้วที่เครื่องเดิมเก็บไว้ใน receiptNoOld (ค้นใบเสร็จเดิมได้)
  const renum = o => {
    if (!o.receiptNo) return o;
    if (used.has(o.receiptNo)) { o.receiptNoOld = o.receiptNo; o.receiptNo = nextReceiptNo(); }
    used.add(o.receiptNo); return o;
  };
  const aItems = Array.isArray(b.items) ? b.items : [];
  const money = n => '฿' + (Math.round((+n || 0) * 100) / 100).toLocaleString('en-US');
  const copyItems = (list, order, idMap) => list.forEach(i => {
    const n = { ...i, id: newId('i'), orderId: order.id, merged: true };
    idMap[i.id] = n.id; data.items.push(n); out.items++;
  });
  const mapPays = (pays, idMap) => (pays || []).map(p => renum({ ...p, lines: p.lines?.map(l => ({ ...l, id: idMap[l.id] || l.id })) }));
  for (const oa of Array.isArray(b.orders) ? b.orders : []) {
    if (!oa || !oa.id || !oa.table) continue;
    const its = aItems.filter(i => i && i.orderId === oa.id);
    const fresh = its.filter(i => i.createdAt >= cut && !myItems.has(key(i)));
    const closedAt = oa.status === 'paid' ? oa.paidAt : oa.status === 'void' ? oa.voidedAt : 0;
    const closedThere = oa.status !== 'open' && closedAt >= cut;
    const mine = myOrders.get(key(oa));
    // test-1.98 แยกจ่ายบางส่วนที่เครื่องเดิมหลังแยก (บิลยังเปิด ไม่ได้สั่งเพิ่ม) → เดิมข้ามไปเลย เงินที่รับแล้วหายจากบิล ไม่ขึ้นให้ตรวจด้วย
    const paidThere = oa.status === 'open' ? (oa.payments || []).filter(p => p && p.at >= cut && !(mine?.payments || []).some(x => x.receiptNo === p.receiptNo && x.at === p.at)) : [];
    // test-1.98 จานของบิลเดียวกันที่ถูกยกเลิก / ครัวกดเสร็จ ที่เครื่องเดิมหลังแยก (บิลยังเปิดทั้งสองเครื่อง) → ทำตามที่นี่ด้วย
    // (เดิมข้าม: จานที่ยกเลิกไปแล้วยังค้างบนจอครัวและยังคิดเงิน · จานที่ทำเสร็จแล้วกลับมาขึ้นว่ารอทำ)
    const changed = oa.status === 'open' && mine && mine.status === 'open' ? its.map(i => [i, myItems.get(key(i))]).filter(([i, m]) => m && m.orderId === mine.id
      && ((i.status === 'cancelled' && m.status !== 'cancelled' && (i.cancelledAt || 0) >= cut) || (i.status === 'done' && m.status === 'new' && (i.doneAt || 0) >= cut))) : [];
    if (!fresh.length && !closedThere && !paidThere.length && !changed.length) continue;   // ไม่ได้ทำอะไรที่เครื่องเดิมหลังแยก
    const idMap = {};
    if (oa.status === 'open') {
      let t = mine && mine.status === 'open' ? mine : data.orders.find(o => o.table === oa.table && o.status === 'open');
      const isNew = !t;
      if (!t) { t = { ...oa, id: newId('o'), payments: undefined, merged: true }; data.orders.push(t); }
      copyItems(fresh, t, idMap);
      if (fresh.length || isNew) { t.kdsCleared = false; t.kdsDone = false; t.kdsDoneOn = {}; }
      tables.add(oa.table);
      if (changed.length) {
        const pq0 = paidQtyOf(t), shared = (t.payments || []).some(p => p.kind === 'share');
        for (const [i, m] of changed) {
          if (i.status === 'done') { m.status = 'done'; m.doneAt = i.doneAt; continue; }
          // จานที่จ่ายเงินไปแล้วที่นี่ / บิลเริ่มหารเท่าแล้ว → ยกเลิกเองไม่ได้ ให้คนตรวจ
          if (pq0[m.id] || shared) { out.review.push(`โต๊ะ ${oa.table}: ${m.name} ถูกยกเลิกที่เครื่องเดิม แต่ที่นี่รับเงินไปแล้ว · ตรวจด้วย`); continue; }
          m.kdsCancel = onScreen(m) && m.status === 'new';
          Object.assign(m, { status: 'cancelled', cancelledAt: i.cancelledAt, cancelledBy: i.cancelledBy });
          out.cancels = (out.cancels || 0) + 1;
        }
      }
      if (paidThere.length) {
        // บิลเดียวกัน และที่นี่ไม่ได้รับเงินโต๊ะนี้หลังแยก → บันทึกการจ่ายนั้นลงบิล (ยอดค้างถูกต้อง พิมพ์ใบเสร็จซ้ำได้)
        // จานที่จ่ายถูกยกเลิก/ไม่ครบที่นี่ หรือยอดเกิน → ไม่เดา ขึ้น "ต้องตรวจ"
        let adopt = (isNew || t === mine) && !(t.payments || []).some(p => p.at >= cut);
        if (adopt) {
          const pq = paidQtyOf(t), liveIts = data.items.filter(i => i.orderId === t.id && i.status !== 'cancelled');
          for (const p of paidThere) for (const l of p.lines || []) {
            const id = idMap[l.id] || l.id, it = liveIts.find(i => i.id === id);
            pq[id] = (pq[id] || 0) + l.qty;
            if (!it || pq[id] > it.qty) adopt = false;
          }
          const sub = r2(liveIts.reduce((s2, i) => s2 + i.price * i.qty, 0));
          const paid = r2([...(t.payments || []), ...paidThere].reduce((s2, p) => s2 + (p.amount || 0), 0));
          if (paid > sub + 0.001) adopt = false;
        }
        const amt = money(paidThere.reduce((s2, p) => s2 + (p.total || p.amount || 0), 0));
        if (adopt) {
          t.payments = [...(t.payments || []), ...mapPays(paidThere, idMap)].map((p, k) => ({ ...p, no: k + 1 }));
          if (oa.splitN) t.splitN = oa.splitN;
          out.pays = (out.pays || 0) + paidThere.length;
          out.notes = [...(out.notes || []), `โต๊ะ ${oa.table}: รับเงินบางส่วนที่เครื่องเดิม ${amt} · บันทึกลงบิลแล้ว`];
        } else out.review.push(`โต๊ะ ${oa.table}: รับเงินบางส่วนที่เครื่องเดิม ${amt} · ตรวจยอดที่ค้างอีกครั้ง`);
      }
      continue;
    }
    // บิลปิดที่เครื่องเดิม
    const what = oa.status === 'paid' ? `ชำระเงิน ${money(oa.total)}` : 'ยกเลิกทั้งโต๊ะ';
    if (!mine) {
      // บิลใหม่ที่เปิดและปิดที่เครื่องเดิม (หรือที่นี่ไม่มีบิลนี้) → นำเข้าทั้งบิล
      if (oa.createdAt < cut) { out.review.push(`โต๊ะ ${oa.table}: ${what} ที่เครื่องเดิม แต่ที่นี่ไม่มีบิลนี้ · ตรวจด้วย`); continue; }
      const n = { ...oa, id: newId('o'), merged: true };
      copyItems(its, n, idMap);
      n.payments = oa.payments ? mapPays(oa.payments, idMap) : undefined;
      renum(n);
      data.orders.push(n); out.bills++; tables.add(oa.table);
      continue;
    }
    if (mine.status !== 'open') {
      // ปิดที่นี่ด้วย: ถ้าปิดแบบเดียวกัน = ปิดก่อนแยก (มีอยู่แล้ว) · ไม่เหมือน = ต้องตรวจ
      if (!(mine.status === oa.status && Math.abs((mine.total || 0) - (oa.total || 0)) < 0.01))
        out.review.push(`โต๊ะ ${oa.table}: ปิดบิลทั้งสองเครื่อง (เครื่องเดิม ${what}) · ตรวจว่ารับเงินซ้ำไหม`);
      continue;
    }
    // ที่นี่ยังเปิดอยู่: ที่นี่สั่งเพิ่ม/รับเงินหลังแยกไหม
    const busyHere = data.items.some(i => i.orderId === mine.id && i.createdAt >= cut && !its.some(x => key(x) === key(i)))
      || (mine.payments || []).some(p => p.at >= cut);
    if (busyHere) { copyItems(fresh, mine, idMap); tables.add(oa.table); out.review.push(`โต๊ะ ${oa.table}: เครื่องเดิม${what} แต่ที่นี่มีการสั่ง/รับเงินเพิ่ม · บิลยังเปิดอยู่ ตรวจแล้วปิดเอง`); continue; }
    copyItems(fresh, mine, idMap);
    // จานเดิมของบิล: ใช้สถานะจากเครื่องเดิม (เช่น ยกเลิกก่อนจ่าย)
    for (const i of its) { const m = myItems.get(key(i)); if (m && m.orderId === mine.id) Object.assign(m, { status: i.status, qty: i.qty, price: i.price, doneAt: i.doneAt, cancelledAt: i.cancelledAt, cancelledBy: i.cancelledBy }); }
    const { id, createdAt, payments, ...close } = oa;
    Object.assign(mine, close, { payments: payments ? mapPays(payments, idMap) : undefined, merged: true });
    renum(mine);
    out.bills++; tables.add(oa.table);
  }
  out.tables = [...tables];
  log.push(out); if (log.length > 10) log.splice(0, log.length - 10);
  if (out.items || out.bills || out.pays || out.cancels || out.review.length) {
    const txt = `รวมออเดอร์จากเครื่องหลักเดิม: ${out.items} จาน · ${out.bills} บิล${out.pays ? ` · รับเงินบางส่วน ${out.pays} ครั้ง` : ''}${out.cancels ? ` · ยกเลิก ${out.cancels} จาน` : ''}${out.tables.length ? ` (โต๊ะ ${out.tables.join(', ')})` : ''}`;
    addEvent('merge', txt);
    healthEvent('merge', { items: out.items, bills: out.bills, review: out.review });
    lineAlert('takeover', `🔀 ${txt}${out.review.length ? '\n⚠ ต้องตรวจ:\n· ' + out.review.join('\n· ') : ''}`);
  }
  return out;
}

// เครื่องหลักที่เพิ่งกลับมา (เช่น เราเตอร์ดับ แจก IP ใหม่ให้ทุกเครื่อง) อาจติดต่อเครื่องที่รับงานแทนที่อยู่เดิมไม่ได้
// → ค้นหาในวง Wi-Fi ว่ามีเครื่องหลักของร้านเดียวกันที่ใหม่กว่า (epoch สูงกว่า) ไหม · เจอ → ลดตัวเองเป็นเครื่องสำรองของเครื่องนั้น
// ค้นตอนเปิดเครื่อง และทุก 90 วินาทีระหว่างที่ติดต่อเครื่องคู่ไม่ได้ (ติดต่อได้อยู่แล้ว peerTick ดูแลให้)
let rivalBusy = false, rivalAt = 0;
async function rivalTick() {
  if (role.role !== 'main' || !data.auth.admin || rivalBusy) return;
  if (rivalAt && (repl.peerRole && Date.now() - repl.peerSeen < 15000 || Date.now() - rivalAt < 90000)) return;
  rivalBusy = true; rivalAt = Date.now();
  try {
    const mine = new Set(myUrls());
    const list = await discover(shopTag(), j => j.role === 'main' && j.epoch > data.epoch);
    if (role.role !== 'main') return;
    const newer = list.filter(j => j.role === 'main' && j.epoch > data.epoch && !mine.has(j.url)).sort((a, b) => b.epoch - a.epoch)[0];
    if (newer) {
      console.log(`เจอเครื่องหลักที่ใหม่กว่าที่ ${newer.url} (รับงานแทนไปแล้ว) → เครื่องนี้เปลี่ยนเป็นเครื่องสำรอง`);
      await yieldTo(newer.url);
      return;
    }
    // จำที่อยู่เครื่องสำรองที่เจอไว้ (ให้หน้าจออื่นรู้จัก เผื่อเครื่องนี้ดับ)
    const sb = list.find(j => j.role === 'standby');
    if (sb && !repl.standbyIp) repl.standbyFound = sb.url;
  } catch {} finally { rivalBusy = false; }
}
setTimeout(rivalTick, 1500);
setInterval(rivalTick, 10000);

function noteBattery(q, req) {
  const gw = String(q?.get('gw') || '');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(gw) && /^(::1|127\.|::ffff:127\.)/.test(String(req.socket.remoteAddress || ''))) netHint = { gw, at: Date.now() };
  const pct = Number(q?.get('bat'));
  if (!q?.has('bat') || !(pct >= 0 && pct <= 100)) return;
  const ip = String(req.socket.remoteAddress || '');
  if (!/^(::1|127\.|::ffff:127\.)/.test(ip)) return;   // รับเฉพาะจากแอปในเครื่องนี้
  const chg = q.get('chg') === '1', prev = health.bat;
  health.bat = { pct, chg, at: Date.now() };
  const k = dayKey(Date.now()), d = (health.batDay[k] ||= { min: pct, max: pct });
  d.min = Math.min(d.min, pct); d.max = Math.max(d.max, pct);
  // แบตต่ำกว่า 20% และไม่ได้ชาร์จ → จดครั้งเดียวจนกว่าจะชาร์จ/แบตกลับมาเกิน 30%
  if (pct < 20 && !chg && !health.batLow) { health.batLow = true; healthEvent('battery', { pct }); }
  if (health.batLow && (chg || pct > 30)) health.batLow = false;
  if (prev && prev.chg && !chg && Date.now() - prev.at < 600000) healthEvent('unplug', { pct });   // ถอดสายชาร์จ
  healthDirty = true;
}
// สรุปสุขภาพระบบของช่วงวันขาย from–to
function healthReport(from, to) {
  const a = bizStart(from), z = bizStart(addDays(to, 1));
  const ev = health.events.filter(e => e.t >= a && e.t < z);
  const starts = ev.filter(e => e.k === 'start');
  const prn = {};
  for (let k = from; k <= to; k = addDays(k, 1)) for (const [id, c] of Object.entries(health.prints[k] || {})) {
    const x = prn[id] || (prn[id] = { ok: 0, fail: 0 }); x.ok += c.ok; x.fail += c.fail;
  }
  let bmin = null;
  for (let k = from; k <= to; k = addDays(k, 1)) if (health.batDay[k]) bmin = Math.min(bmin ?? 100, health.batDay[k].min);
  const firstStart = health.events.find(e => e.k === 'start')?.t || BOOT;
  return {
    from, to, since: firstStart,   // เริ่มเก็บข้อมูลเมื่อ (ก่อนหน้านี้ไม่มีบันทึก)
    now: {
      uptime: Date.now() - BOOT, role: role.role, bat: health.bat || null,
      standby: role.role === 'main' ? (repl.standbySeen ? { seen: repl.standbySeen, ip: repl.standbyIp } : null) : { lastSync: repl.lastSync, err: repl.syncErr || '' },
      printers: (data.settings.printers || []).map(p => ({ id: p.id, name: p.name, ip: p.ip || '', down: !!prnState[p.id]?.down,
        lastErr: prnState[p.id]?.lastErr || '', lastAt: prnState[p.id]?.lastAt || 0, cap: prnCapInfo(p) })),
      line: data.settings.line?.lastErr || data.settings.line?.alertErr || '',
    },
    starts: starts.length, downMin: starts.reduce((s, e) => s + (e.down || 0), 0),
    printers: prn, batMin: bmin,
    standbyLost: ev.filter(e => e.k === 'standby' && !e.ok).length,
    errors: ev.filter(e => e.k === 'error').length,
    events: ev.slice(-200).reverse(),
  };
}
function roleInfo() {
  return { role: role.role, shop: shopTag(), name: data.settings.shopName || '', epoch: data.epoch, rev: data.rev || 0, peer: peerUrl(), me: myUrls().slice(0, -2),
    nodes: data.settings.nodes || {}, lastSync: repl.lastSync, syncErr: repl.syncErr,
    // ที่อยู่เครื่องสำรองที่คัดลอกจากเครื่องนี้อยู่ (ไม่ต้องตั้งเอง) · หน้าจออื่นจำไว้ ใช้ขึ้นปุ่ม "ใช้เครื่องสำรอง" ตอนเครื่องนี้ดับ
    standby: role.role !== 'main' ? '' : repl.standbySeen && Date.now() - repl.standbySeen < 600000
      ? repl.standbyUrl || (/^\d+\.\d+\.\d+\.\d+$/.test(repl.standbyIp) && !/^127\./.test(repl.standbyIp) ? `http://${repl.standbyIp}:${PORT}` : '') || repl.standbyFound || ''
      : repl.standbyFound || '',
    standbySeen: repl.standbySeen, standbyIp: repl.standbyIp, peerRole: repl.peerRole, peerSeen: repl.peerSeen,
    // hasData = มีข้อมูลร้านแล้ว (เคยคัดลอก/ตั้งรหัส)
    finding: !!repl.finding,   // เครื่องสำรองกำลังค้นหาเครื่องหลักในวง Wi-Fi
    // รวมออเดอร์จากเครื่องหลักเดิมล่าสุด (2 ชม.) → หน้าจอขึ้นการ์ดแจ้งครั้งเดียว
    merge: (() => { const m = (data.mergeLog || []).at(-1); return m && Date.now() - m.at < 7200000 && (m.items || m.bills || m.pays || m.cancels || m.review.length) ? m : null; })(),
    conflict: repl.conflict, now: Date.now(), hasData: !!data.auth.admin, tz: new Date().getTimezoneOffset(), needPair: repl.needPair, app: !!process.env.EDPOS_APP, startupWarn,
    pairAsk: Date.now() - repl.pairAsk < 15000 ? repl.pairAskIp : '',
    openTables: data.orders.filter(o => o.status === 'open').length };
}

// สำรองข้อมูลวันละไฟล์ (เก็บย้อนหลัง 30 วัน)
function dailyBackup() {
  if (!fs.existsSync(DATA_FILE)) return;
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const f = path.join(BACKUP_DIR, `data-${today()}.json`);
  fs.copyFileSync(DATA_FILE, f);
  const files = fs.readdirSync(BACKUP_DIR).filter(n => n.startsWith('data-')).sort();
  while (files.length > 30) fs.unlinkSync(path.join(BACKUP_DIR, files.shift()));
}
setInterval(dailyBackup, 60 * 60 * 1000);

// ล้างบิลเก่า (เก็บบิลที่จ่ายแล้วไว้ 7 วันในไฟล์หลัก ที่เหลืออยู่ใน backup)
// ---------- สรุปยอดขาย ----------
// บิลละเอียดเก็บไว้ 7 วันเต็ม (ไฟล์ไม่โตจนแท็บเล็ตช้า) ก่อนลบจะย่อเป็นสรุปรายวันเก็บใน data.daily ไว้ตลอด
const KEEP_DAYS = 7;
// วันที่ตามปฏิทิน (ไม่เลื่อน) · ใช้ไล่วันในช่วงรายงาน
const ymdOf = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
// ตัดรอบวันขาย (หลังร้าน > ข้อมูลร้าน): ร้านเปิดเลยเที่ยงคืน ตั้งเช่น 5 = บิลก่อนตี 5 นับเป็นของวันก่อน
// ใช้กับยอดขาย สรุป LINE ประวัติการสั่ง เลขใบเสร็จ ให้ตรงกันทั้งระบบ · 0 = ตัดตอนเที่ยงคืน (เดิม)
const cutoffH = () => Math.min(8, Math.max(0, Math.round(Number(data.settings?.dayCutoff) || 0)));
const dayKey = t => ymdOf(new Date(+new Date(t) - cutoffH() * 3600000));
// เวลาเริ่มวันขายของวันที่ k (เช่น 2026-10-24 ตัดรอบตี 5 → 24 ต.ค. 05:00)
const bizStart = k => { const d = new Date(k + 'T00:00:00'); d.setHours(cutoffH()); return d.getTime(); };
// ลำดับชั่วโมงในวันขาย (ตัดรอบตี 5: 05:00 = 0 … 04:00 = 23)
const relH = h => (Number(h) - cutoffH() + 24) % 24;
const catOf = i => i.category || data.menu.find(m => m.id === i.menuId)?.category || 'อื่นๆ';

function emptyDay(date) {
  return { date, bills: 0, subtotal: 0, fee: 0, total: 0,
    byMethod: { cash: 0, transfer: 0, card: 0 }, billsByMethod: { cash: 0, transfer: 0, card: 0 },
    byHour: {}, items: {}, cats: {}, cancelled: { qty: 0, amount: 0 }, dishes: 0, voids: { bills: 0, amount: 0 }, staff: {},
    cook: emptyTimes(), sit: emptyTimes(), tables: {}, occ: {}, ta: { bills: 0, amount: 0 }, addons: {},
    billB: [0, 0, 0, 0, 0], billBAmt: [0, 0, 0, 0, 0], billsByHour: {}, kind: emptyKind() };
}
// ขนาดบิล: <100 · 100–199 · 200–499 · 500–999 · 1,000+ บาท
const BILL_B = [100, 200, 500, 1000];
// ประเภทการขาย (รายจาน): ทานที่ร้าน / กลับบ้าน / กลับต่างประเทศ · thai = จานที่สั่งราคาคนไทย (ซ้อนกับประเภทอื่นได้)
const emptyKind = () => ({ dine: { qty: 0, amount: 0 }, ta: { qty: 0, amount: 0 }, abroad: { qty: 0, amount: 0 }, thai: { qty: 0, amount: 0 } });
function addKind(day, k, qty, amt) {
  if (!day.kind) day.kind = emptyKind();
  const x = day.kind[k]; x.qty += qty; x.amount = r2(x.amount + amt);
}
// ---------- โต๊ะ: ยอด/เวลานั่งรายโต๊ะ · occ = นาทีที่มีโต๊ะนั่งอยู่ในแต่ละชั่วโมง (รวมทุกโต๊ะ) ----------
function addTable(day, o, subtotal) {
  if (String(o.table).startsWith('TA')) {
    if (!day.ta) day.ta = { bills: 0, amount: 0 };
    day.ta.bills++; day.ta.amount = r2(day.ta.amount + subtotal); return;
  }
  if (!day.tables) day.tables = {};
  const t = day.tables[o.table] || (day.tables[o.table] = { bills: 0, amount: 0, n: 0, sum: 0 });
  t.bills++; t.amount = r2(t.amount + subtotal);
  const min = o.createdAt && o.paidAt ? (o.paidAt - o.createdAt) / 60000 : -1;
  if (!(min >= 0) || min > TIME_MAX.sit) return;
  t.n++; t.sum = r2(t.sum + min);
  if (!day.occ) day.occ = {};
  // แบ่งเวลานั่งลงแต่ละชั่วโมง เช่น 18:40–19:30 → 18 = 20 นาที, 19 = 30 นาที
  for (let a = o.createdAt; a < o.paidAt;) {
    const d = new Date(a), next = new Date(d); next.setMinutes(60, 0, 0);
    const b = Math.min(o.paidAt, next.getTime()), h = d.getHours();
    day.occ[h] = r2((day.occ[h] || 0) + (b - a) / 60000); a = b;
  }
}
// ---------- ตัวเลือกที่บวกราคา (เช่น ไข่ดาว เพิ่มกุ้ง): นับจากกลุ่มที่มีตัวเลือกบวกราคา (ไม่นับตารางราคา/เตือนครัว) ----------
function addAddons(day, i) {
  const m = data.menu.find(x => x.id === i.menuId), picked = i.opts || [];
  if (!m || !picked.length) return;
  for (const g of groupsOf(m)) {
    if (g.alert || m.grid?.groups?.includes(g.name) || !g.choices.some(c => c.add > 0 || c.addTh > 0)) continue;
    for (const c of g.choices) if (picked.includes(c.name)) {
      if (!day.addons) day.addons = {};
      const a = day.addons[c.name] || (day.addons[c.name] = { qty: 0, amount: 0 });
      a.qty += i.qty; a.amount = r2(a.amount + addOf(c, !!i.thai) * i.qty);
    }
  }
}
// ---------- เวลา: ครัวทำนานแค่ไหน (cook) · ลูกค้านั่งนานแค่ไหน (sit) ----------
// เก็บเป็นนาที: n = จำนวน · sum = รวมนาที · b = จำนวนในแต่ละช่วงเวลา (TIME_B) · byHour = แยกตามชั่วโมงที่เริ่ม
// cook.items = แยกตามเมนู {name: {n, sum, max}}
const TIME_B = { cook: [10, 15, 20, 30], sit: [30, 60, 90, 120] };   // ช่วง: <10, 10–15, 15–20, 20–30, 30+ นาที
const TIME_MAX = { cook: 120, sit: 360 };   // นานเกินนี้ = ลืมกดเสร็จ/ลืมปิดโต๊ะ ไม่นับ
function emptyTimes() { return { n: 0, sum: 0, b: [0, 0, 0, 0, 0], byHour: {}, items: {} }; }
function addTime(day, kind, from, to, name) {
  if (!from || !to) return;
  const min = (to - from) / 60000;
  if (!(min >= 0) || min > TIME_MAX[kind]) return;
  const t = day[kind] || (day[kind] = emptyTimes());
  t.n++; t.sum = r2(t.sum + min);
  t.b[TIME_B[kind].filter(x => min >= x).length]++;
  const h = new Date(from).getHours(), hr = t.byHour[h] || (t.byHour[h] = { n: 0, sum: 0 });
  hr.n++; hr.sum = r2(hr.sum + min);
  if (name) { const it = t.items[name] || (t.items[name] = { n: 0, sum: 0, max: 0 }); it.n++; it.sum = r2(it.sum + min); it.max = Math.max(it.max, r2(min)); }
}
// รวมเวลาของหลายวัน (สรุปรายวันรุ่นเก่าไม่มี cook/sit → ข้าม)
function mergeTimes(into, t) {
  if (!t) return;
  into.n += t.n; into.sum = r2(into.sum + t.sum);
  t.b.forEach((v, i) => (into.b[i] += v));
  for (const h in t.byHour) { const a = into.byHour[h] || (into.byHour[h] = { n: 0, sum: 0 }); a.n += t.byHour[h].n; a.sum = r2(a.sum + t.byHour[h].sum); }
  for (const k in t.items || {}) {
    const a = into.items[k] || (into.items[k] = { n: 0, sum: 0, max: 0 }), x = t.items[k];
    a.n += x.n; a.sum = r2(a.sum + x.sum); a.max = Math.max(a.max, x.max);
  }
}
const avgMin = t => (t?.n ? Math.round(t.sum / t.n) : null);
// ยอดรายพนักงาน (เฉพาะบิลที่บันทึกชื่อไว้ · บิลก่อนมีระบบพนักงานรายคนไม่มีชื่อ)
// dishes = จานที่สั่ง · cancels = จานที่ยกเลิก · voids = โต๊ะที่ยกเลิกทั้งโต๊ะ · bills = ครั้งที่รับเงิน
function staffRow(day, name) {
  if (!day.staff) day.staff = {};
  return day.staff[name] || (day.staff[name] = { name, dishes: 0, amount: 0, cancels: 0, cancelAmt: 0, voids: 0, voidAmt: 0, bills: 0, billAmt: 0 });
}
// บิลที่ยกเลิกทั้งโต๊ะ: ไม่นับเป็นยอดขาย แต่นับจำนวนโต๊ะและมูลค่าที่ยกเลิกไว้ดู
function addVoid(day, its, o = {}) {
  if (!day.voids) day.voids = { bills: 0, amount: 0 };
  day.voids.bills++;
  let tot = 0;
  for (const i of its) {
    const amt = r2(i.price * i.qty);
    day.voids.amount = r2(day.voids.amount + amt);
    day.cancelled.qty += i.qty; day.cancelled.amount = r2(day.cancelled.amount + amt);
    if (i.by) { const r = staffRow(day, i.by); r.dishes += i.qty; r.amount = r2(r.amount + amt); }
    // จานที่ยกเลิกทีละจานไปก่อนแล้ว = การยกเลิกของคนนั้น · ที่เหลือ = ยกเลิกพร้อมทั้งโต๊ะ
    if (i.cancelledBy) { const r = staffRow(day, i.cancelledBy); r.cancels += i.qty; r.cancelAmt = r2(r.cancelAmt + amt); }
    else tot = r2(tot + amt);
  }
  if (o.voidedBy && its.length) { const r = staffRow(day, o.voidedBy); r.voids++; r.voidAmt = r2(r.voidAmt + tot); }
}
// รวมบิลที่จ่ายแล้วเข้าสรุปของวัน
function addBill(day, o, its) {
  const subtotal = o.subtotal ?? o.total ?? 0;
  day.subtotal = r2(day.subtotal + subtotal); day.fee = r2(day.fee + (o.fee || 0));
  day.total = r2(day.total + (o.total ?? subtotal));
  // แยกจ่าย: แต่ละครั้งที่จ่ายนับเป็นหนึ่งบิล ตามวิธีชำระของครั้งนั้น
  const parts = o.payments?.length ? o.payments.map(p => ({ m: p.method, amt: p.amount, tot: p.total, at: p.at, by: p.by }))
    : [{ m: o.payMethod, amt: subtotal, tot: o.total ?? subtotal, at: o.paidAt, by: o.paidBy }];
  for (const p of parts) {
    if (p.by) { const r = staffRow(day, p.by); r.bills++; r.billAmt = r2(r.billAmt + p.amt); }
    const m = p.m in day.byMethod ? p.m : 'cash';
    day.bills++; day.byMethod[m] = r2(day.byMethod[m] + p.tot); day.billsByMethod[m]++;
    const h = new Date(p.at).getHours();
    day.byHour[h] = r2((day.byHour[h] || 0) + p.amt);
    if (!day.billsByHour) day.billsByHour = {};
    day.billsByHour[h] = (day.billsByHour[h] || 0) + 1;
    if (!day.billB) { day.billB = [0, 0, 0, 0, 0]; day.billBAmt = [0, 0, 0, 0, 0]; }
    const bi = BILL_B.filter(x => p.amt >= x).length;
    day.billB[bi]++; day.billBAmt[bi] = r2(day.billBAmt[bi] + p.amt);
  }
  // ลูกค้านั่งนานแค่ไหน: เปิดโต๊ะ → จ่ายครบ (ไม่นับกลับบ้าน TA)
  if (!String(o.table).startsWith('TA')) addTime(day, 'sit', o.createdAt, o.paidAt);
  addTable(day, o, subtotal);
  for (const i of its) {
    const amt = r2(i.price * i.qty);
    if (i.by) { const r = staffRow(day, i.by); r.dishes += i.qty; r.amount = r2(r.amount + amt); }
    if (i.status === 'cancelled') {
      day.cancelled.qty += i.qty; day.cancelled.amount = r2(day.cancelled.amount + amt);
      if (i.cancelledBy) { const r = staffRow(day, i.cancelledBy); r.cancels += i.qty; r.cancelAmt = r2(r.cancelAmt + amt); }
      continue;
    }
    const it = day.items[i.name] || (day.items[i.name] = { name: i.name, category: catOf(i), qty: 0, amount: 0, opts: {} });
    it.qty += i.qty; it.amount = r2(it.amount + amt);
    if (i.option) it.opts[i.option] = (it.opts[i.option] || 0) + i.qty;
    day.cats[it.category] = r2((day.cats[it.category] || 0) + amt);
    day.dishes += i.qty;
    // ครัวทำนานแค่ไหน: สั่ง → จอครัวกดเสร็จ (เฉพาะจานที่ขึ้นจอครัว)
    if (i.status === 'done' && onScreen(i)) addTime(day, 'cook', i.createdAt, i.doneAt, i.name);
    addAddons(day, i);
    addKind(day, i.abroad ? 'abroad' : i.takeaway ? 'ta' : 'dine', i.qty, amt);
    if (i.thai) addKind(day, 'thai', i.qty, amt);
  }
}
function summarizeLive(date) {
  const day = emptyDay(date);
  for (const o of data.orders) if (o.status === 'paid' && dayKey(o.paidAt) === date)
    addBill(day, o, data.items.filter(i => i.orderId === o.id));
  for (const o of data.orders) if (o.status === 'void' && dayKey(o.voidedAt) === date)
    addVoid(day, data.items.filter(i => i.orderId === o.id), o);
  return day;
}

const itemLabelSrv = i => i.name + (i.option ? ' ' + i.option : '');
function prune() {
  const keepFrom = new Date(bizStart(addDays(dayKey(Date.now()), -KEEP_DAYS)));
  const old = data.orders.filter(o => (o.status === 'paid' && o.paidAt < keepFrom.getTime())
    || (o.status === 'void' && o.voidedAt < keepFrom.getTime()));
  if (!old.length) return;
  if (!data.daily) data.daily = {};
  for (const o of old) {
    const k = dayKey(o.status === 'void' ? o.voidedAt : o.paidAt);
    const day = data.daily[k] || (data.daily[k] = emptyDay(k));
    const its = data.items.filter(i => i.orderId === o.id);
    if (o.status === 'void') addVoid(day, its, o); else addBill(day, o, its);
  }
  const ids = new Set(old.map(o => o.id));
  data.orders = data.orders.filter(o => !ids.has(o.id));
  data.items = data.items.filter(i => !ids.has(i.orderId));
}

// สรุปของวันเดียว: บิลละเอียด (7 วันล่าสุด) หรือสรุปรายวันที่ย่อเก็บไว้
function dayOf(k) {
  const live = summarizeLive(k);
  return live.bills || live.voids.bills ? live : (data.daily?.[k] || emptyDay(k));
}
const addDays = (k, n) => { const d = new Date(k + 'T00:00:00'); d.setDate(d.getDate() + n); return ymdOf(d); };
// เทียบช่วงก่อนหน้า: ดูวันเดียว = วันเดียวกันของสัปดาห์ก่อน · หลายวัน = ช่วงยาวเท่ากันก่อนหน้า
// ช่วงที่จบวันนี้ (ร้านยังไม่ปิด) → วันสุดท้ายของช่วงก่อนนับยอดถึงชั่วโมงเดียวกันเท่านั้น จะได้เทียบกันได้จริง
function prevPeriod(from, n, to) {
  const pf = n === 1 ? addDays(from, -7) : addDays(from, -n), pt = n === 1 ? pf : addDays(from, -1);
  const cut = to === dayKey(Date.now()) ? new Date().getHours() : null;
  const out = { from: pf, to: pt, subtotal: 0, bills: 0, dishes: 0, partial: cut, cook: emptyTimes(), sit: emptyTimes(), items: {}, cats: {}, byHour: {} };
  for (let k = pf; k <= pt; k = addDays(k, 1)) {
    const d = dayOf(k), last = k === pt;
    out.subtotal = r2(out.subtotal + (last && cut != null
      ? Object.entries(d.byHour).reduce((s, [h, v]) => s + (relH(h) <= relH(cut) ? v : 0), 0) : d.subtotal));
    out.bills += d.bills; out.dishes += d.dishes;
    mergeTimes(out.cook, d.cook); mergeTimes(out.sit, d.sit);
    for (const n in d.items) { const a = out.items[n] || (out.items[n] = { qty: 0, amount: 0 }); a.qty += d.items[n].qty; a.amount = r2(a.amount + d.items[n].amount); }
    for (const c in d.cats) out.cats[c] = r2((out.cats[c] || 0) + d.cats[c]);
    for (const h in d.byHour) out.byHour[h] = r2((out.byHour[h] || 0) + d.byHour[h]);
  }
  out.cook = { n: out.cook.n, avg: avgMin(out.cook) }; out.sit = { n: out.sit.n, avg: avgMin(out.sit) };
  return out;
}

// รวมหลายวันเป็นรายงานเดียว
function buildReport(from, to) {
  const days = [];
  for (let d = new Date(from + 'T00:00:00'); ymdOf(d) <= to; d.setDate(d.getDate() + 1)) {
    days.push(dayOf(ymdOf(d)));
    if (days.length > 400) break;
  }
  // ตารางวันในสัปดาห์ × ชั่วโมง (ยอดรวม และจำนวนวันของแต่ละวันในสัปดาห์ เอาไว้หาค่าเฉลี่ย) · ดูตั้งแต่ 7 วันขึ้นไป
  const heat = days.length >= 7 ? { sums: Array.from({ length: 7 }, () => ({})), days: Array(7).fill(0) } : null;
  if (heat) for (const d of days) {
    const w = new Date(d.date + 'T00:00:00').getDay(); heat.days[w]++;
    for (const h in d.byHour) heat.sums[w][h] = r2((heat.sums[w][h] || 0) + d.byHour[h]);
  }
  const sum = emptyDay(`${from}..${to}`);
  for (const d of days) {
    for (const f of ['bills', 'dishes']) sum[f] += d[f];
    for (const f of ['subtotal', 'fee', 'total']) sum[f] = r2(sum[f] + d[f]);
    for (const m in d.byMethod) { sum.byMethod[m] = r2(sum.byMethod[m] + d.byMethod[m]); sum.billsByMethod[m] += d.billsByMethod[m]; }
    for (const h in d.byHour) sum.byHour[h] = r2((sum.byHour[h] || 0) + d.byHour[h]);
    for (const c in d.cats) sum.cats[c] = r2((sum.cats[c] || 0) + d.cats[c]);
    sum.cancelled.qty += d.cancelled.qty; sum.cancelled.amount = r2(sum.cancelled.amount + d.cancelled.amount);
    sum.voids.bills += d.voids?.bills || 0; sum.voids.amount = r2(sum.voids.amount + (d.voids?.amount || 0));
    mergeTimes(sum.cook, d.cook); mergeTimes(sum.sit, d.sit);
    for (const t in d.tables || {}) {
      const a = sum.tables[t] || (sum.tables[t] = { bills: 0, amount: 0, n: 0, sum: 0 }), x = d.tables[t];
      a.bills += x.bills; a.amount = r2(a.amount + x.amount); a.n += x.n; a.sum = r2(a.sum + x.sum);
    }
    for (const h in d.occ || {}) sum.occ[h] = r2((sum.occ[h] || 0) + d.occ[h]);
    if (d.ta) { sum.ta.bills += d.ta.bills; sum.ta.amount = r2(sum.ta.amount + d.ta.amount); }
    for (const n in d.addons || {}) { const a = sum.addons[n] || (sum.addons[n] = { qty: 0, amount: 0 }); a.qty += d.addons[n].qty; a.amount = r2(a.amount + d.addons[n].amount); }
    (d.billB || []).forEach((v, i) => { sum.billB[i] += v; sum.billBAmt[i] = r2(sum.billBAmt[i] + d.billBAmt[i]); });
    for (const h in d.billsByHour || {}) sum.billsByHour[h] = (sum.billsByHour[h] || 0) + d.billsByHour[h];
    for (const k in d.kind || {}) { sum.kind[k].qty += d.kind[k].qty; sum.kind[k].amount = r2(sum.kind[k].amount + d.kind[k].amount); }
    for (const n in d.staff || {}) {
      const a = d.staff[n], s = staffRow(sum, n);
      for (const f of ['dishes', 'cancels', 'voids', 'bills']) s[f] += a[f] || 0;
      for (const f of ['amount', 'cancelAmt', 'voidAmt', 'billAmt']) s[f] = r2(s[f] + (a[f] || 0));
    }
    for (const n in d.items) {
      const a = d.items[n], s = sum.items[n] || (sum.items[n] = { name: n, category: a.category, qty: 0, amount: 0, opts: {} });
      s.qty += a.qty; s.amount = r2(s.amount + a.amount);
      for (const o in a.opts) s.opts[o] = (s.opts[o] || 0) + a.opts[o];
    }
  }
  // บิลรายตัว (มีเฉพาะช่วง 7 วันล่าสุด)
  const bills = data.orders.filter(o => o.status === 'paid' && dayKey(o.paidAt) >= from && dayKey(o.paidAt) <= to)
    .sort((a, b) => b.paidAt - a.paidAt)
    .flatMap(o => {
      const its = data.items.filter(i => i.orderId === o.id && i.status !== 'cancelled');
      if (o.payments?.length) return o.payments.map(p => ({ id: o.id, payNo: p.no, receiptNo: p.receiptNo, table: o.table,
        paidAt: p.at, method: p.method, subtotal: p.amount, fee: p.fee, total: p.total, split: `${p.no}/${o.payments.length}`,
        items: p.lines ? p.lines.reduce((n, l) => n + l.qty, 0) : null })).reverse();
      return [{ id: o.id, receiptNo: o.receiptNo, table: o.table, paidAt: o.paidAt, method: o.payMethod,
        subtotal: o.subtotal ?? o.total, fee: o.fee || 0, total: o.total, items: its.reduce((n, i) => n + i.qty, 0) }];
    });
  const detailFrom = new Date(bizStart(addDays(dayKey(Date.now()), -KEEP_DAYS)));
  return {
    from, to, summary: { ...sum, items: undefined, items_list: Object.values(sum.items), staff: undefined, staff_list: Object.values(sum.staff) },
    // จานที่ยกเลิกทีละจาน (ไม่นับโต๊ะที่ยกเลิกทั้งโต๊ะ) · มีเฉพาะ 7 วันล่าสุด
    cancels: data.items.filter(i => i.status === 'cancelled' && i.cancelledAt && dayKey(i.cancelledAt) >= from && dayKey(i.cancelledAt) <= to
        && data.orders.find(o => o.id === i.orderId)?.status !== 'void')
      .sort((a, b) => b.cancelledAt - a.cancelledAt)
      .map(i => ({ at: i.cancelledAt, table: data.orders.find(o => o.id === i.orderId)?.table || '', name: itemLabelSrv(i), qty: i.qty,
        amount: r2(i.price * i.qty), by: i.cancelledBy || '', cooking: !!i.kdsCancel })),
    // รายวัน: ใช้ทั้งกราฟและตารางรายวัน · kindOk = วันนี้เก็บประเภทการขายแล้ว (สรุปรายวันรุ่นเก่าไม่มี)
    days: days.map(d => ({ date: d.date, bills: d.bills, subtotal: d.subtotal, total: d.total, fee: d.fee, dishes: d.dishes,
      byMethod: d.byMethod, cancelled: d.cancelled.amount, voids: d.voids?.bills || 0, byHour: d.byHour,
      wk: dayOf(addDays(d.date, -7)).subtotal })),   // wk = ยอดวันเดียวกันของสัปดาห์ก่อน
    prev: prevPeriod(from, days.length, to), heat,
    bills, billsComplete: from >= dayKey(detailFrom),
    // โต๊ะที่ยกเลิกทั้งโต๊ะ (รายตัว มีเฉพาะ 7 วันล่าสุด)
    voids: data.orders.filter(o => o.status === 'void' && dayKey(o.voidedAt) >= from && dayKey(o.voidedAt) <= to)
      .sort((a, b) => b.voidedAt - a.voidedAt)
      .map(o => { const its = data.items.filter(i => i.orderId === o.id);
        return { id: o.id, table: o.table, at: o.voidedAt, reason: o.voidReason || '', by: o.voidedBy || '', approvedBy: o.approvedBy || '',
          items: its.reduce((n, i) => n + i.qty, 0), amount: r2(its.reduce((s, i) => s + i.price * i.qty, 0)) }; }),
    open: data.orders.filter(o => o.status === 'open').map(o => ({ table: o.table,
      amount: r2(data.items.filter(i => i.orderId === o.id && i.status !== 'cancelled').reduce((s, i) => s + i.price * i.qty, 0)
        - (o.payments || []).reduce((s, p) => s + p.amount, 0)) })),
  };
}

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const newId = p => p + (data.seq++);

// ---------- แจ้งทุกหน้าจอแบบเรียลไทม์ (Server-Sent Events) ----------
const clients = new Set();
function broadcast() {
  for (const res of clients) res.write(`data: changed\n\n`);
}
// ชีพจรทุก 20 วินาที: หน้าเว็บใช้ดูว่าสายยังเชื่อมอยู่ (เงียบเกิน 45 วินาที → ต่อใหม่เอง)
// เป็น event ชื่อ ping จึงไม่ไปเรียกโหลดข้อมูลใหม่ (หน้าเว็บรุ่นเก่าไม่สนใจ event นี้)
setInterval(() => { for (const res of clients) res.write(`event: ping\ndata: ${data.rev || 0}\n\n`); }, 20000);

// ================= สรุปยอดส่งเข้า LINE (LINE Official Account · Messaging API) =================
// settings.line = {on, token, to, time:'23:00', lastSent:'2026-10-24', lastErr}
// to ว่าง = ส่งถึงทุกคนที่เพิ่ม LINE OA ของร้านเป็นเพื่อน (broadcast) · ใส่ User ID / Group ID = ส่งถึงคนหรือกลุ่มนั้น
const TH_DAY = ['อาทิตย์', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์'];
const TH_MON = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
const PAY_TH = { cash: 'เงินสด', transfer: 'โอน/พร้อมเพย์', card: 'บัตร' };
const LINE_ID = /^[UCR][0-9a-f]{32}$/;
const LINE_ALERTS = ['printer', 'standby', 'takeover', 'void'];
// test-1.73: เลือกส่วนที่ใส่ในสรุป LINE ได้ (เช่น ส่งเฉพาะวัตถุดิบ) · ไม่ระบุ = ค่าเริ่มต้น (ข้อความเหมือนเดิม)
//  sales ยอดขาย/บิล/เทียบ · pay ช่องทางชำระ · hour ช่วงขายดี · top ขายดี · counts จำนวนที่ขาย · ing วัตถุดิบที่ใช้+ต้นทุน
//  time เวลาครัว/นั่ง · cancel ยกเลิก · open โต๊ะที่ยังเปิด · forecast พยากรณ์+เตรียมของ · fcing เฉพาะวัตถุดิบที่ต้องเตรียมพรุ่งนี้ · ai บทวิเคราะห์ AI
const LINE_PARTS = { sales: true, pay: true, hour: true, top: true, counts: true, ing: false, time: true, cancel: true, open: true, forecast: true, fcing: false, ai: true };
let linePartsOvr = null;   // ตัวอย่างข้อความในหลังร้าน (ยังไม่บันทึก)
function LP(k) {
  const L = data.settings.line || {}, p = linePartsOvr || L.parts || {};
  if (k === 'forecast' && !linePartsOvr && L.forecast === false) return false;
  return p[k] === undefined ? LINE_PARTS[k] : !!p[k];
}
const cleanParts = (src, old) => Object.fromEntries(Object.keys(LINE_PARTS).map(k => [k, src?.[k] === undefined ? (old?.[k] === undefined ? LINE_PARTS[k] : !!old[k]) : !!src[k]]));
function cleanLine(l, old = {}) {
  const to = String(l.to || '').trim();
  if (to && !LINE_ID.test(to)) throw new Error('User ID / Group ID ไม่ถูกต้อง (ขึ้นต้นด้วย U หรือ C ตามด้วยตัวอักษร 32 ตัว) หรือเว้นว่างไว้');
  return { on: !!l.on, to, time: /^([01]\d|2[0-3]):[0-5]\d$/.test(l.time) ? l.time : '23:00',
    // ช่องโทเค็นว่าง = ใช้ของเดิม (หน้าเว็บไม่เคยได้เห็นโทเค็น) · null = ลบ
    token: l.token === null ? '' : String(l.token || '').trim().slice(0, 600) || old.token || '',
    // แจ้งเตือนทันที (ไม่ระบุ = เปิด)
    alerts: Object.fromEntries(LINE_ALERTS.map(k => [k, (l.alerts || old.alerts || {})[k] !== false])),
    // สรุปรายสัปดาห์ (จ.–อา. ส่งคืนวันอาทิตย์) / รายเดือน (ส่งคืนวันสุดท้ายของเดือน) ตามเวลาส่งเดียวกัน
    // เพิ่งเปิด → จำว่าส่งช่วงที่จบไปแล้วแล้ว จะได้ไม่ส่งของเก่าทันที (กด "ส่งทดสอบ" ดูได้)
    weekly: !!l.weekly, monthly: !!l.monthly,
    // พยากรณ์พรุ่งนี้ + เตรียมของ (ท้ายสรุปรายวัน) / 7 วันถัดไป (ท้ายสรุปรายสัปดาห์) · ไม่ระบุ = ใช้ค่าเดิม (เริ่มต้นเปิด)
    forecast: l.parts?.forecast !== undefined ? !!l.parts.forecast : l.forecast === undefined ? old.forecast !== false : !!l.forecast,
    parts: cleanParts({ ...(l.parts || {}), ...(l.forecast !== undefined && l.parts?.forecast === undefined ? { forecast: !!l.forecast } : {}) }, old.parts || (old.forecast === false ? { forecast: false } : null)),
    counts: Array.isArray(l.counts) ? cleanCounts(l.counts) : old.counts,
    lastWeek: l.weekly && !old.weekly ? lastPeriod('week').to : old.lastWeek || '',
    lastMonth: l.monthly && !old.monthly ? lastPeriod('month').to : old.lastMonth || '',
    style: l.style === 'card' || l.style === 'text' ? l.style : old.style === 'card' ? 'card' : 'text',   // test-1.74: แบบตัวหนังสือ / การ์ด
    // test-1.75: รอบส่งเพิ่ม (รายวัน) เช่น 16:00 เฉพาะวัตถุดิบ · [{id, on, time, parts, lastSent}] ไม่เกิน 5 รอบ
    // เพิ่ง/เปิดรอบใหม่หลังเวลาส่งของวันนี้ → นับว่าส่งวันนี้แล้ว (ไม่ส่งทันที กด "ส่งทดสอบ" ดูได้)
    rounds: Array.isArray(l.rounds) ? l.rounds.slice(0, 5).map((r, i) => {
      const o = (old.rounds || []).find(x => x.id === r.id) || {}, time = /^([01]\d|2[0-3]):[0-5]\d$/.test(r.time) ? r.time : '16:00', on = !!r.on;
      // เปิดใหม่ / เปลี่ยนเวลา: เวลาผ่านไปแล้ว = นับว่าส่งวันนี้แล้ว · ยังไม่ถึง = ส่งวันนี้ตามเวลาใหม่
      const changed = on && (!o.on || o.time !== time);
      return { id: /^r\w{1,20}$/.test(r.id) ? r.id : 'r' + Date.now().toString(36) + i, on, time, parts: cleanParts(r.parts || {}, LINE_PARTS),
        lastSent: changed ? (lineTimePassed(new Date(), time) ? dayKey(Date.now()) : '') : o.lastSent || '' };
    }) : old.rounds || [],
    lastSent: old.lastSent || '', lastErr: old.lastErr || '', alertErr: old.alertErr || '' };
}
// ---------- นับจำนวนที่ขาย (เช่น กุ้งแม่น้ำ ปู หมึก) ใส่ในสรุป LINE ทุกแบบ ----------
// counts = [{name, menus: [menuId], opts: [ชื่อตัวเลือก]}] · จานนับเข้ารายการถ้าเป็นเมนูที่เลือก หรือสั่งตัวเลือกที่เลือก (เช่น เนื้อสัตว์: หมึก)
// ยังไม่เคยตั้ง → รายการเริ่มต้นจากชื่อเมนู (เจ้าของร้านแก้ได้ที่ หลังร้าน > สรุปยอดเข้า LINE)
const COUNT_DEFAULT = ['กุ้งแม่น้ำ', 'เนื้อปู', 'ปู', 'ปลาทอด', 'ปลาเผา', 'หมึก', 'ข้าวเหนียวมะม่วง', 'น้ำมะม่วง'];
function defaultCounts() {
  const choices = new Set(data.menu.flatMap(m => groupsOf(m).filter(g => !g.alert).flatMap(g => g.choices.map(c => c.name))));
  return COUNT_DEFAULT.map(name => ({ name,
    menus: data.menu.filter(m => m.name.includes(name) && !(name === 'ปู' && m.name.includes('เนื้อปู'))).map(m => m.id),
    opts: choices.has(name) ? [name] : [] }));
}
const lineCountsOf = () => (Array.isArray(data.settings.line?.counts) ? data.settings.line.counts : defaultCounts());
function cleanCounts(arr) {
  return arr.slice(0, 20).map(c => ({ name: String(c.name || '').trim().slice(0, 30),
    menus: [...new Set((Array.isArray(c.menus) ? c.menus : []).filter(id => data.menu.some(m => m.id === id)))],
    opts: [...new Set((Array.isArray(c.opts) ? c.opts : []).map(x => String(x).trim()).filter(Boolean))].slice(0, 20) })).filter(c => c.name);
}
// นับจากสรุปรายวัน (บิลที่ปิดแล้ว ตรงกับยอดขาย) · ตัวเลือกดูจากข้อความตัวเลือกของจาน ("ทะเล เผ็ดน้อย")
function countSold(from, to, day = dayOf) {
  const list = lineCountsOf().filter(c => c.menus.length || c.opts.length);
  const out = list.map(c => ({ name: c.name, qty: 0, by: {} }));
  for (let k = from; k <= to; k = addDays(k, 1)) {
    const d = day(k);
    list.forEach((c, i) => {
      const names = new Set(c.menus.map(id => data.menu.find(m => m.id === id)?.name).filter(Boolean));
      for (const [n, it] of Object.entries(d.items)) {
        let q = 0;
        if (names.has(n)) {
          q = it.qty;
          const g = soloGroup(n);   // เบียร์: แยกขวดเล็ก/ขวดใหญ่
          if (g && Object.keys(it.opts || {}).length) {
            let rest = it.qty;
            for (const [o, oq] of Object.entries(it.opts)) { const k = n + ' ' + soloLabel(g, o); out[i].by[k] = (out[i].by[k] || 0) + oq; rest -= oq; }
            if (rest > 0) out[i].by[n] = (out[i].by[n] || 0) + rest;
            out[i].qty += q; out[i].sized = true; continue;
          }
        }
        else if (c.opts.length) for (const [o, oq] of Object.entries(it.opts || {})) if (o.split(' ').some(x => c.opts.includes(x))) q += oq;
        if (q) { out[i].qty += q; out[i].by[n] = (out[i].by[n] || 0) + q; }
      }
    });
  }
  return out;
}
// เมนูที่มีกลุ่มตัวเลือกกลุ่มเดียว (เช่น เบียร์ ขวด: เล็ก/ใหญ่) → แยกตามตัวเลือก ชื่ออ่านง่าย "ขวดเล็ก"
function soloGroup(name) { const m = data.menu.find(x => x.name === name), gs = m ? groupsOf(m).filter(g => !g.alert) : []; return gs.length === 1 ? gs[0] : null; }
const soloLabel = (g, o) => g.name + (/^[ก-๙]/.test(o) ? '' : ' ') + o;
// "ช้าง × 5 (ขวดเล็ก 3 · ขวดใหญ่ 2)"
// test-1.75: ชนิด (ขวดเล็ก/ขวดใหญ่) แยกเป็นบรรทัดย่อยใต้ชื่อ · [[ป้าย, จำนวน]]
function sizeRows(it) {
  const g = soloGroup(it.name), e = Object.entries(it.opts || {}).sort((a, b) => b[1] - a[1]);
  if (!g || !e.length) return [];
  const rest = it.qty - e.reduce((a, x) => a + x[1], 0);
  return [...e.map(([o, q]) => [soloLabel(g, o), q]), ...(rest > 0 ? [['ไม่ระบุ', rest]] : [])];
}
const sizeLines = it => sizeRows(it).map(([l, q]) => `   · ${l} ${q}`);
function sizeTxt(it) {
  const g = soloGroup(it.name), e = Object.entries(it.opts || {}).sort((a, b) => b[1] - a[1]);
  return g && e.length ? ` (${e.map(([o, q]) => `${soloLabel(g, o)} ${q}`).join(' · ')})` : '';
}
// บรรทัดในข้อความ LINE: • กุ้งแม่น้ำ 12 ที่ (เผา 5 · นึ่ง 4 · ทอดกระเทียม 3)
function countLines(from, to) {
  const rows = countSold(from, to);
  if (!rows.length) return [];
  return ['📋 จำนวนที่ขาย', ...rows.map(r => {
    const by = Object.entries(r.by).sort((a, b) => b[1] - a[1]);
    const short = n => n.replace(r.name, '').trim() || n;   // "กุ้งแม่น้ำเผา" → "เผา"
    if (r.sized) return [`• ${r.name} ${r.qty}`, ...by.slice(0, 8).map(([n, q]) => `   · ${short(n)} ${q}`)].join('\n');   // เบียร์: ขวดเล็ก/ขวดใหญ่ แยกบรรทัด
    const detail = by.length > 1 ? ` (${by.slice(0, 6).map(([n, q]) => `${short(n)} ${q}`).join(' · ')}${by.length > 6 ? ' …' : ''})` : '';
    return `• ${r.name} ${r.qty} ที่${detail}`;
  })];
}

// ================= พยากรณ์ยอดขาย (พรุ่งนี้ / 7 วันข้างหน้า) =================
// คิดจากข้อมูลร้านเอง: วันเดียวกันของสัปดาห์ย้อนหลังสูงสุด 8 สัปดาห์ (สัปดาห์ล่าสุดน้ำหนักมากสุด ลดลงทีละ 20%)
// × แนวโน้มช่วงหลัง (ยอดเฉลี่ย 2 สัปดาห์ล่าสุด เทียบ 4 สัปดาห์ก่อนหน้า · ใช้ครึ่งเดียวและไม่เกิน ±15–20% กันแกว่ง)
// asOf = วันขายแรกที่ "ยังไม่จบ" → ใช้แค่วันก่อนหน้านั้น · วันที่ไม่มีบิล = ร้านปิด (ไม่เอามาเฉลี่ย)
// ไม่รู้วันหยุดนักขัตฤกษ์/เทศกาล/ฝนตก → บอกช่วงต่ำ–สูง และความแม่นย้อนหลังให้เจ้าของร้านตัดสินใจเอง
const FC_WEEKS = 8, FC_DECAY = 0.8, FC_BUSY = 15;   // FC_BUSY = ต่างจากปกติกี่ % ถึงเรียกว่า ยุ่ง/เงียบ
// อ่านสรุปรายวันครั้งเดียวต่อการคำนวณ (สรุปจากบิลละเอียดต้องวนทั้งไฟล์ ช้าถ้าเรียกซ้ำ)
function fcDays() { const m = new Map(); return k => { if (!m.has(k)) m.set(k, dayOf(k)); return m.get(k); }; }
// วันแรกที่มีข้อมูล (ก่อนหน้านั้นยังไม่ได้ใช้ระบบ ไม่ใช่ร้านปิด)
function fcFirstDay() {
  let f = Object.keys(data.daily || {}).sort()[0] || '';
  for (const o of data.orders) if (o.status === 'paid' && o.paidAt) { const k = dayKey(o.paidAt); if (!f || k < f) f = k; }
  return f;
}
function fcTrend(asOf, day, first) {
  const avg = (a, b) => {
    let s = 0, n = 0;
    for (let i = a; i <= b; i++) { const k = addDays(asOf, -i); if (k < first) break; const d = day(k); if (d.bills) { s += d.subtotal; n++; } }
    return n >= 4 ? s / n : 0;
  };
  const recent = avg(1, 14), older = avg(15, 42);
  if (!recent || !older) return 1;
  return Math.min(1.2, Math.max(0.85, 1 + (recent / older - 1) * 0.5));
}
// ค่าเฉลี่ยถ่วงน้ำหนัก + ส่วนเบี่ยงเบน
function fcStat(S, f) {
  const W = S.reduce((a, x) => a + x.w, 0), m = S.reduce((a, x) => a + x.w * f(x.d), 0) / W;
  return { m, sd: Math.sqrt(S.reduce((a, x) => a + x.w * (f(x.d) - m) ** 2, 0) / W) };
}
// lite = เอาแค่ยอด (ใช้ตอนวิเคราะห์ย้อนหลังหลายวัน เช่น ความแม่น ผลของฝน) ไม่คิดเมนู/เตรียมของ/วัตถุดิบ
function forecastDay(k, asOf = dayKey(Date.now()), day = fcDays(), first = fcFirstDay(), trend = fcTrend(asOf, day, first), lite = false) {
  if (!first) return null;
  let S = [], closed = 0, basis = 'dow';
  for (let w = 1; w <= FC_WEEKS + 6 && S.length + closed < FC_WEEKS; w++) {
    const s = addDays(k, -7 * w);
    if (s >= asOf) continue;
    if (s < first) break;
    const d = day(s);
    if (d.bills) S.push({ d, w: FC_DECAY ** (S.length + closed) }); else closed++;
  }
  const dow = new Date(k + 'T00:00:00').getDay();
  // ปิดครึ่งหนึ่งขึ้นไป (อย่างน้อย 2 ครั้ง) → วันนี้ของสัปดาห์ร้านมักปิด
  if (closed >= 2 && closed >= S.length) return { date: k, dow, closed: true, closedN: closed, n: S.length + closed };
  if (S.length < 2) {
    // ข้อมูลวันนี้ของสัปดาห์ยังน้อย → ใช้ทุกวันที่เปิดใน 4 สัปดาห์ล่าสุดแทน (ความแม่นต่ำ)
    S = [];
    for (let i = 1; i <= 28; i++) { const s = addDays(asOf, -i); if (s < first) break; const d = day(s); if (d.bills) S.push({ d, w: 1 }); }
    if (S.length < 2) return null;
    basis = 'all';
  }
  const n = S.length, st = f => { const x = fcStat(S, f); return { m: x.m * trend, sd: x.sd * trend }; };
  const sales = st(d => d.subtotal), bills = st(d => d.bills), dishes = st(d => d.dishes);
  // ช่วงที่น่าจะเป็น: ±1 ส่วนเบี่ยงเบน · อย่างน้อย ±10% · ข้อมูลน้อยกว่า 4 ครั้งกว้างขึ้น
  const spread = Math.max(sales.sd, sales.m * 0.1) * (n < 4 ? 1.3 : 1), cv = sales.m ? sales.sd / sales.m : 1;
  const conf = basis === 'dow' && n >= 4 && cv <= 0.2 ? 'high' : basis === 'dow' && n >= 3 && cv <= 0.35 ? 'mid' : 'low';
  if (lite) return { date: k, dow, closed: false, basis, n, conf, sales: Math.round(sales.m), low: Math.max(0, Math.round(sales.m - spread)), high: Math.round(sales.m + spread) };
  // เมนู: จำนวนเฉลี่ยต่อวัน (วันที่ไม่ได้ขาย = 0) · hi = เผื่อ (เฉลี่ย + 1 ส่วนเบี่ยงเบน ปัดขึ้น)
  const names = new Set(S.flatMap(x => Object.keys(x.d.items)));
  const items = [...names].map(nm => {
    const q = st(d => d.items[nm]?.qty || 0), opts = {};
    const os = new Set(S.flatMap(x => Object.keys(x.d.items[nm]?.opts || {})));
    if (soloGroup(nm)) for (const o of os) { const v = st(d => d.items[nm]?.opts?.[o] || 0).m; if (v >= 0.5) opts[o] = Math.round(v); }
    return { name: nm, qty: Math.round(q.m), hi: Math.ceil(q.m + q.sd), raw: q.m, opts };
  }).filter(x => x.raw >= 0.5).sort((a, b) => b.raw - a.raw);
  // รายการเตรียมของ = รายการที่ตั้งนับใน LINE (กุ้งแม่น้ำ ปู หมึก …) เฉลี่ยรายวันแบบเดียวกัน
  const per = S.map(x => ({ w: x.w, c: countSold(x.d.date, x.d.date, () => x.d) }));
  const prep = (per[0]?.c || []).map((c, i) => {
    const q = fcStat(per.map(p => ({ w: p.w, d: p.c[i].qty })), v => v), by = {};
    const keys = new Set(per.flatMap(p => Object.keys(p.c[i].by)));
    for (const b of keys) { const v = fcStat(per.map(p => ({ w: p.w, d: p.c[i].by[b] || 0 })), v => v).m * trend; if (v >= 0.5) by[b] = Math.round(v); }
    return { name: c.name, qty: Math.round(q.m * trend), hi: Math.ceil((q.m + q.sd) * trend), by, sized: per.some(p => p.c[i].sized) };
  }).filter(p => p.qty || p.hi);
  // ชั่วโมง: ยอดเฉลี่ยรายชั่วโมง → ช่วง 3 ชั่วโมงที่ยุ่งสุด (เรียงตามลำดับในวันขาย)
  const hours = {};
  for (const h of new Set(S.flatMap(x => Object.keys(x.d.byHour)))) hours[h] = Math.round(st(d => d.byHour[h] || 0).m);
  const hs = Object.keys(hours).map(Number).sort((a, b) => relH(a) - relH(b));
  let peak = null;
  for (const h of hs) {
    const v = [0, 1, 2].reduce((a, i) => a + (hours[(h + i) % 24] || 0), 0);
    if (!peak || v > peak.v) peak = { from: h, to: (h + 2) % 24, v };
  }
  if (peak) peak.share = sales.m ? Math.round(peak.v / sales.m * 100) : 0;
  return { date: k, dow, closed: false, basis, n, trend: Math.round((trend - 1) * 100), conf,
    sales: Math.round(sales.m), low: Math.max(0, Math.round(sales.m - spread)), high: Math.round(sales.m + spread),
    bills: Math.round(bills.m), dishes: Math.round(dishes.m), hours, peak,
    items: items.slice(0, 15).map(({ raw, ...x }) => x), prep, use: fcUse(S, trend), samples: S.map(x => ({ date: x.d.date, subtotal: x.d.subtotal })) };
}
// วัตถุดิบที่น่าจะใช้ (เฉลี่ยจากวันอ้างอิงเดียวกับยอดขาย) · hi = เผื่อ
function fcUse(S, trend) {
  const ings = data.ingredients || [];
  if (!ings.length) return [];
  const per = S.map(x => ({ w: x.w, u: usageOf(x.d) }));
  return ings.map(g => { const q = fcStat(per.map(p => ({ w: p.w, d: p.u[g.id] || 0 })), v => v);
    return { id: g.id, name: g.name, unit: g.unit, qty: q.m * trend, hi: (q.m + q.sd) * trend }; }).filter(x => x.qty > 0);
}
// ยอด "ปกติ" = เฉลี่ยต่อวันที่เปิดใน 4 สัปดาห์ก่อน asOf
function fcNormal(asOf, day, first) {
  let s = 0, b = 0, n = 0;
  for (let i = 1; i <= 28; i++) { const k = addDays(asOf, -i); if (k < first) break; const d = day(k); if (d.bills) { s += d.subtotal; b += d.dishes; n++; } }
  return n ? { sales: Math.round(s / n), dishes: Math.round(b / n), n } : null;
}
// พยากรณ์หลายวัน + ติดป้าย ยุ่ง/เงียบ เทียบกับปกติ
function forecastRange(start, days, asOf = dayKey(Date.now()), lite = false) {
  const day = fcDays(), first = fcFirstDay(), trend = fcTrend(asOf, day, first), normal = first ? fcNormal(asOf, day, first) : null;
  const rain = first ? rainEffect(asOf, day, first) : null;
  const list = [];
  for (let i = 0; i < days; i++) {
    const f = forecastDay(addDays(start, i), asOf, day, first, trend, lite);
    if (f && !f.closed) wxApply(f, rain);
    if (f && !f.closed && normal) {
      f.pct = Math.round((f.sales - normal.sales) / normal.sales * 100);
      f.dpct = normal.dishes ? Math.round((f.dishes - normal.dishes) / normal.dishes * 100) : 0;
      const m = Math.max(f.pct, f.dpct);
      f.tag = m >= FC_BUSY ? 'busy' : Math.max(f.pct, f.dpct) <= -FC_BUSY ? 'quiet' : 'normal';
    }
    list.push(f || { date: addDays(start, i), dow: new Date(addDays(start, i) + 'T00:00:00').getDay(), none: true });
  }
  return { asOf, normal, trend: Math.round((trend - 1) * 100), rain, days: list };
}
// ความแม่นย้อนหลัง: พยากรณ์วันที่ผ่านมาแล้วแต่ละวัน (ใช้แค่ข้อมูลก่อนวันนั้น) แล้วเทียบกับยอดจริง
function fcAccuracy(asOf = dayKey(Date.now()), back = 14) {
  const day = fcDays(), first = fcFirstDay(), out = [];
  if (!first) return null;
  for (let i = back; i >= 1; i--) {
    const k = addDays(asOf, -i), real = day(k);
    if (k < first || !real.bills) continue;
    const f = forecastDay(k, k, day, first, undefined, true);
    if (!f || f.closed) continue;
    out.push({ date: k, fc: f.sales, low: f.low, high: f.high, real: real.subtotal, err: Math.round((f.sales - real.subtotal) / real.subtotal * 100) });
  }
  if (out.length < 3) return { n: out.length, days: out };
  const mape = Math.round(out.reduce((a, x) => a + Math.abs(x.err), 0) / out.length);
  const inRange = Math.round(out.filter(x => x.real >= x.low && x.real <= x.high).length / out.length * 100);
  return { n: out.length, mape, inRange, days: out };
}
// ================= อากาศ (Open-Meteo · ฟรี ไม่ต้องสมัคร · เครื่องหลักต้องต่อเน็ต) =================
// settings.weather = {on, lat, lon, place} · weather.json (แยกจาก data.json ไม่ซิงก์) = {daily: {วันที่: {rain มม., prob %, tmax °C, code}}, at, err}
// ดึงทุก 3 ชั่วโมง: พยากรณ์ 8 วัน + ย้อนหลัง 31 วัน · ย้อนหลังนานกว่านั้น (archive) วันละครั้ง
const WEATHER_FILE = path.join(__dirname, 'weather.json');
let weather = { daily: {}, at: 0, err: '', archAt: 0 };
try { weather = { ...weather, ...JSON.parse(fs.readFileSync(WEATHER_FILE, 'utf8')) }; } catch {}
const wxCfg = () => ({ on: false, lat: 13.7563, lon: 100.5018, place: 'กรุงเทพฯ', ...(data.settings.weather || {}) });
function httpsJSON(u) {
  return new Promise((ok, fail) => {
    const req = https.get(u, { timeout: 10000 }, res => {
      let t = ''; res.on('data', c => (t += c));
      res.on('end', () => { if (res.statusCode !== 200) return fail(new Error('อากาศ: ตอบกลับ ' + res.statusCode)); try { ok(JSON.parse(t)); } catch { fail(new Error('อากาศ: ข้อมูลอ่านไม่ได้')); } });
    });
    req.on('timeout', () => req.destroy(new Error('ดึงข้อมูลอากาศไม่ได้ (เครื่องหลักต่อเน็ตหรือยัง?)')));
    req.on('error', e => fail(e.code ? new Error('ดึงข้อมูลอากาศไม่ได้ (เครื่องหลักต่อเน็ตหรือยัง?) · ' + e.code) : e));
  });
}
function wxPut(j) {
  const d = j?.daily; if (!d?.time) return;
  d.time.forEach((t, i) => {
    const o = weather.daily[t] || (weather.daily[t] = {});
    if (d.precipitation_sum?.[i] != null) o.rain = d.precipitation_sum[i];
    if (d.precipitation_probability_max?.[i] != null) o.prob = d.precipitation_probability_max[i];
    if (d.temperature_2m_max?.[i] != null) o.tmax = d.temperature_2m_max[i];
    if (d.weather_code?.[i] != null) o.code = d.weather_code[i];
  });
}
let wxBusy = false;
async function fetchWeather(force) {
  const c = wxCfg();
  if (!c.on || wxBusy) return;
  wxBusy = true;
  try {
    const q = `latitude=${c.lat}&longitude=${c.lon}&timezone=Asia%2FBangkok`;
    let j;
    try { j = await httpsJSON(`https://api.open-meteo.com/v1/forecast?${q}&daily=precipitation_sum,precipitation_probability_max,temperature_2m_max,weather_code&past_days=31&forecast_days=8`); }
    catch (e) { if (!/ตอบกลับ/.test(e.message)) throw e;   // เน็ตไม่มี → ไม่ต้องลองแบบสั้นซ้ำ
      j = await httpsJSON(`https://api.open-meteo.com/v1/forecast?${q}&daily=precipitation_sum,temperature_2m_max,weather_code&forecast_days=7`); }
    wxPut(j);
    // ย้อนหลังถึงวันแรกที่มีข้อมูลขาย (ไม่เกิน 1 ปี) ไว้ดูว่าวันฝนตกขายได้เท่าไร
    if (force || Date.now() - (weather.archAt || 0) > 86400000) {
      const today = dayKey(Date.now()), first = fcFirstDay() || addDays(today, -60);
      const start = first > addDays(today, -365) ? first : addDays(today, -365), end = addDays(today, -3);
      if (start < end) {
        try { wxPut(await httpsJSON(`https://archive-api.open-meteo.com/v1/archive?${q}&start_date=${start}&end_date=${end}&daily=precipitation_sum,temperature_2m_max,weather_code`)); weather.archAt = Date.now(); } catch {}
      }
    }
    const keep = addDays(dayKey(Date.now()), -400);
    for (const k of Object.keys(weather.daily)) if (k < keep) delete weather.daily[k];
    weather.at = Date.now(); weather.err = ''; rainCache = null;
  } catch (e) { weather.err = e.message; weather.at = Date.now() - 2.5 * 3600e3; }   // พังแล้วลองใหม่ใน ~30 นาที
  finally {
    wxBusy = false;
    try { fs.writeFileSync(WEATHER_FILE, JSON.stringify(weather)); } catch {}
  }
}
setInterval(() => { if (role.role === 'main' && wxCfg().on && Date.now() - weather.at > 3 * 3600e3) fetchWeather(); }, 60000);
// ฝนตก = 5 มม.ขึ้นไป · พยากรณ์: โอกาสฝน ≥ 60% หรือ 5 มม.ขึ้นไป
const wxRainy = w => w && (w.rain >= 5);
const wxIcon = c => c == null ? '' : c === 0 ? '☀️' : c <= 3 ? '⛅' : c <= 48 ? '🌫' : c <= 67 ? '🌧' : c <= 77 ? '🌨' : c <= 82 ? '🌦' : '⛈';
// ผลของฝนต่อยอดขาย: วันฝนตกขายได้เทียบกับที่ควรขาย (ค่าพยากรณ์จากวันก่อนหน้า) ต่างจากวันแห้งกี่ % · ต้องมีวันฝนตก ≥ 3 วัน
let rainCache = null;
function rainEffect(asOf, day, first) {
  if (!wxCfg().on) return null;
  const key = asOf + '|' + weather.at + '|' + (data.rev || 0);
  if (rainCache?.key === key) return rainCache.v;
  const wet = [], dry = [];
  for (let i = 1; i <= 180; i++) {
    const k = addDays(asOf, -i); if (k < first) break;
    const w = weather.daily[k], d = day(k);
    if (!w || w.rain == null || !d.bills) continue;
    const f = forecastDay(k, k, day, first, undefined, true);
    if (!f || f.closed || !f.sales) continue;
    (wxRainy(w) ? wet : w.rain < 1 ? dry : []).push(d.subtotal / f.sales);
  }
  const avg = a => a.reduce((x, y) => x + y, 0) / a.length;
  const v = wet.length >= 3 && dry.length >= 5
    ? { n: wet.length, dry: dry.length, pct: Math.max(-50, Math.min(30, Math.round((avg(wet) / avg(dry) - 1) * 100))) }
    : { n: wet.length, dry: dry.length, pct: null };
  rainCache = { key, v };
  return v;
}
// ใส่อากาศของวันนั้น + ปรับยอดตามโอกาสฝน (เฉพาะเมื่อรู้ผลของฝนจากข้อมูลร้านแล้ว และต่างกันเกิน 5%)
function wxApply(f, rain) {
  const w = wxCfg().on && weather.daily[f.date];
  if (!w) return;
  f.wx = { rain: w.rain, prob: w.prob, tmax: w.tmax, code: w.code, icon: wxIcon(w.code) };
  const chance = w.prob != null ? w.prob / 100 : w.rain >= 5 ? 0.8 : w.rain >= 1 ? 0.4 : 0;
  if (!rain || rain.pct == null || Math.abs(rain.pct) < 5 || chance < 0.5) return;
  const k = 1 + rain.pct / 100 * chance;
  f.wxAdj = Math.round((k - 1) * 100);
  for (const x of ['sales', 'low', 'high', 'bills', 'dishes']) if (f[x] != null) f[x] = Math.round(f[x] * k);
  for (const h in f.hours || {}) f.hours[h] = Math.round(f.hours[h] * k);
  for (const it of f.items || []) { it.qty = Math.round(it.qty * k); it.hi = Math.ceil(it.hi * k); }
  for (const p of f.prep || []) { p.qty = Math.round(p.qty * k); p.hi = Math.ceil(p.hi * k); }
  for (const u of f.use || []) { u.qty *= k; u.hi *= k; }
}
function weatherInfo() {
  const c = wxCfg(), today = dayKey(Date.now());
  const next = [...Array(8).keys()].map(i => addDays(today, i)).map(k => ({ date: k, ...(weather.daily[k] || {}), icon: wxIcon(weather.daily[k]?.code) })).filter(x => x.code != null || x.rain != null);
  const day = fcDays(), first = fcFirstDay();
  return { cfg: c, at: weather.at, err: weather.err, days: Object.keys(weather.daily).length, next, rain: first ? rainEffect(today, day, first) : null };
}

// ================= ยอดวันนี้ตอนนี้ เทียบที่คาด =================
// ยอดบิลที่ปิดแล้ว สะสมรายชั่วโมง เทียบเส้นที่คาด (ยอดรายชั่วโมงเฉลี่ยของวันเดียวกันในสัปดาห์) · คาดยอดปิดวัน
function paceToday() {
  const today = dayKey(Date.now()), r = forecastRange(today, 1, today), f = r.days[0], d = dayOf(today), lw = dayOf(addDays(today, -7));
  const now = new Date(), nh = now.getHours(), frac = now.getMinutes() / 60, ok = f && !f.none && !f.closed;
  const exp = ok ? f.hours || {} : {};
  const hrs = [...new Set([...Object.keys(exp), ...Object.keys(d.byHour), ...Object.keys(lw.byHour), String(nh)].map(Number))]
    .filter(h => (exp[h] || d.byHour[h] || lw.byHour[h] || h === nh)).sort((a, b) => relH(a) - relH(b));
  let ce = 0, ca = 0, cl = 0, expNow = 0, lwNow = 0;
  const series = hrs.map(h => {
    const past = relH(h) < relH(nh), cur = h === nh;
    ce += exp[h] || 0; ca += d.byHour[h] || 0; cl += lw.byHour[h] || 0;
    if (past) { expNow += exp[h] || 0; lwNow += lw.byHour[h] || 0; }
    if (cur) { expNow += (exp[h] || 0) * frac; lwNow += (lw.byHour[h] || 0) * frac; }
    return { h, exp: Math.round(ce), act: past || cur ? Math.round(ca) : null, lw: Math.round(cl) };
  });
  const act = d.subtotal, open = data.orders.filter(o => o.status === 'open');
  const openDue = r2(open.reduce((s, o) => s + data.items.filter(i => i.orderId === o.id && i.status !== 'cancelled').reduce((a, i) => a + i.price * i.qty, 0), 0));
  const pace = expNow >= 50 ? Math.round((act / expNow - 1) * 100) : null;
  // คาดยอดปิดวัน: ส่วนที่เหลือของวันตามที่คาด ปรับตามความเร็วตอนนี้ (ครึ่งเดียว กันแกว่ง)
  let projected = ok ? f.sales : null;
  if (ok && expNow >= f.sales * 0.05) {
    const k = Math.min(1.6, Math.max(0.5, act / expNow));
    projected = Math.round(act + Math.max(0, f.sales - expNow) * (1 + (k - 1) * 0.6));
  }
  return { date: today, now: `${String(nh).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`, closed: !!f?.closed, none: !ok,
    actual: act, bills: d.bills, openDue, openTables: open.length, expected: Math.round(expNow), pace, projected,
    forecast: ok ? f.sales : null, low: ok ? f.low : null, high: ok ? f.high : null, wx: ok ? f.wx || null : null, wxAdj: ok ? f.wxAdj || 0 : 0,
    normal: r.normal?.sales || null, lastWeek: lw.subtotal, lastWeekNow: Math.round(lwNow), series };
}

// ================= จุดคุ้มทุน =================
// settings.finance = {fixed: [{name, amt}] ค่าใช้จ่ายคงที่ต่อเดือน, foodPct = ต้นทุนวัตถุดิบ % ของยอดขาย}
// คุ้มทุน (ต่อเดือน) = ค่าคงที่ ÷ (1 − ต้นทุนวัตถุดิบ%) · คาดสิ้นเดือน = ขายแล้ว + วันนี้ (คาดปิดวัน) + พยากรณ์วันที่เหลือ
const finCfg = () => ({ fixed: [], foodPct: 35, ...(data.settings.finance || {}) });
function breakEven() {
  const c = finCfg(), today = dayKey(Date.now()), m0 = today.slice(0, 8) + '01';
  const mEnd = addDays(addDays(m0, 32).slice(0, 8) + '01', -1);
  const fixed = c.fixed.reduce((s, x) => s + (+x.amt || 0), 0), food = Math.min(95, Math.max(0, +c.foodPct || 0)) / 100;
  const be = fixed ? Math.round(fixed / (1 - food)) : 0;
  const series = [];
  let sold = 0, openPast = 0, cum = 0;
  for (let k = m0; k < today; k = addDays(k, 1)) { const d = dayOf(k); sold += d.subtotal; cum += d.subtotal; if (d.bills) openPast++; series.push({ date: k, v: d.subtotal, cum: Math.round(cum), kind: 'actual' }); }
  const p = paceToday();
  const todayAct = p.actual, todayProj = Math.max(todayAct, p.projected ?? todayAct), todayOpen = !p.closed || todayAct > 0;
  cum += todayProj; series.push({ date: today, v: Math.round(todayProj), act: Math.round(todayAct), cum: Math.round(cum), kind: 'today' });
  let future = 0, openFuture = 0;
  if (today < mEnd) {
    const n = Math.round((new Date(mEnd + 'T00:00:00') - new Date(today + 'T00:00:00')) / 86400000);
    const fr = forecastRange(addDays(today, 1), n, today, true);
    for (const f of fr.days) {
      const v = f.none || f.closed ? 0 : f.sales;
      future += v; if (v) openFuture++; cum += v;
      series.push({ date: f.date, v: Math.round(v), cum: Math.round(cum), kind: f.closed ? 'closed' : 'fc' });
    }
  }
  const soldNow = Math.round(sold + todayAct), projected = Math.round(sold + todayProj + future);
  const openDays = openPast + (todayOpen ? 1 : 0) + openFuture, leftDays = (todayOpen ? 1 : 0) + openFuture;
  const cross = be ? series.find(x => x.cum >= be)?.date || null : null;
  // เดือนที่แล้ว
  const lm0 = addDays(m0, -1).slice(0, 8) + '01'; let last = 0;
  for (let k = lm0; k < m0; k = addDays(k, 1)) last += dayOf(k).subtotal;
  return { month: m0.slice(0, 7), cfg: c, fixed, foodPct: Math.round(food * 100), be, beDay: be && openDays ? Math.round(be / openDays) : 0,
    soldNow, projected, openDays, leftDays, need: be && leftDays ? Math.max(0, Math.round((be - soldNow) / leftDays)) : 0,
    profit: be || fixed ? Math.round(projected * (1 - food) - fixed) : null, cross,
    lastMonth: { sales: Math.round(last), profit: fixed ? Math.round(last * (1 - food) - fixed) : null }, series };
}

// ================= วัตถุดิบตามยอดขาย =================
// data.ingredients = [{id, name, unit, uses: [{t: 'm' (เมนู) | 'c' (ตัวเลือก ชื่อเดียวกันทุกเมนู), r: menuId | ชื่อตัวเลือก, q: ปริมาณต่อจาน}]}]
// ใช้ = Σ จำนวนจานของเมนู × q + Σ จำนวนจานที่เลือกตัวเลือกนั้น × q (ดูจากข้อความตัวเลือกของจาน "หมู S เผ็ดน้อย")
const ING_UNITS = ['กรัม', 'กก.', 'มล.', 'ลิตร', 'ชิ้น', 'ตัว', 'ฟอง', 'ถุง', 'ขวด', 'กล่อง', 'แพ็ค'];
// สูตรแบบ "ตัวเลือก" ใส่หลายคำต่อด้วย + ได้ (เช่น "กุ้ง+M" = จานที่มีทั้ง กุ้ง และ M) → แยกปริมาณตามขนาดได้
// จานหนึ่งเข้าหลายสูตร → ใช้สูตรที่ละเอียดกว่า: มี "กุ้ง" และ "กุ้ง+M" → จาน "กุ้ง M" ใช้ กุ้ง+M อย่างเดียว
//   จาน "กุ้ง" (ราคาคนไทย ไม่มีขนาด) ใช้ "กุ้ง" · สูตรที่ไม่ซ้อนกัน (กุ้ง+M กับ ทะเล+M) นับรวมกัน
const ruleWords = r => String(r || '').split(/[+\s]+/).filter(Boolean);
function optRules(g, words) {
  const set = new Set(words);
  const hit = (g.uses || []).filter(u => u.t === 'c').map(u => ({ u, w: ruleWords(u.r) }))
    .filter(x => x.w.length && x.w.every(w => set.has(w)));
  return hit.filter(x => !hit.some(y => y !== x && y.w.length > x.w.length && x.w.every(w => y.w.includes(w)))).map(x => x.u);
}
const optQty = (g, words) => optRules(g, words).reduce((s, u) => s + u.q, 0);
// สูตรแบบ "เมนู" ระบุตัวเลือกได้ (u.o เช่น "S" = กุ้งชุบ ขนาด S) · แถวที่ไม่ระบุ = ใช้เมื่อไม่ตรงแถวไหน/ไม่มีขนาด
// เลือกแบบเดียวกับตัวเลือก: แถวที่ละเอียดกว่าชนะ (กุ้งชุบ S ใช้แถว S ไม่ใช่แถวเปล่า)
function menuRules(g, menuId, words) {
  const set = new Set(words);
  const hit = (g.uses || []).filter(u => u.t === 'm' && u.r === menuId).map(u => ({ u, w: ruleWords(u.o) })).filter(x => x.w.every(w => set.has(w)));
  return hit.filter(x => !hit.some(y => y !== x && y.w.length > x.w.length && x.w.every(w => y.w.includes(w)))).map(x => x.u);
}
const menuQty = (g, menuId, words) => menuRules(g, menuId, words).reduce((s, u) => s + u.q, 0);
/** จานในสรุปรายวัน (d.items[ชื่อ] = {qty, opts: {"S มะนาว": n}}) → [[คำตัวเลือก, จำนวน]] รวมจานที่ไม่มีตัวเลือก */
function itemSplits(it) {
  const out = []; let rest = it.qty;
  for (const [o, oq] of Object.entries(it.opts || {})) { out.push([o.split(' '), oq]); rest -= oq; }
  if (rest > 0) out.push([[], rest]);
  return out;
}
function usageOf(d) {
  const out = {}, byName = new Map(data.menu.map(m => [m.id, m.name]));
  for (const g of data.ingredients || []) {
    let a = 0;
    for (const id of new Set((g.uses || []).filter(u => u.t === 'm').map(u => u.r))) {
      const it = d.items[byName.get(id)]; if (it) for (const [w, n] of itemSplits(it)) a += n * menuQty(g, id, w);
    }
    for (const it of Object.values(d.items)) for (const [o, oq] of Object.entries(it.opts || {})) a += oq * optQty(g, o.split(' '));
    if (a) out[g.id] = a;
  }
  return out;
}
function cleanIngredients(list) {
  if (!Array.isArray(list)) throw new Error('รูปแบบไม่ถูกต้อง');
  const ids = new Set(data.menu.map(m => m.id));
  return list.slice(0, 100).map((g, i) => ({
    ...(+g.cost > 0 && +g.cost < 1e6 ? { cost: Math.round(+g.cost * 10000) / 10000 } : {}),   // ราคาต่อหน่วย (บาท) ใส่เองที่หลังร้าน
    id: /^ing\w{1,20}$/.test(g.id) ? g.id : 'ing' + Date.now().toString(36) + i,
    name: String(g.name || '').trim().slice(0, 40), unit: String(g.unit || 'กรัม').trim().slice(0, 10) || 'กรัม',
    uses: (Array.isArray(g.uses) ? g.uses : []).slice(0, 200).map(u => {
      const x = { t: u.t === 'c' ? 'c' : 'm', r: u.t === 'c' ? ruleWords(u.r).join('+').slice(0, 40) : String(u.r || '').trim().slice(0, 40), q: Math.max(0, Math.round((+u.q || 0) * 100) / 100) };
      const o = u.t !== 'c' ? ruleWords(u.o).join('+').slice(0, 40) : '';
      return o ? { ...x, o } : x;
    })
      .filter(u => u.q > 0 && u.r && (u.t === 'c' || ids.has(u.r))),
  })).filter(g => g.name);
}
function usageReport(from, to) {
  // ต่อวัตถุดิบ: รวม · เฉลี่ยต่อวันที่เปิด · รายวัน (daily ตรงกับ dates) · มาจากเมนู/ตัวเลือกไหน (by) · ต้นทุน/คงเหลือ (ถ้ามี)
  const tot = {}, by = {}, daily = {}, dates = [];
  const byName = new Map(data.menu.map(m => [m.id, m.name]));
  for (let k = from; k <= to; k = addDays(k, 1)) {
    const d = dayOf(k); if (!d.bills) continue;
    const di = dates.push(k) - 1;
    for (const g of data.ingredients || []) {
      const add = (key, a) => { if (!a) return; const b = (by[g.id] ||= {}); b[key] = (b[key] || 0) + a; tot[g.id] = (tot[g.id] || 0) + a; (daily[g.id] ||= [])[di] = ((daily[g.id] || [])[di] || 0) + a; };
      for (const id of new Set((g.uses || []).filter(u => u.t === 'm').map(u => u.r))) {
        const it = d.items[byName.get(id)]; if (!it) continue;
        for (const [w, n] of itemSplits(it)) for (const x of menuRules(g, id, w)) add(byName.get(id) + (x.o ? ' ' + ruleWords(x.o).join('+') : ''), n * x.q);
      }
      for (const it of Object.values(d.items)) for (const [o, oq] of Object.entries(it.opts || {}))
        for (const x of optRules(g, o.split(' '))) add('ตัวเลือก ' + ruleWords(x.r).join('+'), oq * x.q);
    }
  }
  const n = dates.length, r2_ = v => Math.round(v * 100) / 100;
  return { from, to, days: n, dates, list: (data.ingredients || []).map(g => ({ id: g.id, name: g.name, unit: g.unit, total: r2_(tot[g.id] || 0),
    perDay: n ? r2_((tot[g.id] || 0) / n) : 0, by: Object.entries(by[g.id] || {}).map(([k, v]) => [k, r2_(v)]).sort((a, b) => b[1] - a[1]).slice(0, 20),
    daily: dates.map((_, i) => r2_((daily[g.id] || [])[i] || 0)), cost: g.cost || null })) };
}
// ================= ต้นทุนวัตถุดิบต่อจาน (ราคาต่อหน่วยที่ใส่เองที่หลังร้าน) =================
// เฉพาะเมนูที่ทุกวัตถุดิบในสูตรมีราคาแล้ว · เมนูที่สูตรแยกขนาด (กุ้งชุบ S/M/L) แยกแถว
function dishCosts() {
  const dishes = [];
  for (const m of data.menu) {
    // แยกตามตัวเลือกที่สูตรระบุ (กุ้งชุบ S / M / L) · ไม่ระบุ = จานเดียว
    const variants = [...new Set((data.ingredients || []).flatMap(g => (g.uses || []).filter(u => u.t === 'm' && u.r === m.id).map(u => ruleWords(u.o).join('+'))))];
    for (const v of variants.length > 1 ? variants.filter(Boolean) : variants) {
      const w = ruleWords(v), parts = [];
      for (const g of data.ingredients || []) for (const u of menuRules(g, m.id, w)) parts.push({ g, q: u.q });
      if (!parts.length || parts.some(x => !x.g.cost)) continue;
      const add = groupsOf(m).flatMap(gr => gr.choices || []).filter(c => w.includes(c.name)).reduce((a, c) => a + (+c.add || 0), 0);
      const price = m.price + add, cost = Math.round(parts.reduce((a, x) => a + x.q * x.g.cost, 0) * 100) / 100;
      dishes.push({ id: m.id, name: m.name + (v ? ' ' + w.join(' ') : ''), price, cost, margin: Math.round((price - cost) * 100) / 100, pct: price ? Math.round(cost / price * 100) : null });
    }
  }
  return dishes.sort((a, b) => b.pct - a.pct);
}

// ================= วิเคราะห์เมนูแบบมือโปร (menu engineering · test-1.79) =================
// แต่ละเมนู: ความนิยม (ส่วนแบ่งจำนวนจาน เทียบเกณฑ์ 70% ของส่วนแบ่งเฉลี่ย) × กำไรต่อจาน (ราคาขายเฉลี่ย − ต้นทุน เทียบค่าเฉลี่ยถ่วงจำนวนจาน)
//   star = ขายดี กำไรดี · plow = ขายดี กำไรน้อย · puzzle = กำไรดี ขายน้อย · dog = ขายน้อย กำไรน้อย
// ต้นทุน: จากสูตรวัตถุดิบ (ต้องมีสูตรแบบเมนู และวัตถุดิบที่ใช้มีราคาครบ · รวมตัวเลือก เช่น กุ้ง) · ไม่ครบ = ประมาณจาก % ต้นทุนอาหาร (หน้าคุ้มทุน)
const ME_DRINK = /น้ำ|ชา|กาแฟ|เบียร์|เหล้า|ไวน์|ปั่น|โซดา|อัดลม|ค็อกเทล|drink|beer|coffee|tea|juice/i, ME_DESS = /หวาน|ขนม|ไอศกรีม|ไอติม|เบเกอรี่|dessert|sweet/i;
const meGroup = cat => ME_DRINK.test(cat) ? 'drink' : ME_DESS.test(cat) ? 'dessert' : 'food';
function recipeCost(it, m) {
  if (!m) return null;
  let tot = 0, menuRule = false;
  for (const [w, n] of itemSplits(it)) for (const g of data.ingredients || []) {
    const qm = menuQty(g, m.id, w), q = qm + optQty(g, w);
    if (qm) menuRule = true;
    if (!q) continue;
    if (!(g.cost > 0)) return null;   // วัตถุดิบในสูตรยังไม่มีราคา → ต้นทุนไม่ครบ
    tot += q * g.cost * n;
  }
  return menuRule && it.qty ? tot / it.qty : null;
}
function menuEng(from, to, scope) {
  const r = buildReport(from, to), s = r.summary, pv = r.prev?.items || {};
  const fin = finCfg(), setPct = +data.settings.finance?.foodPct > 0, pct = Math.min(95, Math.max(1, +fin.foodPct || 35)) / 100;
  const byName = new Map(data.menu.map(m => [m.name, m]));
  const days = r.days.filter(d => d.bills).length || 1, perMonth = 30 / days;
  const all = s.items_list.filter(x => x.qty > 0).map(it => {
    const m = byName.get(it.name), cat = it.category || m?.category || 'อื่นๆ', price = it.amount / it.qty;
    const rc = recipeCost(it, m), cost = rc != null ? rc : price * pct;
    return { name: it.name, cat, group: meGroup(cat), qty: it.qty, amount: it.amount, price: r2(price), cost: r2(cost), costSrc: rc != null ? 'recipe' : setPct ? 'pct' : 'default',
      cm: r2(price - cost), foodPct: price ? Math.round(cost / price * 100) : null, prevQty: pv[it.name]?.qty ?? 0 };
  });
  const count = f => all.filter(f).length;
  const scopes = { all: all.length, food: count(x => x.group === 'food'), drink: count(x => x.group === 'drink'), dessert: count(x => x.group === 'dessert') };
  const cats = [...new Set(all.map(x => x.cat))].map(c => ({ cat: c, n: count(x => x.cat === c) }));
  scope = String(scope || '');
  if (!scope) scope = scopes.food >= 4 ? 'food' : 'all';
  // จัดกลุ่มในชุดเดียวกัน (เกณฑ์คิดจากเมนูในชุดนั้น) · scope "groups" = แยกคิดอาหาร/เครื่องดื่ม/ของหวาน แล้วรวมทุกเมนู (ป้ายในรายการเมนู)
  const classify = list => {
    const N = list.length, Q = list.reduce((a, x) => a + x.qty, 0);
    const popMin = N ? 0.7 / N : 0, cmAvg = Q ? list.reduce((a, x) => a + x.cm * x.qty, 0) / Q : 0;
    for (const x of list) {
      x.share = Q ? r2(x.qty / Q * 100) : 0;
      const hiPop = Q && x.qty / Q >= popMin, hiCm = x.cm >= cmAvg;
      x.cls = hiPop ? (hiCm ? 'star' : 'plow') : (hiCm ? 'puzzle' : 'dog');
      x.gp = r2(x.cm * x.qty);                                   // กำไรขั้นต้นรวมของเมนูนี้ในช่วงนี้
      x.raiseBy = x.price < 60 ? 5 : 10;                         // ขึ้นราคา 5 ฿ (ของถูก เช่น ข้าวสวย) / 10 ฿
      x.raiseGain = Math.round(x.raiseBy * x.qty * perMonth);    // ขึ้นราคาแล้วขายได้เท่าเดิม → กำไรเพิ่มต่อเดือน
      x.more20 = Math.round(0.2 * x.qty * x.cm * perMonth);      // ขายเพิ่ม 20% → กำไรเพิ่มต่อเดือน
    }
    return { N, Q, popMin, cmAvg };
  };
  let sel, st;
  if (scope === 'groups') {
    sel = all; const g = {};
    for (const k of ['food', 'drink', 'dessert']) { const x = classify(all.filter(i => i.group === k)); g[k] = { n: x.N, qty: x.Q, popMinPct: r2(x.popMin * 100), cmAvg: r2(x.cmAvg) }; }
    st = { N: all.length, Q: all.reduce((a, x) => a + x.qty, 0), popMin: 0, cmAvg: 0, groups: g };
  } else {
    sel = scope === 'all' ? all : scope.startsWith('cat:') ? all.filter(x => x.cat === scope.slice(4)) : all.filter(x => x.group === scope);
    st = classify(sel);
  }
  const N = st.N, Q = st.Q, popMin = st.popMin, cmAvg = st.cmAvg;
  const gp = sel.reduce((a, x) => a + x.gp, 0), sales = sel.reduce((a, x) => a + x.amount, 0);
  const inScope = m => scope === 'all' || scope === 'groups' || (scope.startsWith('cat:') ? m.category === scope.slice(4) : meGroup(m.category) === scope);
  return { from, to, days, scope, scopes, cats, n: N, qty: Q, popMinPct: r2(popMin * 100), cmAvg: r2(cmAvg), perMonth: r2(perMonth), ...(st.groups ? { groups: st.groups } : {}),
    foodPct: Math.round(pct * 100), foodPctSet: setPct, sales: r2(sales), gp: r2(gp), gpPct: sales ? Math.round(gp / sales * 100) : null,
    coverage: { recipe: sel.filter(x => x.costSrc === 'recipe').length, est: sel.filter(x => x.costSrc !== 'recipe').length },
    unsold: data.menu.filter(m => m.available !== false && inScope(m) && !all.some(x => x.name === m.name)).length,
    items: sel.sort((a, b) => b.gp - a.gp) };
}

// "2,400 กรัม" → "2.4 กก." · "1,500 มล." → "1.5 ลิตร"
// นับเป็นชิ้น (ตัว ขวด ฟอง …) → จำนวนเต็ม · เผื่อ (up) ปัดขึ้น
function amtTxt(q, unit, up) {
  if (!['กรัม', 'กก.', 'มล.', 'ลิตร'].includes(unit)) return (up ? Math.ceil(q - 0.05) : Math.max(q > 0 ? 1 : 0, Math.round(q))).toLocaleString('en-US') + ' ' + unit;
  if (unit === 'กรัม' && q >= 1000) return (Math.round(q / 100) / 10).toLocaleString('en-US') + ' กก.';
  if (unit === 'มล.' && q >= 1000) return (Math.round(q / 100) / 10).toLocaleString('en-US') + ' ลิตร';
  return (q >= 10 ? Math.round(q) : Math.round(q * 10) / 10).toLocaleString('en-US') + ' ' + unit;
}

const FC_CONF = { high: 'สูง', mid: 'กลาง', low: 'ต่ำ' };
// ข้อความ LINE: พรุ่งนี้ + รายการเตรียมของ
function forecastLines(k) {
  // ส่งหลังปิดร้าน → นับวันนี้เป็นวันที่จบแล้ว · ดูตัวอย่างระหว่างวัน → ยังไม่นับวันนี้ (ยอดยังไม่ครบ)
  const start = addDays(k, 1), asOf = k < dayKey(Date.now()) || lineTimePassed() ? start : k;
  const r = forecastRange(start, 1, asOf), f = r.days[0], dt = new Date(start + 'T00:00:00');
  const fmt = n => Number(n || 0).toLocaleString('en-US'), head = `🔮 พรุ่งนี้ วัน${TH_DAY[dt.getDay()]} ${dt.getDate()} ${TH_MON[dt.getMonth()]}`;
  if (f.none) return [];
  if (f.closed) return [head, `ปกติร้านปิด (ปิด ${f.closedN} จาก ${f.n} สัปดาห์ล่าสุด)`];
  const L = [head, `คาดว่าขาย ~${fmt(f.sales)} ฿ (${fmt(f.low)}–${fmt(f.high)}) · ~${f.bills} บิล · ~${f.dishes} จาน`];
  if (f.tag && f.tag !== 'normal') L.push(`${f.tag === 'busy' ? '🔥 ยุ่ง/ขายดีกว่าปกติ' : '🧊 เงียบกว่าปกติ'} ${Math.abs(f.pct)}% (ปกติ ${fmt(r.normal.sales)} ฿/วัน)`);
  if (f.peak?.v) L.push(`⏰ ช่วงยุ่ง ${f.peak.from}:00–${f.peak.to}:59 (~${f.peak.share}% ของยอด)`);
  if (f.wx) L.push(`${f.wx.icon || '🌤'} ${f.wx.prob != null ? `ฝน ${f.wx.prob}%` : f.wx.rain != null ? `ฝน ${f.wx.rain} มม.` : ''}${f.wx.tmax != null ? ` · ${Math.round(f.wx.tmax)}°` : ''}${f.wxAdj ? ` · วันฝนตกปกติยอด${r.rain.pct < 0 ? 'ลด' : 'เพิ่ม'} ${Math.abs(r.rain.pct)}% (คิดรวมแล้ว ${f.wxAdj > 0 ? '+' : ''}${f.wxAdj}%)` : ''}`);
  const prep = f.prep.length ? f.prep : f.items.slice(0, 6).map(x => ({ name: x.name, qty: x.qty, hi: x.hi, by: {} }));
  if (prep.length) {
    L.push('🧺 เตรียมของ (คาด · เผื่อ)');
    for (const p of prep) {
      const by = Object.entries(p.by).sort((a, b) => b[1] - a[1]), short = n => n.replace(p.name, '').trim() || n;
      const detail = by.length > 1 && !p.sized ? ` (${by.slice(0, 4).map(([n, q]) => `${short(n)} ${q}`).join(' · ')})` : '';
      L.push(`• ${p.name} ~${p.qty}${p.hi > p.qty ? ` · เผื่อ ${p.hi}` : ''}${detail}`);
      if (p.sized) by.slice(0, 6).forEach(([n, q]) => L.push(`   · ${short(n)} ~${q}`));
    }
  }
  if (f.use?.length) L.push('🥬 วัตถุดิบ', ...f.use.map(u => `• ${u.name} ~${amtTxt(u.qty, u.unit)}${u.hi > u.qty * 1.05 ? ` · เผื่อ ${amtTxt(u.hi, u.unit, true)}` : ''}`));
  const acc = fcAccuracy(asOf);
  L.push(`ความแม่น${FC_CONF[f.conf]}${acc?.mape != null ? ` (ย้อนหลัง ${acc.n} วัน คลาดเฉลี่ย ±${acc.mape}%)` : ''} · ${f.basis === 'dow' ? `ดูจากวัน${TH_DAY[f.dow]} ${f.n} สัปดาห์ก่อน` : 'ข้อมูลวันนี้ของสัปดาห์ยังน้อย ใช้ค่าเฉลี่ยทุกวัน'}${Math.abs(f.trend) >= 3 ? ` · ช่วงนี้ขาย${f.trend > 0 ? 'ดีขึ้น' : 'ลดลง'} ${Math.abs(f.trend)}%` : ''}`);
  return L;
}
// ข้อความ LINE รายสัปดาห์: 7 วันถัดไป วันไหนยุ่ง/เงียบ
function weekAheadLines(start) {
  const r = forecastRange(start, 7, start), DOW = ['อา.', 'จ.', 'อ.', 'พ.', 'พฤ.', 'ศ.', 'ส.'], fmt = n => Number(n || 0).toLocaleString('en-US');
  if (!r.normal || r.days.every(f => f.none)) return [];
  const L = [`🔮 ${start > dayKey(Date.now()) ? 'สัปดาห์หน้า' : 'สัปดาห์นี้'} (คาดการณ์ · ปกติ ~${fmt(r.normal.sales)} ฿/วัน)`];
  const open = r.days.filter(f => !f.none && !f.closed), top = [...open].sort((a, b) => b.sales - a.sales)[0];
  for (const f of r.days) {
    const dt = new Date(f.date + 'T00:00:00'), d = `${DOW[f.dow]} ${dt.getDate()} ${TH_MON[dt.getMonth()]}`;
    if (f.none) L.push(`${d} · ข้อมูลไม่พอ`);
    else if (f.closed) L.push(`${d} · ปกติปิด`);
    else L.push(`${d} ~${fmt(f.sales)} ฿ ${f.pct >= 0 ? '▲' : '▼'}${Math.abs(f.pct)}%${f.tag === 'busy' ? ' 🔥' : f.tag === 'quiet' ? ' 🧊' : ''}${f === top && f.tag === 'busy' ? ' ยุ่งสุด' : ''}`);
  }
  const busy = open.filter(f => f.tag === 'busy'), quiet = open.filter(f => f.tag === 'quiet');
  if (busy.length) L.push(`👉 วันยุ่ง: ${busy.map(f => DOW[f.dow]).join(' ')} · เตรียมของ/คนเพิ่ม`);
  if (quiet.length) L.push(`👉 วันเงียบ: ${quiet.map(f => DOW[f.dow]).join(' ')} · ลดของสด/ทำโปรได้`);
  return L;
}

// ช่วงล่าสุดที่จบไปแล้ว (นับตามวันขาย) · สัปดาห์ = จันทร์–อาทิตย์ · ถึงเวลาส่งของวันอาทิตย์/วันสิ้นเดือนแล้ว = นับช่วงนั้นด้วย
function lastPeriod(kind, k = dayKey(Date.now()), passed = lineTimePassed()) {
  if (kind === 'week') {
    const dow = new Date(k + 'T00:00:00').getDay();
    const to = dow === 0 && passed ? k : addDays(k, -(dow || 7));
    return { from: addDays(to, -6), to };
  }
  const lastDay = addDays(k, 1).endsWith('-01');
  const to = lastDay && passed ? k : addDays(k.slice(0, 8) + '01', -1);
  return { from: to.slice(0, 8) + '01', to };
}
// ถึงเวลาส่งของวันขายนี้หรือยัง (เทียบตามลำดับในวันขาย: ตัดรอบตี 5 ส่ง 01:00 = หลังปิดร้านคืนนั้น)
// 🥬 วัตถุดิบที่ใช้ (ตามสูตรที่ หลังร้าน › วัตถุดิบ) + ต้นทุน (ราคาต่อหน่วยที่ใส่เอง) · หลายวัน = รวม + เฉลี่ยต่อวัน
function ingLines(from, to) {
  if (!(data.ingredients || []).length) return ['🥬 วัตถุดิบที่ใช้', 'ยังไม่ได้ตั้งวัตถุดิบ (หลังร้าน › วัตถุดิบ)'];
  const r = usageReport(from, to), fmt = n => Number(n || 0).toLocaleString('en-US');
  const used = r.list.filter(g => g.total > 0);
  if (!used.length) return ['🥬 วัตถุดิบที่ใช้', 'ยังไม่มีการใช้วัตถุดิบในช่วงนี้'];
  const multi = r.days > 1; let cost = 0, miss = 0;
  const rows = used.map(g => ({ g, c: g.cost ? g.total * g.cost : null })).sort((a, b) => (b.c || 0) - (a.c || 0) || b.g.total - a.g.total);
  const L = [multi ? `🥬 วัตถุดิบที่ใช้ (${r.days} วันที่เปิด)` : '🥬 วัตถุดิบที่ใช้'];
  for (const { g, c } of rows) {
    if (c != null) cost += c; else miss++;
    L.push(`• ${g.name} ${amtTxt(g.total, g.unit)}${multi ? ` · เฉลี่ย ${amtTxt(g.perDay, g.unit)}/วัน` : ''}${c != null ? ` · ฿${fmt(Math.round(c))}` : ''}`);
  }
  if (cost) {
    let sales = 0; for (let k = from; k <= to; k = addDays(k, 1)) sales += dayOf(k).subtotal || 0;
    L.push(`💸 ต้นทุนวัตถุดิบ ~฿${fmt(Math.round(cost))}${sales ? ` (${Math.round(cost / sales * 100)}% ของยอดขาย)` : ''}${miss ? ` · ${miss} รายการยังไม่ได้ใส่ราคา` : ''}`);
  }
  return L;
}
// พยากรณ์เฉพาะส่วนวัตถุดิบที่ต้องเตรียมพรุ่งนี้
function fcIngLines(k) {
  const fl = forecastLines(k), i = fl.indexOf('🥬 วัตถุดิบ');
  if (i < 0) return [];
  let j = i + 1; while (j < fl.length && fl[j].startsWith('•')) j++;
  return [fl[0].replace('🔮 พรุ่งนี้', '🧺 วัตถุดิบที่ต้องเตรียมพรุ่งนี้'), ...fl.slice(i + 1, j)];
}
const lineTitle = () => (['sales', 'pay', 'hour', 'top', 'counts', 'time', 'cancel', 'open'].some(LP) ? 'สรุปยอดขาย' : LP('ing') || LP('fcing') ? 'สรุปวัตถุดิบ' : 'สรุป');
function lineTimePassed(now = new Date(), time = data.settings.line?.time || '23:00') {
  const rel = (h, m) => relH(h) * 60 + m, [sh, sm] = String(time).split(':').map(Number);
  return rel(now.getHours(), now.getMinutes()) >= rel(sh, sm);
}
function lineText(k) {
  const d = dayOf(k), dt = new Date(k + 'T00:00:00'), fmt = n => Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });
  const L = [`${LP('sales') || !LP('ing') ? '📊' : '🥬'} ${lineTitle()} ${data.settings.shopName || ''}`.trim(), `วัน${TH_DAY[dt.getDay()]} ${dt.getDate()} ${TH_MON[dt.getMonth()]} ${dt.getFullYear() + 543}`, ''];
  if (!d.bills) L.push('วันนี้ยังไม่มีบิลที่ปิด');
  else {
    const pv = prevPeriod(k, 1, k), pct = pv.subtotal ? Math.round((d.subtotal - pv.subtotal) / pv.subtotal * 100) : null;
    if (LP('sales')) {
      L.push(`💰 ยอดขาย ${fmt(d.subtotal)} ฿`);
      if (pct != null) L.push(`${pct >= 0 ? '▲' : '▼'} ${Math.abs(pct)}% จากวัน${TH_DAY[dt.getDay()]}ที่แล้ว (${fmt(pv.subtotal)} ฿${pv.partial != null ? ` ถึง ${pv.partial}:59` : ''})`);
      L.push(`🧾 ${d.bills} บิล · เฉลี่ย ${fmt(Math.round(d.subtotal / d.bills))} ฿/บิล · ${d.dishes} จาน`);
      if (d.fee) L.push(`รับจริง ${fmt(d.total)} ฿ (รวมค่าธรรมเนียมบัตร ${fmt(d.fee)} ฿)`);
    }
    if (LP('pay')) {
      L.push('', 'ช่องทางชำระ');
      for (const m of ['cash', 'transfer', 'card']) if (d.billsByMethod[m]) L.push(`• ${PAY_TH[m]} ${fmt(d.byMethod[m])} ฿ (${d.billsByMethod[m]} บิล)`);
    }
    const best = Object.entries(d.byHour).sort((a, b) => b[1] - a[1])[0];
    if (best && LP('hour')) L.push('', `⏰ ช่วงขายดี ${best[0]}:00–${best[0]}:59 · ${fmt(best[1])} ฿`);
    const top = Object.values(d.items).sort((a, b) => b.qty - a.qty || b.amount - a.amount).slice(0, 5);
    if (top.length && LP('top')) L.push('', '🏆 ขายดี', ...top.map((it, i) => [`${i + 1}. ${it.name} × ${it.qty}`, ...sizeLines(it)].join('\n')));
    const cl = LP('counts') ? countLines(k, k) : [];
    if (cl.length) L.push('', ...cl);
    if (LP('ing')) L.push('', ...ingLines(k, k));
    const tl = LP('time') ? timeLines(d) : [];
    if (tl.length) L.push('', ...tl);
  }
  if (d.cancelled.qty && LP('cancel')) L.push('', `❌ ยกเลิก ${d.cancelled.qty} จาน (${fmt(d.cancelled.amount)} ฿)${d.voids?.bills ? ` · ยกเลิกทั้งโต๊ะ ${d.voids.bills} โต๊ะ` : ''}`);
  if (k === dayKey(Date.now()) && LP('open')) {
    const open = data.orders.filter(o => o.status === 'open');
    if (open.length) {
      const due = open.reduce((s, o) => s + data.items.filter(i => i.orderId === o.id && i.status !== 'cancelled').reduce((a, i) => a + i.price * i.qty, 0)
        - (o.payments || []).reduce((a, p) => a + p.amount, 0), 0);
      L.push('', `⚠ ยังเปิดอยู่ ${open.length} โต๊ะ ยอดรอเก็บ ${fmt(r2(due))} ฿ (ยังไม่นับในยอดขาย)`);
    }
  }
  if (LP('forecast')) { const fl = forecastLines(k); if (fl.length) L.push('', ...fl); }
  else if (LP('fcing')) { const fl = fcIngLines(k); if (fl.length) L.push('', ...fl); }
  while (L.length && L[L.length - 1] === '') L.pop();
  return L.filter((x, i) => !(x === '' && L[i - 1] === '')).join('\n');
}
// เวลาครัว / เวลานั่ง (ใช้ทั้งสรุปรายวัน รายสัปดาห์ รายเดือน)
function timeLines(d) {
  const L = [], c = d.cook, st = d.sit;
  if (c?.n) {
    const slow = c.b[3] + c.b[4];
    L.push(`👨‍🍳 ครัวเฉลี่ย ${avgMin(c)} นาที/จาน · ภายใน 15 นาที ${Math.round((c.b[0] + c.b[1]) / c.n * 100)}%${slow ? ` · เกิน 20 นาที ${slow} จาน` : ''}`);
  }
  if (st?.n) L.push(`🪑 ลูกค้านั่งเฉลี่ย ${avgMin(st)} นาที/โต๊ะ (${st.n} โต๊ะ)`);
  return L;
}
// สรุปรายสัปดาห์ / รายเดือน · เทียบสัปดาห์ก่อน / เดือนก่อน (ทั้งเดือน)
function lineRangeText(kind, from, to) {
  const fmt = n => Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });
  const dt = k => new Date(k + 'T00:00:00'), DOW = ['อา.', 'จ.', 'อ.', 'พ.', 'พฤ.', 'ศ.', 'ส.'];
  const short = k => `${DOW[dt(k).getDay()]} ${dt(k).getDate()} ${TH_MON[dt(k).getMonth()]}`;
  const r = buildReport(from, to), d = r.summary, nDays = r.days.length;
  const shop = data.settings.shopName || '';
  const L = kind === 'week'
    ? [`${LP('sales') || !LP('ing') ? '📊' : '🥬'} ${lineTitle()}รายสัปดาห์ ${shop}`.trim(), `${short(from)} – ${short(to)} ${dt(to).getFullYear() + 543}`, '']
    : [`${LP('sales') || !LP('ing') ? '📊' : '🥬'} ${lineTitle()}ประจำเดือน ${shop}`.trim(), `${TH_MON[dt(from).getMonth()]} ${dt(from).getFullYear() + 543} (${nDays} วัน)`, ''];
  if (!d.bills) { L.push(kind === 'week' ? 'สัปดาห์นี้ไม่มีบิลที่ปิด' : 'เดือนนี้ไม่มีบิลที่ปิด'); return L.join('\n'); }
  // ช่วงก่อนหน้า: สัปดาห์ก่อน 7 วัน · เดือนก่อนทั้งเดือน
  const pt = addDays(from, -1), pf = kind === 'week' ? addDays(from, -7) : pt.slice(0, 8) + '01';
  let prev = 0; for (let k = pf; k <= pt; k = addDays(k, 1)) prev = r2(prev + dayOf(k).subtotal);
  if (LP('sales')) {
  L.push(`💰 ยอดขาย ${fmt(d.subtotal)} ฿`);
  if (prev) {
    const pct = Math.round((d.subtotal - prev) / prev * 100);
    L.push(`${pct >= 0 ? '▲' : '▼'} ${Math.abs(pct)}% จาก${kind === 'week' ? 'สัปดาห์ก่อน' : 'เดือน ' + TH_MON[dt(pf).getMonth()]} (${fmt(prev)} ฿)`);
  }
  const open = r.days.filter(x => x.bills);
  L.push(`🧾 ${d.bills} บิล · เฉลี่ย ${fmt(Math.round(d.subtotal / d.bills))} ฿/บิล · ${d.dishes} จาน`);
  L.push(`📅 เปิดขาย ${open.length} วัน · เฉลี่ยวันละ ${fmt(Math.round(d.subtotal / open.length))} ฿`);
  if (d.fee) L.push(`รับจริง ${fmt(d.total)} ฿ (รวมค่าธรรมเนียมบัตร ${fmt(d.fee)} ฿)`);
  if (open.length > 1) {
    const by = [...open].sort((a, b) => b.subtotal - a.subtotal), hi = by[0], lo = by[by.length - 1];
    L.push(`🔝 ขายดีสุด ${short(hi.date)} ${fmt(hi.subtotal)} ฿`, `🔻 ขายน้อยสุด ${short(lo.date)} ${fmt(lo.subtotal)} ฿`);
  }
  // วันในสัปดาห์ที่ขายดี (รายเดือน: เฉลี่ยต่อวัน)
  if (kind === 'month') {
    const w = Array.from({ length: 7 }, () => ({ s: 0, n: 0 }));
    for (const x of open) { const a = w[dt(x.date).getDay()]; a.s += x.subtotal; a.n++; }
    const best = w.map((a, i) => ({ i, avg: a.n ? a.s / a.n : 0 })).sort((a, b) => b.avg - a.avg)[0];
    if (best.avg) L.push(`📆 วัน${TH_DAY[best.i]}ขายดีที่สุด เฉลี่ย ${fmt(Math.round(best.avg))} ฿/วัน`);
  }
  }
  if (LP('pay')) {
    L.push('', 'ช่องทางชำระ');
    for (const m of ['cash', 'transfer', 'card']) if (d.billsByMethod[m]) L.push(`• ${PAY_TH[m]} ${fmt(d.byMethod[m])} ฿ (${d.billsByMethod[m]} บิล)`);
  }
  const best = Object.entries(d.byHour).sort((a, b) => b[1] - a[1])[0];
  if (best && LP('hour')) L.push('', `⏰ ช่วงขายดี ${best[0]}:00–${best[0]}:59 (รวม ${fmt(best[1])} ฿)`);
  const top = d.items_list.sort((a, b) => b.qty - a.qty || b.amount - a.amount).slice(0, 10);
  if (top.length && LP('top')) L.push('', '🏆 ขายดี', ...top.map((it, i) => [`${i + 1}. ${it.name} × ${it.qty}`, ...sizeLines(it)].join('\n')));
  const cl = LP('counts') ? countLines(from, to) : [];
  if (cl.length) L.push('', ...cl);
  if (LP('ing')) L.push('', ...ingLines(from, to));
  const tl = LP('time') ? timeLines(d) : [];
  if (tl.length) L.push('', ...tl);
  if (d.cancelled.qty && LP('cancel')) L.push('', `❌ ยกเลิก ${d.cancelled.qty} จาน (${fmt(d.cancelled.amount)} ฿)${d.voids?.bills ? ` · ยกเลิกทั้งโต๊ะ ${d.voids.bills} โต๊ะ` : ''}`);
  if (kind === 'week' && LP('forecast')) { const wl = weekAheadLines(addDays(to, 1)); if (wl.length) L.push('', ...wl); }
  while (L.length && L[L.length - 1] === '') L.pop();
  return L.filter((x, i) => !(x === '' && L[i - 1] === '')).join('\n');
}
// ข้อความตามชนิด: day (วันนี้) · week (สัปดาห์ล่าสุดที่จบแล้ว) · month (เดือนล่าสุดที่จบแล้ว)
function lineTextOf(kind, k = dayKey(Date.now())) {
  if (kind === 'week' || kind === 'month') { const p = lastPeriod(kind, k, true); return lineRangeText(kind, p.from, p.to); }
  return lineText(k);
}
// ================= สรุป LINE แบบการ์ด (Flex Message) · test-1.74 =================
// settings.line.style = 'text' (เดิม) | 'card' · ใช้ "เนื้อหาที่ส่ง" (LP) เดียวกับแบบตัวหนังสือ · สร้างการ์ดไม่ได้ → ส่งแบบตัวหนังสือแทน
const FX = {
  t: (text, o = {}) => ({ type: 'text', text: String(text == null || text === '' ? ' ' : text).slice(0, 2000), wrap: true, ...o }),
  box: (layout, contents, o = {}) => ({ type: 'box', layout, contents, ...o }),
  sep: () => ({ type: 'separator', margin: 'none', color: '#E6EAF0' }),
  sec: (title, rows, o = {}) => ({ type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '14px', paddingTop: '10px', paddingBottom: '10px',
    contents: [{ type: 'text', text: title, size: 'xs', weight: 'bold', color: '#5A6572', wrap: true }, ...rows], ...o }),
  row: (l, r, o = {}) => ({ type: 'box', layout: 'horizontal', contents: [{ type: 'text', text: String(l || ' '), size: 'sm', flex: 3, wrap: true, color: o.lc || '#1F2328' },
    { type: 'text', text: String(r || ' '), size: 'sm', flex: 2, align: 'end', weight: 'bold', wrap: true, color: o.rc || '#1F2328' }] }),
  // แถบแนวนอน (สัดส่วน 0–1)
  bar: (frac, color) => ({ type: 'box', layout: 'vertical', height: '7px', backgroundColor: '#EEF1F5', cornerRadius: '4px',
    contents: [{ type: 'box', layout: 'vertical', contents: [], height: '7px', width: Math.max(2, Math.round(Math.min(1, frac) * 100)) + '%', backgroundColor: color, cornerRadius: '4px' }] }),
};
const fxFmt = n => Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });
function fxHeader(title, sub, ing) {
  return FX.box('vertical', [FX.t(title, { size: 'xs', weight: 'bold', color: ing ? '#A8E6C0' : '#FFB37A' }), FX.t(sub, { size: 'md', weight: 'bold', color: '#FFFFFF' })],
    { backgroundColor: ing ? '#1D5A3A' : '#1E2A36', paddingAll: '14px', paddingTop: '12px', paddingBottom: '12px' });
}
function fxSales(total, pct, pctTxt, stats, fee) {
  const rows = [FX.t(fxFmt(total) + ' ฿', { size: '3xl', weight: 'bold' })];
  // ป้าย ▲▼ เท่าความยาวข้อความ (กล่องสี flex 0 + ที่ว่างด้านขวา)
  if (pct != null) rows.push(FX.box('horizontal', [FX.box('vertical', [FX.t(`${pct >= 0 ? '▲' : '▼'} ${Math.abs(pct)}% ${pctTxt}`, { size: 'xs', weight: 'bold', color: pct >= 0 ? '#0F7A3E' : '#B42318', wrap: false })],
    { backgroundColor: pct >= 0 ? '#DDF4E6' : '#FDE4E1', cornerRadius: '6px', paddingStart: '7px', paddingEnd: '7px', paddingTop: '1px', paddingBottom: '1px', flex: 0 }), FX.box('vertical', [], { flex: 1 })]));
  rows.push(FX.box('horizontal', stats.map(([l, v]) => FX.box('vertical', [FX.t(l, { size: 'xxs', color: '#5A6572' }), FX.t(v, { size: 'md', weight: 'bold' })],
    { backgroundColor: '#F3F5F8', cornerRadius: '8px', paddingAll: '7px', flex: 1 })), { spacing: 'sm', margin: 'md' }));
  if (fee) rows.push(FX.t(`รับจริง ${fxFmt(fee.total)} ฿ (รวมค่าธรรมเนียมบัตร ${fxFmt(fee.fee)} ฿)`, { size: 'xs', color: '#5A6572' }));
  return FX.box('vertical', rows, { paddingAll: '14px', spacing: 'xs' });
}
function fxPay(d) {
  const C = { cash: '#E8590C', transfer: '#2B7BB9', card: '#7B61C9' }, tot = ['cash', 'transfer', 'card'].reduce((a, m) => a + (d.byMethod[m] || 0), 0);
  const ms = ['cash', 'transfer', 'card'].filter(m => d.billsByMethod[m]);
  if (!ms.length || !tot) return null;
  return FX.sec('ช่องทางชำระ', [
    FX.box('horizontal', ms.map(m => FX.box('vertical', [], { width: Math.max(3, Math.round(d.byMethod[m] / tot * 100)) + '%', height: '10px', backgroundColor: C[m] })), { cornerRadius: '5px', height: '10px' }),
    ...ms.map(m => FX.box('horizontal', [FX.box('vertical', [], { width: '9px', height: '9px', backgroundColor: C[m], cornerRadius: '5px', offsetTop: '4px' }),
      FX.t(`${PAY_TH[m]} ${fxFmt(d.byMethod[m])} ฿ (${d.billsByMethod[m]} บิล)`, { size: 'xs', margin: 'sm', color: '#3A4450' })]))]);
}
// กราฟแท่งแนวตั้ง: [[ป้าย, ค่า]] · แท่งสูงสุดสีเข้ม
function fxBars(title, pts) {
  const mx = Math.max(...pts.map(p => p[1]), 0);
  if (!mx || pts.length < 2) return null;
  const many = pts.length > 14;
  return FX.sec(title, [
    FX.box('horizontal', pts.map(([, v]) => FX.box('vertical', [FX.box('vertical', [], { height: Math.max(3, Math.round(v / mx * 100)) + '%', backgroundColor: v === mx ? '#E8590C' : '#F7C6A3', cornerRadius: '2px' })],
      { justifyContent: 'flex-end', flex: 1, height: '60px' })), { spacing: many ? 'none' : 'xs', height: '60px' }),
    FX.box('horizontal', pts.map(([l], i) => FX.t(many && i % 5 ? ' ' : l, { size: 'xxs', color: '#5A6572', align: 'center', flex: 1, wrap: false })), { spacing: many ? 'none' : 'xs' })]);
}
function fxIng(from, to, big) {
  if (!(data.ingredients || []).length) return [FX.sec('วัตถุดิบที่ใช้', [FX.t('ยังไม่ได้ตั้งวัตถุดิบ (หลังร้าน › วัตถุดิบ)', { size: 'sm', color: '#5A6572' })])];
  const r = usageReport(from, to), used = r.list.filter(g => g.total > 0), multi = r.days > 1;
  if (!used.length) return [FX.sec('วัตถุดิบที่ใช้', [FX.t('ยังไม่มีการใช้วัตถุดิบในช่วงนี้', { size: 'sm', color: '#5A6572' })])];
  const rows = used.map(g => ({ g, c: g.cost ? g.total * g.cost : null })).sort((a, b) => (b.c || 0) - (a.c || 0) || b.g.total - a.g.total);
  const cost = rows.reduce((a, x) => a + (x.c || 0), 0), miss = rows.filter(x => x.c == null).length, mxc = Math.max(...rows.map(x => x.c || 0), 0);
  let sales = 0; for (let k = from; k <= to; k = addDays(k, 1)) sales += dayOf(k).subtotal || 0;
  const pct = cost && sales ? Math.round(cost / sales * 100) : null, out = [];
  if (big && cost) out.push(FX.box('horizontal', [
    FX.box('vertical', [FX.t(multi ? `ต้นทุนวัตถุดิบ (${r.days} วัน)` : 'ต้นทุนวัตถุดิบวันนี้', { size: 'xs', color: '#5A6572' }), FX.t('~' + fxFmt(Math.round(cost)) + ' ฿', { size: 'xxl', weight: 'bold' })], { flex: 3 }),
    ...(pct != null ? [FX.box('vertical', [FX.t(pct + '% ของยอดขาย', { size: 'xs', weight: 'bold', color: '#8A4B00', align: 'center' })], { backgroundColor: '#FFF1D6', cornerRadius: '6px', paddingAll: '5px', flex: 2, justifyContent: 'center' })] : [])],
    { paddingAll: '14px', spacing: 'md', alignItems: 'center' }), FX.sep());
  const list = rows.slice(0, 10).map(({ g, c }) => c != null
    ? FX.box('vertical', [FX.row(g.name, `${amtTxt(g.total, g.unit)} · ${fxFmt(Math.round(c))} ฿`), FX.bar(mxc ? c / mxc : 0, '#2E9D5E'),
      ...(multi ? [FX.t(`เฉลี่ย ${amtTxt(g.perDay, g.unit)}/วัน`, { size: 'xxs', color: '#5A6572' })] : [])], { spacing: 'xs' })
    : FX.row(g.name, `${amtTxt(g.total, g.unit)} · ยังไม่ใส่ราคา`, { lc: '#5A6572', rc: '#5A6572' }));
  if (rows.length > 10) list.push(FX.t(`และอีก ${rows.length - 10} รายการ`, { size: 'xs', color: '#5A6572' }));
  const head = big || !cost ? (multi ? `ใช้ไป ${r.days} วัน` : 'ใช้ไปวันนี้') : `วัตถุดิบที่ใช้ · ต้นทุน ~${fxFmt(Math.round(cost))} ฿${pct != null ? ` (${pct}%)` : ''}`;
  out.push(FX.sec(head, [...list, ...(miss && cost ? [FX.t(`${miss} รายการยังไม่ได้ใส่ราคา`, { size: 'xxs', color: '#5A6572' })] : [])]));
  return out;
}
// บรรทัดข้อความ (จากแบบตัวหนังสือ) → กล่องท้ายการ์ด
const fxStrip = s => String(s).replace(/^[\u{1F300}-\u{1FAFF}☀-➿️⚠❌🔮🧺🥬👉👨‍🍳🪑⏰📋]+\s*/u, '');
function fxFoot(lines, bg, fg) {
  if (!lines.length) return null;
  return FX.box('vertical', [FX.t(fxStrip(lines[0]), { size: 'xs', weight: 'bold', color: fg }), ...lines.slice(1).map(l => FX.t(fxStrip(l).replace(/^•\s*/, '• '), { size: 'sm', color: '#1F2328' }))],
    { backgroundColor: bg, paddingAll: '14px', paddingTop: '10px', paddingBottom: '10px', spacing: 'xs' });
}
function fxText(title, lines) { return lines.length ? FX.sec(title, lines.map(l => FX.t(fxStrip(l), { size: 'sm' }))) : null; }
function fxBubble(parts) {
  const body = []; parts.filter(Boolean).forEach((p, i) => { if (i && !p.backgroundColor) body.push(FX.sep()); body.push(p); });
  return { type: 'bubble', size: 'mega', header: parts.header, body: FX.box('vertical', body, { paddingAll: '0px' }) };
}
function lineFlexDay(k) {
  const d = dayOf(k), dt = new Date(k + 'T00:00:00'), dateTxt = `วัน${TH_DAY[dt.getDay()]} ${dt.getDate()} ${TH_MON[dt.getMonth()]} ${dt.getFullYear() + 543}`;
  const ingOnly = !LP('sales') && (LP('ing') || LP('fcing')), P = [];
  if (!d.bills) P.push(FX.sec(' ', [FX.t('วันนี้ยังไม่มีบิลที่ปิด', { size: 'md', weight: 'bold' })]));
  else {
    if (LP('sales')) {
      const pv = prevPeriod(k, 1, k), pct = pv.subtotal ? Math.round((d.subtotal - pv.subtotal) / pv.subtotal * 100) : null;
      P.push(fxSales(d.subtotal, pct, `จาก${TH_DAY[dt.getDay()]}ที่แล้ว`, [['บิล', String(d.bills)], ['เฉลี่ย/บิล', fxFmt(Math.round(d.subtotal / d.bills)) + ' ฿'], ['จาน', String(d.dishes)]], d.fee ? d : null));
    }
    if (LP('pay')) P.push(fxPay(d));
    if (LP('hour')) {
      const hs = Object.keys(d.byHour).map(Number).filter(h => d.byHour[h] > 0);
      if (hs.length) {
        const ord = hs.sort((a, b) => relH(a) - relH(b)), pts = [];
        for (let h = ord[0], n = 0; n < 24; h = (h + 1) % 24, n++) { pts.push([String(h), d.byHour[h] || 0]); if (h === ord[ord.length - 1]) break; }
        const best = Object.entries(d.byHour).sort((a, b) => b[1] - a[1])[0];
        P.push(fxBars(`ยอดรายชั่วโมง · ขายดีสุด ${best[0]}:00 (${fxFmt(best[1])} ฿)`, pts));
      }
    }
    if (LP('top')) { const top = Object.values(d.items).sort((a, b) => b.qty - a.qty || b.amount - a.amount).slice(0, 5);
      if (top.length) P.push(FX.sec('ขายดี', top.flatMap((it, i) => [FX.row(`${i + 1}. ${it.name}`, '× ' + it.qty), ...sizeRows(it).map(([l, q]) => FX.row('    · ' + l, String(q), { lc: '#5A6572', rc: '#5A6572' }))]))); }
    if (LP('counts')) { const cl = countLines(k, k); if (cl.length) P.push(fxText('จำนวนที่ขาย', cl.slice(1))); }
    if (LP('ing')) P.push(...fxIng(k, k, ingOnly));
    if (LP('time')) P.push(fxText('เวลาครัว / เวลานั่ง', timeLines(d)));
  }
  if (d.cancelled.qty && LP('cancel')) P.push(fxText('ยกเลิก', [`${d.cancelled.qty} จาน (${fxFmt(d.cancelled.amount)} ฿)${d.voids?.bills ? ` · ยกเลิกทั้งโต๊ะ ${d.voids.bills} โต๊ะ` : ''}`]));
  if (k === dayKey(Date.now()) && LP('open')) {
    const open = data.orders.filter(o => o.status === 'open');
    if (open.length) { const due = open.reduce((s, o) => s + data.items.filter(i => i.orderId === o.id && i.status !== 'cancelled').reduce((a, i) => a + i.price * i.qty, 0) - (o.payments || []).reduce((a, p) => a + p.amount, 0), 0);
      P.push(fxText('ยังเปิดอยู่', [`${open.length} โต๊ะ ยอดรอเก็บ ${fxFmt(r2(due))} ฿ (ยังไม่นับในยอดขาย)`])); }
  }
  if (LP('forecast')) P.push(fxFoot(forecastLines(k), '#FFF4EC', '#B4430A'));
  else if (LP('fcing')) P.push(fxFoot(fcIngLines(k), '#EAF6EF', '#1D5A3A'));
  P.header = fxHeader(lineTitle(), dateTxt, ingOnly);
  const alt = ingOnly ? (() => { const r = usageReport(k, k); const c = r.list.reduce((a, g) => a + (g.cost ? g.total * g.cost : 0), 0); return `${lineTitle()} ${dt.getDate()} ${TH_MON[dt.getMonth()]}${c ? ` · ต้นทุน ~${fxFmt(Math.round(c))} ฿` : ''}`; })()
    : `${lineTitle()} ${dt.getDate()} ${TH_MON[dt.getMonth()]}${d.bills && LP('sales') ? ` · ${fxFmt(d.subtotal)} ฿` : ''}`;
  return { type: 'flex', altText: alt.slice(0, 400), contents: fxBubble(P) };
}
function lineFlexRange(kind, from, to) {
  const dt = k => new Date(k + 'T00:00:00'), short = k => `${dt(k).getDate()} ${TH_MON[dt(k).getMonth()]}`;
  const r = buildReport(from, to), d = r.summary, ingOnly = !LP('sales') && LP('ing'), P = [];
  const sub = kind === 'week' ? `${short(from)} – ${short(to)} ${dt(to).getFullYear() + 543}` : `${TH_MON[dt(from).getMonth()]} ${dt(from).getFullYear() + 543}`;
  if (!d.bills) P.push(FX.sec(' ', [FX.t(kind === 'week' ? 'สัปดาห์นี้ไม่มีบิลที่ปิด' : 'เดือนนี้ไม่มีบิลที่ปิด', { size: 'md', weight: 'bold' })]));
  else {
    const open = r.days.filter(x => x.bills);
    if (LP('sales')) {
      const pt = addDays(from, -1), pf = kind === 'week' ? addDays(from, -7) : pt.slice(0, 8) + '01';
      let prev = 0; for (let k = pf; k <= pt; k = addDays(k, 1)) prev = r2(prev + dayOf(k).subtotal);
      P.push(fxSales(d.subtotal, prev ? Math.round((d.subtotal - prev) / prev * 100) : null, kind === 'week' ? 'จากสัปดาห์ก่อน' : 'จากเดือนก่อน',
        [['บิล', String(d.bills)], ['เฉลี่ย/วัน', fxFmt(Math.round(d.subtotal / Math.max(1, open.length))) + ' ฿'], ['เปิดขาย', open.length + ' วัน']], d.fee ? d : null));
      P.push(fxBars('ยอดรายวัน', r.days.map(x => [String(dt(x.date).getDate()), x.subtotal || 0])));
    }
    if (LP('pay')) P.push(fxPay(d));
    if (LP('hour')) { const best = Object.entries(d.byHour).sort((a, b) => b[1] - a[1])[0]; if (best) P.push(fxText('ช่วงขายดี', [`${best[0]}:00–${best[0]}:59 (รวม ${fxFmt(best[1])} ฿)`])); }
    if (LP('top')) { const top = d.items_list.sort((a, b) => b.qty - a.qty || b.amount - a.amount).slice(0, 10);
      if (top.length) P.push(FX.sec('ขายดี', top.flatMap((it, i) => [FX.row(`${i + 1}. ${it.name}`, '× ' + it.qty), ...sizeRows(it).map(([l, q]) => FX.row('    · ' + l, String(q), { lc: '#5A6572', rc: '#5A6572' }))]))); }
    if (LP('counts')) { const cl = countLines(from, to); if (cl.length) P.push(fxText('จำนวนที่ขาย', cl.slice(1))); }
    if (LP('ing')) P.push(...fxIng(from, to, ingOnly));
    if (LP('time')) P.push(fxText('เวลาครัว / เวลานั่ง', timeLines(d)));
    if (d.cancelled.qty && LP('cancel')) P.push(fxText('ยกเลิก', [`${d.cancelled.qty} จาน (${fxFmt(d.cancelled.amount)} ฿)${d.voids?.bills ? ` · ยกเลิกทั้งโต๊ะ ${d.voids.bills} โต๊ะ` : ''}`]));
  }
  if (kind === 'week' && LP('forecast')) P.push(fxFoot(weekAheadLines(addDays(to, 1)), '#FFF4EC', '#B4430A'));
  const title = lineTitle() + (kind === 'week' ? 'รายสัปดาห์' : 'ประจำเดือน');
  P.header = fxHeader(title, sub, ingOnly);
  return { type: 'flex', altText: `${title} ${sub}${d.bills && LP('sales') ? ` · ${fxFmt(d.subtotal)} ฿` : ''}`.slice(0, 400), contents: fxBubble(P) };
}
function lineFlexOf(kind, k = dayKey(Date.now()), period) {
  if (kind === 'week' || kind === 'month') { const p = period || lastPeriod(kind, k, true); return lineFlexRange(kind, p.from, p.to); }
  return lineFlexDay(k);
}
function linePost(token, to, text) {
  // text = ข้อความ หรือรายการข้อความ LINE (การ์ด Flex + ข้อความ) ไม่เกิน 5 อัน
  const messages = (Array.isArray(text) ? text : [text]).map(m => (typeof m === 'string' ? { type: 'text', text: m } : m)).slice(0, 5);
  const body = JSON.stringify(to ? { to, messages } : { messages });
  return new Promise((ok, fail) => {
    const req = https.request({ host: 'api.line.me', path: to ? '/v2/bot/message/push' : '/v2/bot/message/broadcast', method: 'POST', timeout: 15000,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, 'Content-Length': Buffer.byteLength(body) } }, res => {
      let t = ''; res.on('data', c => (t += c));
      res.on('end', () => {
        if (res.statusCode === 200) return ok();
        let msg = t; try { msg = JSON.parse(t).message || t; } catch {}
        fail(new Error(res.statusCode === 401 ? 'โทเค็นไม่ถูกต้อง (Channel access token)' : res.statusCode === 429 ? 'ใช้โควตาข้อความ LINE ของเดือนนี้หมดแล้ว' : `LINE ตอบกลับ ${res.statusCode}: ${msg}`));
      });
    });
    req.on('timeout', () => req.destroy(new Error('ติดต่อ LINE ไม่ได้ (เครื่องหลักต่อเน็ตหรือยัง?)')));
    req.on('error', e => fail(e.code ? new Error('ติดต่อ LINE ไม่ได้ (เครื่องหลักต่อเน็ตหรือยัง?) · ' + e.code) : e));
    req.end(body);
  });
}
// parts = เนื้อหาของรอบส่งเพิ่ม (ไม่ระบุ = ตั้งค่าหลัก)
async function sendLine(k, kind = 'day', period, parts) {
  const L = data.settings.line || {};
  if (!L.token) throw new Error('ยังไม่ได้ใส่ Channel access token');
  const withParts = f => { const prev = linePartsOvr; if (parts) linePartsOvr = parts; try { return f(); } finally { linePartsOvr = prev; } };
  let text = withParts(() => (period ? lineRangeText(kind, period.from, period.to) : lineTextOf(kind, k)));
  // แนบบทวิเคราะห์ AI (ตั้งที่หลังร้าน › AI) · AI ล่ม/ไม่มีคีย์ = ส่งแบบเดิม
  let note = '';
  if ((kind === 'day' || kind === 'week') && withParts(() => LP('ai'))) {
    const pr = period || (kind === 'week' ? lastPeriod('week', k, true) : { from: k, to: k });
    note = await AI.lineNote(kind, pr.from, pr.to);
    if (note) text += '\n\n' + note;
  }
  // แบบการ์ด: การ์ด + บทวิเคราะห์ AI เป็นข้อความต่อท้าย · สร้างการ์ดไม่ได้ หรือ LINE ไม่รับการ์ด → ส่งตัวหนังสือแทน
  if (L.style === 'card') {
    let flex = null;
    try { flex = withParts(() => lineFlexOf(kind, k, period)); if (JSON.stringify(flex).length > 29000) flex = null; } catch (e) { console.log('สร้างการ์ด LINE ไม่ได้: ' + e.message); }
    if (flex) {
      try { await linePost(L.token, L.to, note ? [flex, note.slice(0, 4900)] : [flex]); return; }
      catch (e) { if (!/LINE ตอบกลับ 400/.test(e.message)) throw e; console.log('LINE ไม่รับการ์ด ส่งตัวหนังสือแทน: ' + e.message); }
    }
  }
  await linePost(L.token, L.to, text.slice(0, 4900));
}
// ---------- แจ้งเตือนทันที ----------
// kind: printer = เครื่องพิมพ์พิมพ์ไม่ออก/กลับมาได้ · standby = เครื่องสำรองหลุด/กลับมา · takeover = เครื่องสำรองรับงานแทน · void = ยกเลิกทั้งโต๊ะ
// ส่งจากเครื่องหลักเท่านั้น · ส่งไม่สำเร็จจดไว้ใน alertErr (ไม่ลองซ้ำ จะได้ไม่ส่งเรื่องเก่าทีหลัง)
function lineAlert(kind, text) {
  const L = data.settings.line;
  if (!L?.token || role.role !== 'main' || L.alerts?.[kind] === false) return;
  const t = new Date(), hm = String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0');
  linePost(L.token, L.to, `${text}\n— ${data.settings.shopName || 'ED POS'} · ${hm} น.`)
    .then(() => { if (L.alertErr) { L.alertErr = ''; save(); broadcast(); } })
    .catch(e => { L.alertErr = e.message; console.log('แจ้งเตือน LINE ไม่สำเร็จ: ' + e.message); save(); broadcast(); });
}
// เครื่องพิมพ์: แจ้งครั้งเดียวต่อการเสียหนึ่งรอบ (พิมพ์ไม่ออก → แจ้ง · พิมพ์ได้อีก → แจ้งว่ากลับมาแล้ว) · เสียซ้ำภายใน 10 นาทีไม่แจ้งซ้ำ
const prnState = {};
function printerResult(id, err) {
  const st = prnState[id] || (prnState[id] = { down: false, at: 0 });
  // นับพิมพ์สำเร็จ/ไม่สำเร็จรายวัน + เหตุการณ์ตอนเสีย/กลับมา
  const pk = dayKey(Date.now()), pd = (health.prints[pk] ||= {}), pc = (pd[id] ||= { ok: 0, fail: 0 });
  err ? pc.fail++ : pc.ok++; healthDirty = true;
  if (err && !st.down) healthEvent('printer', { p: id, ok: false, err: String(err.message || err).slice(0, 160) });
  else if (!err && st.down) healthEvent('printer', { p: id, ok: true });
  st.lastErr = err ? String(err.message || err) : ''; st.lastAt = Date.now();
  const name = data.settings.printers.find(p => p.id === id)?.name || id;
  if (err && !st.down) {
    st.down = true;
    if (Date.now() - st.at > 10 * 60000) { st.at = Date.now(); lineAlert('printer', `🖨 เครื่องพิมพ์ "${name}" พิมพ์ไม่ออก\n${err.message}\nตรวจว่าเปิดเครื่อง มีกระดาษ และต่อ Wi-Fi/สาย LAN อยู่`); }
  } else if (!err && st.down) {
    st.down = false;
    if (st.at) lineAlert('printer', `✅ เครื่องพิมพ์ "${name}" กลับมาพิมพ์ได้แล้ว`);
  }
}
// เครื่องสำรอง: เคยเชื่อมแล้วหายไปเกิน 2 นาที → แจ้ง · กลับมา → แจ้ง
const sbWatch = { alerted: false };
setInterval(() => {
  if (role.role !== 'main' || !repl.standbySeen) return;
  const gone = Date.now() - repl.standbySeen > 120000;
  if (gone && !sbWatch.alerted) { sbWatch.alerted = true; healthEvent('standby', { ok: false }); lineAlert('standby', `⚠ เครื่องสำรองหลุด ไม่ได้คัดลอกข้อมูลมา ${Math.round((Date.now() - repl.standbySeen) / 60000)} นาทีแล้ว\nถ้าเครื่องหลักพังตอนนี้ จะไม่มีเครื่องรับงานแทน · ตรวจว่าเครื่องสำรองเปิดอยู่และต่อ Wi-Fi`); }
  if (!gone && sbWatch.alerted) { sbWatch.alerted = false; healthEvent('standby', { ok: true }); lineAlert('standby', '✅ เครื่องสำรองกลับมาเชื่อมแล้ว'); }
}, 30000);

// ส่งอัตโนมัติวันละครั้งตามเวลาที่ตั้ง (เฉพาะเครื่องหลัก · เครื่องหลักปิดอยู่ตอนถึงเวลา → ส่งตอนเปิดในวันเดียวกัน)
// ส่งไม่สำเร็จ → ลองใหม่ทุก 10 นาที
let lineRetryAt = 0, lineBusy = false;
// รายสัปดาห์/รายเดือน: ส่งต่อจากสรุปของวันอาทิตย์/วันสิ้นเดือน · เครื่องหลักปิดอยู่คืนนั้น → ส่งคืนถัดไปตามเวลาเดิม
setInterval(async () => {
  const L = data.settings.line, k = dayKey(Date.now());
  if (!L?.token || role.role !== 'main' || lineBusy || Date.now() < lineRetryAt) return;
  const jobs = [];
  // รอบส่งเพิ่ม (ตามเวลาของแต่ละรอบ)
  // test-1.98 จดว่า "ส่งแล้ว" ลงค่าตั้งตัวปัจจุบันเสมอ: ระหว่างรอ LINE/AI ตอบ ถ้ามีคนกดบันทึกที่หลังร้าน ค่าตั้งจะเป็นชุดใหม่
  // (เดิมจดลงชุดเก่า → 30 วิถัดมาส่งสรุปเดิมซ้ำอีกรอบ)
  const cur = () => data.settings.line || {};
  for (const r of L.rounds || []) if (r.on && r.lastSent !== k && lineTimePassed(new Date(), r.time))
    jobs.push({ kind: 'day', parts: r.parts, mark: () => { r.lastSent = k; const c = (cur().rounds || []).find(x => x.id === r.id); if (c) c.lastSent = k; } });
  if (lineTimePassed()) {
  if (L.on && L.lastSent !== k) jobs.push({ kind: 'day', mark: () => { L.lastSent = k; cur().lastSent = k; } });
  for (const [kind, key] of [['week', 'lastWeek'], ['month', 'lastMonth']]) {
    if (!L[kind === 'week' ? 'weekly' : 'monthly']) continue;
    const p = lastPeriod(kind, k, true);
    if (L[key] !== p.to) jobs.push({ kind, period: p, mark: () => { L[key] = p.to; cur()[key] = p.to; } });
  }
  }
  if (!jobs.length) return;
  lineBusy = true;
  try {
    for (const j of jobs) { await sendLine(k, j.kind, j.period, j.parts); j.mark(); console.log(`ส่งสรุปยอด (${j.kind}) เข้า LINE แล้ว`); }
    L.lastErr = ''; cur().lastErr = '';
  } catch (e) { L.lastErr = e.message; cur().lastErr = e.message; lineRetryAt = Date.now() + 10 * 60000; healthEvent('line', { err: e.message }); console.log('ส่ง LINE ไม่สำเร็จ: ' + e.message); }
  finally { lineBusy = false; save(); broadcast(); }
}, 30000);

// ================= ชุดการพิมพ์ (preset) =================
// เช่น "ปกติ" กับ "วันจันทร์" (จัดร้านไม่เหมือนเดิม) · สลับเองได้ หรือผูกกับวันในสัปดาห์ให้สลับตอนเริ่มวันขาย
// settings.printPresets = [{id, name, days: [0–6], snap}] · activePreset = ชุดที่ใช้อยู่ · presetDay = วันขายที่สลับอัตโนมัติแล้ว
// snap = เมนูไหนออกเครื่องไหน, การแบ่งใบ/จำนวนสำเนาของแต่ละเครื่อง, เครื่องพิมพ์ใบเสร็จ, ตัวเลือกที่พิมพ์แยก (ไม่เก็บ IP/ชื่อเครื่อง)
function choiceRefs(fn) {
  for (const s of data.optionSets || []) for (const c of s.choices || []) fn('s:' + s.id + '|' + c.name, c);
  for (const m of data.menu) for (const g of m.groups || []) if (!g.ref) for (const c of g.choices || []) fn('m:' + m.id + '|' + g.name + '|' + c.name, c);
}
function snapPrint() {
  const S = data.settings, choice = {}, choiceKeys = [];
  choiceRefs((k, c) => { choiceKeys.push(k); if (c.printers?.length) choice[k] = [...c.printers]; });
  return { printers: Object.fromEntries(S.printers.map(p => [p.id, { copies: p.copies || 1, slip: p.slip || '' }])),
    receiptPrinter: S.receiptPrinter || '', receiptCopies: S.receiptCopies || 1, printTickets: S.printTickets !== false,
    menu: Object.fromEntries(data.menu.map(m => [m.id, [...(m.printers || [])]])), choice, choiceKeys };
}
// เมนู/ตัวเลือกที่เพิ่มหลังบันทึกชุด → ไม่แตะ (คงค่าปัจจุบัน)
function applyPrint(snap) {
  const S = data.settings, P = new Set(S.printers.map(p => p.id)), ok = ids => [...new Set((ids || []).filter(id => P.has(id)))];
  for (const p of S.printers) { const x = snap.printers?.[p.id]; if (x) { p.copies = x.copies; p.slip = x.slip; } }
  if (P.has(snap.receiptPrinter)) S.receiptPrinter = snap.receiptPrinter;
  if (snap.receiptCopies) S.receiptCopies = snap.receiptCopies;
  if ('printTickets' in snap) S.printTickets = !!snap.printTickets;
  for (const m of data.menu) if (snap.menu && m.id in snap.menu) m.printers = ok(snap.menu[m.id]);
  const keys = new Set(snap.choiceKeys || []);
  choiceRefs((k, c) => { if (!keys.has(k)) return; const v = ok(snap.choice?.[k]); if (v.length) c.printers = v; else delete c.printers; });
}
const presetOf = id => (data.settings.printPresets || []).find(p => p.id === id);
// ชุดที่ใช้อยู่ถูกแก้หลังบันทึกไหม (หน้าเครื่องพิมพ์บอกให้กด "บันทึกทับ")
function presetModified() {
  const p = presetOf(data.settings.activePreset); if (!p) return false;
  const a = snapPrint(), b = p.snap, sameIds = (x, y) => JSON.stringify([...(x || [])].sort()) === JSON.stringify([...(y || [])].sort());
  if (a.receiptPrinter !== b.receiptPrinter || a.receiptCopies !== b.receiptCopies || a.printTickets !== b.printTickets) return true;
  for (const [id, x] of Object.entries(a.printers)) if (b.printers?.[id] && (b.printers[id].copies !== x.copies || b.printers[id].slip !== x.slip)) return true;
  for (const [id, ids] of Object.entries(a.menu)) if (b.menu && id in b.menu && !sameIds(ids, b.menu[id])) return true;
  const keys = new Set(b.choiceKeys || []);
  for (const k of keys) if (!sameIds(a.choice[k], b.choice?.[k])) return true;
  return false;
}
// สลับอัตโนมัติตามวัน: ตอนเริ่มวันขายใหม่ ถ้ามีชุดที่ผูกกับวันนั้น → ใช้ชุดนั้น (เฉพาะเครื่องหลัก)
setInterval(() => {
  if (role.role !== 'main') return;
  const S = data.settings, k = dayKey(Date.now());
  if (S.presetDay === k) return;
  S.presetDay = k;
  const dow = new Date(k + 'T00:00:00').getDay(), p = (S.printPresets || []).find(x => (x.days || []).includes(dow));
  if (p) {
    applyPrint(p.snap); S.activePreset = p.id;
    addEvent('preset', `สลับชุดการพิมพ์เป็น "${p.name}" อัตโนมัติ`);
    console.log(`สลับชุดการพิมพ์เป็น "${p.name}" (วัน${TH_DAY[dow]})`);
  }
  save(); broadcast();
}, 60000);

function addEvent(type, text) {
  data.events.push({ id: newId('e'), type, text, at: Date.now() });
  if (data.events.length > 50) data.events = data.events.slice(-50);
}

// ---------- ส่งไปเครื่องพิมพ์ (ESC/POS ผ่าน TCP 9100) ----------
// รับภาพขาวดำจากเบราว์เซอร์ (พิมพ์ไทยเป็นรูป ไม่มีปัญหาสระลอย)
// printer = id ของเครื่องพิมพ์ · copies = พิมพ์กี่ใบ (ตัดกระดาษทีละใบ)
// feed = บรรทัดว่างก่อนตัด (0–10, เดิม 4) · beep = เสียงบี๊บกี่ครั้ง (0–5, เครื่องที่มีลำโพงเท่านั้น)
function printRaster({ printer, widthBytes, height, bitsBase64, copies = 1, feed = 4, beep = 0 }, onSent) {
  const pr = data.settings.printers.find(p => p.id === printer);
  if (!pr) return Promise.reject(new Error('ไม่พบเครื่องพิมพ์นี้ (อาจถูกลบไปแล้ว) ตรวจที่หลังร้าน > เครื่องพิมพ์'));
  const label = 'เครื่องพิมพ์' + (pr.name || '');
  if (!pr.ip) return Promise.reject(new Error(`ยังไม่ได้ใส่ IP ${label}`));
  const bits = Buffer.from(bitsBase64, 'base64');
  const chunks = [Buffer.from([0x1b, 0x40])]; // ESC @ รีเซ็ต
  // แบ่งพิมพ์ทีละ 256 แถว กันเครื่องพิมพ์บางรุ่นบัฟเฟอร์เต็ม
  for (let y = 0; y < height; y += 256) {
    const h = Math.min(256, height - y);
    chunks.push(Buffer.from([0x1d, 0x76, 0x30, 0x00,
      widthBytes & 0xff, (widthBytes >> 8) & 0xff, h & 0xff, (h >> 8) & 0xff]));
    chunks.push(bits.subarray(y * widthBytes, (y + h) * widthBytes));
  }
  const fd = Number.isFinite(Number(feed)) ? Math.min(10, Math.max(0, Math.round(Number(feed)))) : 4;
  chunks.push(Buffer.from([0x1b, 0x64, fd]));          // เลื่อนกระดาษก่อนตัด
  chunks.push(Buffer.from([0x1d, 0x56, 0x42, 0x00])); // ตัดกระดาษ
  const one = Buffer.concat(chunks);
  const bp = Math.min(5, Math.max(0, Math.round(Number(beep)) || 0));
  // ESC B n t = บี๊บ n ครั้ง ครั้งละ t×50ms (เครื่องที่ไม่มีลำโพงจะไม่สนคำสั่งนี้) · บี๊บครั้งเดียวต่องาน ไม่ซ้ำตามสำเนา
  const payload = Buffer.concat([...(bp ? [Buffer.from([0x1b, 0x42, bp, 3])] : []),
    ...Array(Math.min(5, Math.max(1, copies | 0))).fill(one)]);

  return sendWithRetry(pr, payload, label, onSent, { beepMs: bp * 400 });   // บี๊บละ ~0.4 วิ (เครื่องหยุดรับข้อมูลระหว่างบี๊บ)
}

// ---------- ส่งงานถึงเครื่องพิมพ์ (test-1.98 เขียนใหม่) ----------
// ปัญหาเดิม (ถึง test-1.97): ตัดสายแบบบังคับ (RST) เมื่อเครื่องพิมพ์ตอบสถานะ หรือเมื่อครบเวลาที่เดาจากขนาดงาน (อย่างน้อย 1.5 วิ)
//   เครื่องพิมพ์ที่บัฟเฟอร์ในเครื่องเล็ก รับข้อมูลได้เร็วเท่าที่พิมพ์ออก · บี๊บ (หยุดรับระหว่างบี๊บ) · พื้นดำ (พิมพ์ช้า) · ใบก่อนหน้ายังพิมพ์ไม่จบ
//   → ครบเวลาก่อนเครื่องพิมพ์รับข้อมูลหมด → RST ทิ้งข้อมูลที่ยังส่งไม่ถึง: ท้ายใบหาย (รายการท้าย ๆ + คำสั่งตัดกระดาษ)
//   → ใบถัดไปพิมพ์ต่อกันไม่ตัด และหัวใบถัดไป (เลขโต๊ะ) ถูกกินเป็นข้อมูลภาพของใบที่ขาด กลายเป็นขยะ/หายไป
//   ระบบเห็นว่าพิมพ์สำเร็จ จึงไม่มีอะไรเตือน
// ตอนนี้ ต่อท้ายงานด้วย GS r 1 (เครื่องตอบเมื่อ "พิมพ์ถึง") และ DLE EOT 1 (เครื่องตอบเมื่อ "รับถึง")
//   · ได้คำตอบ "พิมพ์ถึง" = พิมพ์ครบแล้ว → ตัดสาย (RST) ให้เครื่องพิมพ์ว่างรับงานต่อทันที
//   · ได้แค่ "รับถึง" = ข้อมูลอยู่ในเครื่องพิมพ์ครบแล้ว → รอให้พิมพ์ (เครื่องที่ตอบ GS r ได้ รอคำตอบนั้น) แล้วตัดสาย
//   · ไม่ตอบอะไรเลย (บางรุ่น): รอตามขนาดงานแบบเผื่อมาก (เครื่องช้า 12 KB/วิ + บี๊บ · เดิมเผื่อแค่ 25 KB/วิ) แล้วค่อยตัดสาย
//     ไม่ปิดแบบปกติ (FIN) เพราะเครื่องดื้อจะไม่ปิดฝั่งตัวเอง และหลัง FIN แล้ว Node/libuv ตัดแบบบังคับไม่ได้ → สายค้าง เครื่องพิมพ์ไม่รับงานใหม่
//   ไม่ตัดสายก่อนเครื่องพิมพ์ยืนยันว่ารับครบอีกแล้ว · เครื่องที่เคยตอบ รอได้ถึง ~2 นาที (เช่น กระดาษหมด/ฝาเปิดกลางงาน) แล้วจึงแจ้งพิมพ์ไม่ออก
//   จำพฤติกรรมของแต่ละเครื่อง (ตอบสถานะไหม · ใช้เวลาเท่าไร) → หลังร้าน › เครื่องพิมพ์ แสดงให้ดู
//   onSent() = แจ้งหน้าจอ (เครื่องพิมพ์ตอบรับ หรือส่งไปแล้ว 1.5 วิ สายยังดีอยู่) · งานถัดไปของเครื่องเดียวกันรอจนงานนี้จบจริง
const PRN_TAIL = Buffer.from([0x1d, 0x72, 0x01, 0x10, 0x04, 0x01]);   // GS r 1 · DLE EOT 1
const prnCaps = (health.prnCaps && typeof health.prnCaps === 'object') ? health.prnCaps : (health.prnCaps = {});   // 'ip:port' → สิ่งที่เรียนรู้จากงานก่อน ๆ (เก็บใน health.json)
const prnKey = pr => `${pr.ip}:${Number(pr.port) || 9100}`;
const prnCap = pr => (prnCaps[prnKey(pr)] ||= { jobs: 0, eot: 0, gsr: 0, quiet: 0, closed: 0, noGsr: 0, last: null });
function sendOnce(pr, payload, label, onSent, meta = {}) {
  return new Promise((resolve, reject) => {
    const cap = prnCap(pr), len = payload.length, beepMs = meta.beepMs || 0;
    const knows = cap.eot + cap.gsr > 0;                 // เครื่องนี้เคยตอบสถานะ
    const waitGsr = cap.gsr > 0 ? 'known' : cap.noGsr < 2 ? 'learn' : '';
    const t0 = Date.now();
    let done = false, timers = [], phase = 'connect', tC = 0, tW = 0, tEot = 0, tGsr = 0, eot = 0, gsr = 0, skip = 0;
    let sent = false, eotWait = null, ending = null;
    const sock = net.connect({ host: pr.ip, port: Number(pr.port) || 9100 });
    const at = (ms, fn) => { const t = setTimeout(fn, Math.max(0, ms)); timers.push(t); return t; };
    const markSent = () => { if (!sent) { sent = true; try { onSent?.(); } catch {} } };
    const fail = (msg, o = {}) => Object.assign(new Error(`${label} (${pr.ip}) ${msg}`), o);
    const finish = (err, how) => {
      if (done) return; done = true;
      for (const t of timers) clearTimeout(t);
      // RST ได้เฉพาะตอนต่อติดแล้วและยังไม่เริ่มปิดแบบปกติ (หลัง end/FIN libuv ไม่ยอม reset → สายค้างไม่ถูกปิด)
      if (!sock.destroyed) {
        if (phase !== 'connect' && sock.resetAndDestroy && !sock.writableEnded) { try { sock.resetAndDestroy(); } catch { sock.destroy(); } }
        else sock.destroy();
      }
      if (phase !== 'connect') {
        cap.jobs++; if (eot) cap.eot++; if (gsr) { cap.gsr++; cap.noGsr = 0; }
        if (!eot && !gsr) cap.quiet++; if (how === 'closed') cap.closed++;
        if (how === 'eot-wait' && waitGsr === 'learn') cap.noGsr++;
        if (knows && !eot && !gsr && err) { cap.eot = 0; cap.gsr = 0; }   // เคยตอบแต่ตอนนี้ไม่ตอบ (อาจเปลี่ยนเครื่อง) → เรียนใหม่
        cap.last = { at: Date.now(), how: err ? 'error' : how, bytes: len, recvMs: tEot ? tEot - (tW || tC) : null, doneMs: tGsr ? tGsr - (tW || tC) : null,
          totalMs: Date.now() - t0, err: err ? err.message : '' };
        healthDirty = true;
      }
      if (err) reject(err); else { markSent(); resolve(how); }
    };
    sock.setNoDelay(true);
    // เชื่อมต่อไม่ติดใน 4 วินาที = เครื่องพิมพ์ไม่ตอบ (ปิดอยู่ / IP ผิด) · ลองใหม่ได้ (ยังไม่ได้รับงาน)
    at(4000, () => finish(fail('ไม่ตอบ ตรวจไฟ/สาย/IP', { retry: true })));
    // รอนานสุด: กระดาษหมด/ฝาเปิด/เครื่องค้างกลางงาน → แจ้งพิมพ์ไม่ออก (ไม่ลองซ้ำ อาจพิมพ์ไปบางส่วนแล้ว)
    const maxMs = Math.min(120000, 20000 + beepMs + len / 4);
    sock.on('connect', () => {
      if (done) return;                   // ต่อติดหลังหมดเวลา (เลิกงานนี้ไปแล้ว) → ไม่ส่งอะไร
      phase = 'send'; tC = Date.now();
      for (const t of timers) clearTimeout(t); timers = [];
      at(maxMs, () => finish(fail('รับงานไม่หมด ตรวจกระดาษ/ฝาเครื่อง', { retry: false })));
      sock.write(Buffer.concat([payload, PRN_TAIL]), err => {
        if (err || done) return;
        phase = 'wait'; tW = Date.now();
        at(1500, markSent);
        // ยังไม่เคยเห็นเครื่องนี้ตอบสถานะ: ไม่ได้คำตอบภายในเวลาที่เผื่อไว้ = เครื่องรุ่นที่ไม่ตอบ → ถือว่ารับครบแล้ว ตัดสาย
        if (!knows) at(Math.min(60000, 2500 + beepMs + len / 12), () => { if (!eot && !gsr) finish(null, 'quiet'); });
      });
    });
    sock.on('data', d => {
      for (const b of d) {
        if (skip) { skip--; continue; }
        if ((b & 0x93) === 0x10) { skip = 3; continue; }            // Auto Status Back 4 ไบต์ (ไม่ใช่คำตอบของเรา)
        if ((b & 0x93) === 0x12) { if (!eot) tEot = Date.now(); eot++; }   // ตอบ DLE EOT = รับถึงท้ายงานแล้ว
        else if ((b & 0x90) === 0) { if (!gsr) tGsr = Date.now(); gsr++; } // ตอบ GS r = พิมพ์ถึงท้ายงานแล้ว
      }
      if (phase === 'connect' || done) return;
      if (gsr) { markSent(); if (!ending || eot) { ending = true; at(eot ? 60 : 400, () => finish(null, 'done')); } return; }
      if (eot && !eotWait) {
        markSent();
        const ms = waitGsr === 'known' ? Math.min(60000, 3000 + beepMs + len / 6)      // รอคำตอบ "พิมพ์ถึง"
          : waitGsr === 'learn' ? Math.min(12000, 2000 + beepMs + len / 40)           // ยังไม่รู้ว่าเครื่องนี้ตอบ GS r ไหม (2 งานแรก)
          : Math.min(4000, 300 + len / 60);                                          // เครื่องไม่ตอบ GS r: เผื่อเวลาพิมพ์ส่วนที่ค้างในเครื่อง
        eotWait = at(ms, () => finish(null, 'eot-wait'));
      }
    });
    const quickDrop = () => !eot && !gsr && Date.now() - (tC || t0) < 2000;
    // เครื่องพิมพ์ปิดเอง: ทันทีที่ต่อ (ยังไม่ตอบอะไร) = ไม่ว่าง → ลองใหม่ · หลังส่งครบ = อ่านครบแล้ว (ปกติ)
    sock.on('end', () => {
      if (quickDrop()) finish(fail('ปิดการเชื่อมต่อทันที (เครื่องพิมพ์ไม่ว่าง?)', { retry: true, busy: true }));
      else if (phase === 'wait' || eot || gsr) finish(null, 'closed');
    });
    sock.on('close', () => {
      if (done) return;
      if (eot || gsr || (phase === 'wait' && !quickDrop())) finish(null, 'closed');
      else finish(fail('ตัดการเชื่อมต่อก่อนรับงาน (เครื่องพิมพ์ไม่ว่าง?)', { retry: true, busy: true }));
    });
    sock.on('error', e => {
      if (done) return;
      if (eot || gsr) return finish(null, 'done');
      if (phase === 'connect') return finish(fail(`เชื่อมต่อไม่ได้: ${e.code || e.message}`, { retry: true, busy: e.code === 'ECONNREFUSED' || e.code === 'ECONNRESET' }));
      // ต่อติดแล้วถูกตัดทันที = เครื่องพิมพ์ไม่ว่าง (มีเครื่องอื่นต่ออยู่) → ลองใหม่ · ถูกตัดกลางงาน = อาจพิมพ์ไปบางส่วน → ไม่ลองซ้ำ
      finish(fail(`ถูกตัดการเชื่อมต่อ: ${e.code || e.message}`, { retry: quickDrop(), busy: true }));
    });
  });
}
// สรุปให้หน้าจอ: เครื่องนี้ตอบสถานะแบบไหน (หลังร้าน › เครื่องพิมพ์ · ยอดขาย › ระบบ)
function prnCapInfo(pr) {
  const c = pr?.ip && prnCaps[prnKey(pr)]; if (!c || !c.jobs) return null;
  const mode = c.gsr ? 'done' : c.eot ? 'recv' : 'quiet';
  return { mode, jobs: c.jobs, last: c.last };
}
// ลองใหม่เอง (เฉพาะกรณีที่เครื่องพิมพ์ยังไม่ได้รับงาน จะได้ไม่พิมพ์ซ้ำ)
// เครื่องไม่ตอบเลย (ปิด/IP ผิด): ลองอีก 2 ครั้ง · เครื่องไม่ว่าง (ปฏิเสธ/ตัดทันที): ลองต่อได้ราว 15 วิ (รอใบก่อนหน้าพิมพ์จบ)
async function sendWithRetry(pr, payload, label, onSent, meta) {
  const OFF = [800, 2000], BUSY = [500, 1000, 1500, 2000, 3000, 3500, 4000];
  let last;
  for (let i = 0; ; i++) {
    try { return await sendOnce(pr, payload, label, onSent, meta); }
    catch (e) {
      last = e;
      const waits = e.busy ? BUSY : OFF;
      if (!e.retry || i >= waits.length) break;
      await new Promise(r => setTimeout(r, waits[i]));
    }
  }
  throw last;
}

const printQueue = {};
const BACKUP_NAME = /^(data|before-restore)-[\w-]+\.json$/;

// ---------- ผู้ช่วย AI (Gemini) ฝั่งเซิร์ฟเวอร์ · ai-engine.js ----------
const AI = require('./ai-engine.js')({
  data: () => data, dayKey: k => dayKey(k), addDays: (k, n) => addDays(k, n), buildReport: (f, t) => buildReport(f, t), paceToday: () => paceToday(),
  forecastWeek: () => { const today = dayKey(Date.now()); return { ...forecastRange(addDays(today, 1), 7, today), accuracy: fcAccuracy(today) }; },
  breakEven: () => breakEven(), usageReport: (f, t) => usageReport(f, t), dishCosts: () => dishCosts(), weatherInfo: () => weatherInfo(),
  menuEng: (f, t, sc) => menuEng(f, t, sc), dayOf: k => dayOf(k), save: () => { if (role.role === 'main') save(); },
  detailFrom: () => dayKey(bizStart(addDays(dayKey(Date.now()), -KEEP_DAYS))),   // บิลรายใบเก็บตั้งแต่วันนี้ (ก่อนหน้านั้นเป็นสรุปรายวัน)
});

// ---------- API ----------
const routes = {
  // ---------- รหัส PIN ----------
  // standby = เครื่องนี้เป็นเครื่องสำรอง (ยังไม่มีรหัส = ยังไม่ได้จับคู่ → หน้าเว็บพาไป standby.html)
  'GET /api/auth': () => ({ setup: !data.auth.admin, staff: !!data.auth.staff, shopName: data.settings.shopName, standby: role.role === 'standby' }),
  // ตั้งรหัสเจ้าของร้านครั้งแรก (ทำได้ครั้งเดียว ตอนยังไม่มีรหัส)
  'POST /api/auth/setup': b => {
    if (data.auth.admin) throw new Error('ตั้งรหัสไปแล้ว ใส่รหัสเพื่อเข้าใช้งาน');
    data.auth.admin = pinHash(cleanPin(b.pin));
    return b.want === 'staff' ? { token: tokenFor('staff', 'owner'), level: 'staff' } : { token: tokenFor('admin'), level: 'admin' };
  },
  // ใส่รหัส → ได้โทเค็นของหน้าที่ขอ (want) · รหัสเจ้าของร้านเข้าหน้าพนักงานได้ แต่ไม่กลับกัน
  'POST /api/login': (b, q, req) => {
    const ip = clientIp(req);
    checkPinLimit(ip);
    if (!data.auth.admin) throw new Error('ยังไม่ได้ตั้งรหัส');
    const want = b.want === 'admin' ? 'admin' : 'staff';
    const h = pinHash(String(b.pin ?? ''));
    const st = want === 'staff' ? data.auth.staffs.find(s => s.hash === h) : null;
    let token = '';
    if (h === data.auth.admin) token = want === 'admin' ? tokenFor('admin') : tokenFor('staff', 'owner');
    else if (st) token = tokenFor('staff', st.id);
    else if (want === 'staff' && data.auth.staff && h === data.auth.staff) token = tokenFor('staff');
    if (!token) pinFailed(ip);
    pinFails.delete(ip);
    return { token, level: want, name: tokenInfo(token).name };
  },
  'GET /api/auth/me': (b, q, req) => { const w = whoOf(req); return { level: ['', 'staff', 'admin'][w.level], name: w.name, lead: w.lead }; },
  // ---------- พนักงานรายคน (หลังร้าน > รหัสผ่าน) ----------
  'GET /api/staff': () => ({ staffs: data.auth.staffs.map(s => ({ id: s.id, name: s.name, lead: !!s.lead })), shared: !!data.auth.staff }),
  'POST /api/staff/save': b => {
    const name = String(b.name || '').trim().slice(0, 30);
    if (!name) throw new Error('ใส่ชื่อพนักงาน');
    let s = b.id ? staffById(b.id) : null;
    if (b.id && !s) throw new Error('ไม่พบพนักงานคนนี้ (อาจถูกลบไปแล้ว)');
    if (data.auth.staffs.some(x => x !== s && x.name === name)) throw new Error(`มีพนักงานชื่อ "${name}" แล้ว`);
    if (!s && (b.pin == null || b.pin === '')) throw new Error('ตั้งรหัส 4 หลักให้พนักงานด้วย');
    if (!s) {
      if (data.auth.staffs.length >= 50) throw new Error('เพิ่มพนักงานได้สูงสุด 50 คน');
      let id; do { id = 's' + crypto.randomBytes(3).toString('hex'); } while (staffById(id));
      s = { id, name, hash: '', lead: false, ver: 1 }; data.auth.staffs.push(s);
    }
    if (b.pin != null && b.pin !== '') {
      const h = pinHash(cleanPin(b.pin)), dup = pinTaken(h, s.id);
      if (dup) { if (!s.hash) data.auth.staffs = data.auth.staffs.filter(x => x !== s); throw new Error(`รหัสนี้ซ้ำกับ ${dup} ตั้งรหัสอื่น`); }
      s.hash = h; s.ver = (s.ver || 1) + 1;   // เครื่องที่คนนี้ใส่รหัสไว้ต้องใส่รหัสใหม่
    }
    s.name = name; s.lead = !!b.lead;
    return { id: s.id };
  },
  'POST /api/staff/delete': b => { data.auth.staffs = data.auth.staffs.filter(s => s.id !== b.id); },
  // เปลี่ยนรหัส (หลังร้าน): staff ใส่ '' = ยกเลิกรหัสพนักงาน (พนักงานใช้รหัสเจ้าของร้านแทน)
  // รหัสเจ้าของร้าน ต้องใส่รหัสเดิมยืนยันก่อน
  'POST /api/auth/pin': (b, q, req) => {
    if (b.which === 'admin') {
      checkPinLimit(clientIp(req));
      if (pinHash(String(b.current ?? '')) !== data.auth.admin) pinFailed(clientIp(req));
      const h = pinHash(cleanPin(b.pin)), dup = pinTaken(h, 'owner');
      if (dup) throw new Error(`รหัสเจ้าของร้านต้องไม่ซ้ำกับรหัสของ ${dup}`);
      data.auth.admin = h;
      data.auth.ver.admin = (data.auth.ver.admin || 1) + 1;
      return { token: tokenFor('admin') };   // เครื่องนี้ใช้ต่อได้เลย เครื่องอื่นต้องใส่รหัสใหม่
    }
    if (b.pin === '' || b.pin == null) data.auth.staff = null;
    else {
      const h = pinHash(cleanPin(b.pin)), dup = pinTaken(h, 'staff');
      if (dup) throw new Error(`รหัสรวมพนักงานต้องไม่ซ้ำกับรหัสของ ${dup}`);
      data.auth.staff = h;
    }
    data.auth.ver.staff = (data.auth.ver.staff || 1) + 1;   // เครื่องพนักงานทุกเครื่องต้องใส่รหัสใหม่
  },
  // ให้ทุกเครื่องที่เข้าหน้าสั่งอาหารอยู่ ต้องใส่รหัสใหม่ (เช่น พนักงานลาออก)
  'POST /api/auth/logout-all': () => { data.auth.ver.staff = (data.auth.ver.staff || 1) + 1; },

  // ---------- เครื่องหลัก / เครื่องสำรอง ----------
  // ตัวเฝ้าในแอป (เครื่องเดียวกัน) ส่งแบตมาด้วย: /api/role?bat=85&chg=1
  // ---------- ชุดการพิมพ์ ----------
  // บันทึกค่าตอนนี้เป็นชุด (id = บันทึกทับชุดเดิม)
  'POST /api/presets/save': b => {
    const S = data.settings, list = S.printPresets || (S.printPresets = []);
    let p = b.id ? presetOf(b.id) : null;
    const name = String(b.name ?? p?.name ?? '').trim().slice(0, 30);
    if (!name) throw new Error('ตั้งชื่อชุดก่อน เช่น ปกติ หรือ วันจันทร์');
    if (!p) {
      if (list.length >= 10) throw new Error('มีได้ไม่เกิน 10 ชุด');
      let n = 1; while (list.some(x => x.id === 'pp' + n)) n++;
      p = { id: 'pp' + n, name, days: [] }; list.push(p);
    }
    p.name = name; p.snap = snapPrint(); p.savedAt = Date.now();
    S.activePreset = p.id;
    return { id: p.id };
  },
  // ผูกวันในสัปดาห์ (0 = อาทิตย์) · วันหนึ่งผูกได้ชุดเดียว · เริ่มสลับอัตโนมัติตั้งแต่วันขายถัดไป
  'POST /api/presets/days': b => {
    const S = data.settings, p = presetOf(b.id); if (!p) throw new Error('ไม่พบชุดนี้');
    const days = [...new Set((Array.isArray(b.days) ? b.days : []).map(Number).filter(d => d >= 0 && d <= 6))].sort();
    for (const x of S.printPresets) if (x !== p) x.days = (x.days || []).filter(d => !days.includes(d));
    p.days = days; S.presetDay = dayKey(Date.now());
  },
  'POST /api/presets/apply': (b, q, req) => {
    const S = data.settings, p = presetOf(b.id); if (!p) throw new Error('ไม่พบชุดนี้');
    applyPrint(p.snap); S.activePreset = p.id;
    addEvent('preset', `ใช้ชุดการพิมพ์ "${p.name}" · ${whoOf(req).name}`);
  },
  'POST /api/presets/delete': b => {
    const S = data.settings; S.printPresets = (S.printPresets || []).filter(p => p.id !== b.id);
    if (S.activePreset === b.id) S.activePreset = '';
  },

  'GET /api/role': (b, q, req) => { noteBattery(q, req); return roleInfo(); },
  // test-1.98 พฤติกรรมของเครื่องพิมพ์แต่ละเครื่อง (หลังร้าน › เครื่องพิมพ์)
  'GET /api/printers/caps': () => ({ caps: Object.fromEntries((data.settings.printers || []).map(p => [p.id, prnCapInfo(p)])) }),
  // สุขภาพระบบ: /api/health?from=&to= (เจ้าของร้าน)
  'GET /api/health': (b, q) => {
    const ok = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
    const to = ok(q.get('to')) ? q.get('to') : dayKey(Date.now()), from = ok(q.get('from')) ? q.get('from') : to;
    return healthReport(from, to);
  },
  'GET /api/sync': (b, q, req) => {
    if (role.role !== 'main') return { role: role.role };
    if (!syncKeyOk(req.headers['x-sync-key'])) {
      repl.pairAsk = Date.now(); repl.pairAskIp = String(req.socket.remoteAddress || '').replace('::ffff:', '');
      return { role: 'main', auth: 'sync' };
    }
    repl.standbySeen = Date.now(); repl.standbyIp = String(req.socket.remoteAddress || '').replace('::ffff:', '');
    // เครื่องสำรองบอกที่อยู่ของตัวเองมาด้วย (แม่นกว่า IP ที่เห็นจากการเชื่อมต่อ และรู้พอร์ต)
    const me = String(req.headers['x-me'] || '');
    repl.standbyUrl = /^http:\/\/\d+\.\d+\.\d+\.\d+:\d+$/.test(me) && !/^http:\/\/127\./.test(me) ? me : '';
    if (Number(q.get('rev')) === (data.rev || 0)) return { role: 'main', same: true };
    return { role: 'main', data };
  },
  // จับคู่เครื่องสำรองใหม่: เครื่องสำรองส่งรหัสเจ้าของร้านมา → ได้กุญแจคัดลอกข้อมูล (ใส่ผิดหลายครั้งโดนพักเหมือนหน้าใส่รหัส)
  'POST /api/sync/key': (b, q, req) => {
    if (role.role !== 'main') throw new Error('เครื่องนี้ไม่ใช่เครื่องหลัก');
    const ip = clientIp(req);
    checkPinLimit(ip);
    if (!data.auth.admin || pinHash(String(b.pin ?? '')) !== data.auth.admin) pinFailed(ip);
    pinFails.delete(ip);
    return { key: syncKey() };
  },
  // หน้าเครื่องสำรอง: ใส่รหัสเจ้าของร้านของเครื่องหลัก → ขอกุญแจจากเครื่องหลักแล้วเริ่มคัดลอก
  'POST /api/standby/pair': async b => {
    if (role.role !== 'standby') throw new Error('เครื่องนี้ไม่ใช่เครื่องสำรอง');
    let j;
    try {
      j = await getJSON(`${role.peer}/api/sync/key`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: String(b.pin ?? '') }) });
    } catch { throw new Error('ติดต่อเครื่องหลักไม่ได้'); }
    if (!j.key) throw new Error(j.error || 'จับคู่ไม่สำเร็จ');
    role.key = j.key; saveRole();
    await syncTick();
    if (repl.needPair) throw new Error('จับคู่ไม่สำเร็จ ลองใหม่อีกครั้ง');
    return { ok: true };
  },
  // เครื่องสำรอง: เปลี่ยนที่อยู่เครื่องหลัก (เครื่องหลักเปลี่ยน IP) · ต้องติดต่อได้และเป็นเครื่องหลักจริง
  // มีข้อมูลร้านแล้ว → ต้องใส่รหัสเจ้าของร้าน · ยังไม่เคยคัดลอก (ไม่มีรหัส) → เปลี่ยนได้เลย แล้วไปจับคู่ต่อ
  'POST /api/standby/peer': async (b, q, req) => {
    if (role.role !== 'standby') throw new Error('เครื่องนี้ไม่ใช่เครื่องสำรอง');
    if (data.auth.admin) {
      const ip = clientIp(req); checkPinLimit(ip);
      if (pinHash(String(b.pin ?? '')) !== data.auth.admin) pinFailed(ip);
      pinFails.delete(ip);
    }
    const peer = normUrl(b.peer);
    if (!peer) throw new Error('ใส่ IP เครื่องหลัก');
    if (myUrls().includes(peer)) throw new Error('นี่คือ IP ของเครื่องสำรองนี้เอง ใส่ IP ของเครื่องหลัก');
    let j;
    try { j = await getJSON(`${peer}/api/role`); } catch { throw new Error(`ติดต่อ ${peer.replace(/^https?:\/\//, '')} ไม่ได้ · ตรวจ IP และว่าเครื่องหลักเปิดอยู่ ต่อ Wi-Fi เดียวกัน`); }
    if (j.role !== 'main') throw new Error('เครื่องนี้ไม่ได้เป็นเครื่องหลัก');
    role.peer = peer; saveRole();
    repl.syncErr = ''; repl.lastSync = 0;
    await syncTick();
    return { ok: true, peer, needPair: repl.needPair };
  },
  // ให้เครื่องสำรองรับงานแทน (ห้ามถ้ายังติดต่อเครื่องหลักได้ กันข้อมูลแยกเป็นสองชุด)
  // เครื่องหลักเดิมส่งออเดอร์ที่ทำระหว่างแยกกันมารวม (ต้องมีกุญแจคัดลอกข้อมูล = เครื่องของร้านเดียวกัน)
  'POST /api/merge': (b, q, req) => {
    if (!syncKeyOk(req.headers['x-sync-key'])) throw new Error('กุญแจไม่ถูกต้อง');
    if (role.role !== 'main') throw new Error('เครื่องนี้ไม่ใช่เครื่องหลัก');
    return mergeFrom(b);
  },
  'POST /api/promote': async (b, q, req) => {
    if (role.role === 'main') return { ok: true, already: true };
    // กดจากหน้าจอเครื่องสำรองเอง: ตรวจก่อนว่า Wi-Fi/เราเตอร์ยังอยู่ไหม · เราเตอร์ดับ = เครื่องหลักไม่ได้พัง แค่คุยกันไม่ได้ ห้ามสลับ
    // (กดจากมือถือเครื่องอื่น = มือถือคุยกับเครื่องนี้ได้ แปลว่าเราเตอร์ทำงานอยู่)
    if (/^(::1|127\.|::ffff:127\.)/.test(String(req.socket.remoteAddress || '')) && b.router !== 'skip') {
      const n = await netProbe();
      if (!n.ok) {
        const e = new Error(n.why === 'wifi' ? 'เครื่องนี้ไม่ได้ต่อ Wi-Fi · ต่อ Wi-Fi ร้านก่อน ห้ามสลับเครื่อง'
          : 'เราเตอร์ไม่ตอบ · เครื่องหลักน่าจะยังทำงาน แค่ Wi-Fi ดับ รอเราเตอร์กลับมาก่อน ห้ามสลับเครื่อง');
        e.router = n.why; throw e;
      }
    }
    // ยังไม่เคยคัดลอกข้อมูลร้าน (ไม่มีรหัส/บิล) → รับงานแทนจะได้ร้านเปล่า
    if (!data.auth.admin) throw new Error('เครื่องสำรองนี้ยังไม่เคยคัดลอกข้อมูลจากเครื่องหลัก รับงานแทนไม่ได้ · จับคู่ที่หน้าเครื่องสำรอง (standby.html) ก่อน');
    const ago = Date.now() - repl.lastSync;
    if (repl.lastSync && ago < 8000 && !b.force)
      throw new Error(`เครื่องหลักยังทำงานอยู่ (ซิงก์ล่าสุด ${Math.round(ago / 1000)} วินาทีที่แล้ว) ใช้เครื่องหลักต่อได้เลย`);
    data.epoch = (data.epoch || 1) + 1;
    // จุดแยก: ข้อมูลที่เครื่องนี้มี = ของเครื่องหลักเดิม ณ เวลานี้ · ถ้าเครื่องเดิมกลับมา จะส่งออเดอร์หลังจุดนี้มารวม (ดู mergeFrom)
    data.splitAt = repl.lastSync || data.syncedAt || 0;
    role = { role: 'main', peer: role.peer };   // จำเครื่องเก่าไว้ ถ้ากลับมาจะให้มันเป็นเครื่องสำรอง
    saveRole();
    console.log('เครื่องนี้เป็นเครื่องหลักแล้ว');
    healthEvent('takeover', { peer: role.peer || '' });
    lineAlert('takeover', `🔁 เครื่องสำรองรับงานแทนเครื่องหลักแล้ว\nเครื่องหลักเดิม (${role.peer.replace(/^https?:\/\//, '') || '-'}) ติดต่อไม่ได้ ตรวจดูว่าดับหรือหลุด Wi-Fi\nตอนนี้ร้านใช้งานต่อได้ตามปกติ`);
    return { ok: true };
  },

  // ---------- กู้คืนข้อมูลทั้งร้าน (หลังร้าน > สำรองข้อมูล) ----------
  // ไฟล์สำรองในเครื่องหลัก: สำรองอัตโนมัติรายวัน + ข้อมูลก่อนกู้คืนแต่ละครั้ง
  'GET /api/backups': () => {
    let files = [];
    try { files = fs.readdirSync(BACKUP_DIR).filter(n => BACKUP_NAME.test(n)); } catch {}
    return { files: files.map(n => { const st = fs.statSync(path.join(BACKUP_DIR, n)); return { name: n, size: st.size, at: st.mtimeMs }; })
      .sort((a, b) => b.at - a.at) };
  },
  // b.data = เนื้อไฟล์สำรอง (ที่ดาวน์โหลดไว้) หรือ b.file = ชื่อไฟล์ในโฟลเดอร์ backup · b.pin = รหัสเจ้าของร้าน (ยืนยันอีกครั้ง)
  // เก็บข้อมูลปัจจุบันเป็น backup/before-restore-วันเวลา.json ก่อนเสมอ · รหัส PIN ใช้ของปัจจุบัน (ทุกเครื่องไม่ต้องใส่รหัสใหม่)
  'POST /api/restore': (b, q, req) => {
    const ip = clientIp(req);
    checkPinLimit(ip);
    if (pinHash(String(b.pin ?? '')) !== data.auth.admin) pinFailed(ip);
    pinFails.delete(ip);
    let f = b.data;
    if (b.file) {
      if (!BACKUP_NAME.test(String(b.file))) throw new Error('ชื่อไฟล์ไม่ถูกต้อง');
      try { f = JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, String(b.file)), 'utf8')); } catch { throw new Error('เปิดไฟล์สำรองนี้ไม่ได้'); }
    }
    if (f?.edpos === 'menu') throw new Error('ไฟล์นี้เป็นไฟล์เมนู ให้ใช้ หลังร้าน > เมนู > นำเข้าเมนูจากไฟล์');
    if (!f || typeof f !== 'object' || !f.settings || !Array.isArray(f.menu) || !Array.isArray(f.orders) || !Array.isArray(f.items))
      throw new Error('ไฟล์นี้ไม่ใช่ไฟล์สำรองข้อมูลของ ED POS');
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const d = new Date(), pad = n => String(n).padStart(2, '0');
    const saved = `before-restore-${today()}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.json`;
    fs.writeFileSync(path.join(BACKUP_DIR, saved), JSON.stringify(data));
    // only = 'config': เอาเฉพาะตั้งค่า เมนู หมวด ชุดตัวเลือก (ชื่ออังกฤษอยู่ในตั้งค่า) · บิล ยอดขาย รหัส พนักงาน ของเครื่องนี้อยู่ครบ
    // ใช้ย้ายเมนูจากเครื่องหนึ่งไปอีกเครื่อง เช่น จาก Termux มาแอป หรือแก้เมนูที่เครื่องอื่นแล้วเอามาใช้
    if (b.only === 'config') {
      const lineNow = data.settings.line, aiNow = data.settings.ai;
      data.settings = JSON.parse(JSON.stringify(f.settings));
      if (aiNow?.key && !data.settings.ai?.key) data.settings.ai = { ...(data.settings.ai || {}), key: aiNow.key };   // ไฟล์สำรองไม่มีคีย์ → ใช้คีย์เดิม
      // แจ้ง LINE: ไฟล์ไม่มีโทเค็น → ใช้ของเครื่องนี้ · วันที่ส่งสรุปล่าสุดใช้ของเครื่องนี้ (กันส่งซ้ำ/ไม่ส่ง)
      if (lineNow || data.settings.line) data.settings.line = { ...(lineNow || {}), ...(data.settings.line || {}),
        token: data.settings.line?.token || lineNow?.token || '', lastSent: lineNow?.lastSent || '', lastErr: '', alertErr: '' };
      data.menu = JSON.parse(JSON.stringify(f.menu));
      if (Array.isArray(f.categories)) data.categories = [...f.categories];
      if (Array.isArray(f.optionSets)) data.optionSets = JSON.parse(JSON.stringify(f.optionSets));
      data.settings = { ...defaultData.settings, ...data.settings };
      migrateData();
      addEvent('restore', 'นำเข้าตั้งค่าและเมนูจากไฟล์สำรอง');
      console.log(`นำเข้าตั้งค่าและเมนูแล้ว · ข้อมูลเดิมเก็บไว้ที่ backup/${saved}`);
      return { ok: true, saved, menu: data.menu.length, only: 'config' };
    }
    const keep = { auth: data.auth, epoch: data.epoch, rev: data.rev, seq: data.seq };
    loadData(JSON.parse(JSON.stringify(f)));
    data.auth = keep.auth;
    data.epoch = Math.max(keep.epoch || 1, data.epoch || 1);   // ไม่ให้เครื่องสำรองเข้าใจผิดว่าใครเป็นเครื่องหลัก
    data.seq = Math.max(keep.seq || 1, data.seq || 1);         // รหัสบิล/จานใหม่ไม่ซ้ำกับที่หน้าจอต่างๆ เคยเห็น
    data.rev = keep.rev;                                       // save() บวกเพิ่ม → เครื่องสำรองดึงข้อมูลชุดนี้ไปเอง
    addEvent('restore', 'กู้คืนข้อมูลจากไฟล์สำรอง');
    console.log(`กู้คืนข้อมูลแล้ว · ข้อมูลเดิมเก็บไว้ที่ backup/${saved}`);
    return { ok: true, saved, menu: data.menu.length, orders: data.orders.length };
  },

  // สรุปยอดเข้า LINE: ดูข้อความ / ส่งทันที (ใช้ค่าที่บันทึกแล้ว)
  // kind = day (วันนี้) | week (สัปดาห์ล่าสุดที่จบแล้ว) | month (เดือนล่าสุดที่จบแล้ว)
  'GET /api/line/preview': (b, q) => {
    // parts = ค่าที่ยังไม่บันทึก (ดูตัวอย่างก่อนบันทึก)
    try { const p = JSON.parse(q.get('parts') || 'null'); linePartsOvr = p && typeof p === 'object' ? cleanParts(p, LINE_PARTS) : null; } catch { linePartsOvr = null; }
    try { const k = /^\d{4}-\d{2}-\d{2}$/.test(q.get('date') || '') ? q.get('date') : dayKey(Date.now());
      return { text: lineTextOf(q.get('kind'), k), ...(q.get('flex') ? { flex: lineFlexOf(q.get('kind'), k) } : {}) }; }
    finally { linePartsOvr = null; }
  },
  'POST /api/line/test-alert': async () => {
    const L = data.settings.line || {};
    if (!L.token) throw new Error('ยังไม่ได้ใส่ Channel access token');
    await linePost(L.token, L.to, `🔔 ทดสอบแจ้งเตือนจาก ${data.settings.shopName || 'ED POS'}\nถ้าเห็นข้อความนี้ แปลว่าการแจ้งเตือนทันทีใช้ได้แล้ว`);
  },
  'POST /api/line/test': async b => {
    const L = data.settings.line || (data.settings.line = cleanLine({}));
    // b.parts = ทดสอบรอบส่งเพิ่ม (เนื้อหาที่ยังไม่บันทึกก็ได้)
    const parts = b.parts && typeof b.parts === 'object' ? cleanParts(b.parts, LINE_PARTS) : undefined;
    try { await sendLine(dayKey(Date.now()), ['week', 'month'].includes(b.kind) ? b.kind : 'day', undefined, parts); L.lastErr = ''; } catch (e) { L.lastErr = e.message; throw e; }
  },

  // สั่งด้วยเสียง: สอนคำที่ร้านเรียก → เมนู (เช่น "ช้างใหญ่" = ช้าง ขวดใหญ่) · พนักงานสอนได้ตอนเลือกคำที่ระบบไม่แน่ใจ
  // settings.voiceAliases = [{p: คำ (ตัดช่องว่าง ตัวเล็ก), m: menuId, c: [ตัวเลือก]}] ใหม่สุดอยู่หน้า เก็บไม่เกิน 500
  'POST /api/voice/alias': b => {
    const p = voiceKey(b.p);
    if (p.length < 2) throw new Error('คำสั้นเกินไป');
    const m = data.menu.find(x => x.id === b.m);
    if (!m) throw new Error('ไม่พบเมนูนี้');
    const c = Array.isArray(b.c) ? b.c.map(x => String(x).trim().slice(0, 40)).filter(Boolean).slice(0, 5) : [];
    const list = (data.settings.voiceAliases || []).filter(a => a.p !== p);
    list.unshift({ p, m: m.id, ...(c.length ? { c } : {}) });
    data.settings.voiceAliases = list.slice(0, 500);
  },
  // แก้คำที่ตัวแปลงเสียงได้ยินผิด: ได้ยิน f = หมายถึง t (เช่น เพชรน้อย = เผ็ดน้อย) · ใช้กับทุกเมนู
  'POST /api/voice/word': b => {
    const f = voiceKey(b.f), t = voiceKey(b.t);
    if (f.length < 2 || !t) throw new Error('ใส่ทั้งคำที่ได้ยินและคำที่หมายถึง');
    if (f === t) throw new Error('สองคำนี้เหมือนกัน');
    // c = หมายถึงตัวเลือก (เช่น แข็งน้อย = น้ำแข็งน้อย) → ใช้เป็นตัวเลือกของจานเท่านั้น ไม่แทนคำทั้งประโยค
    data.settings.voiceWords = [{ f, t, ...(b.c ? { c: 1 } : {}) }, ...(data.settings.voiceWords || []).filter(w => w.f !== f)].slice(0, 300);
  },
  'POST /api/voice/word/delete': b => {
    const f = voiceKey(b.f);
    data.settings.voiceWords = (data.settings.voiceWords || []).filter(w => w.f !== f);
  },
  'POST /api/voice/alias/delete': b => {
    const p = voiceKey(b.p);
    data.settings.voiceAliases = (data.settings.voiceAliases || []).filter(a => a.p !== p);
  },

  // ยอดวันนี้ตอนนี้ เทียบที่คาด
  'GET /api/pace': () => paceToday(),
  // จุดคุ้มทุน
  'GET /api/breakeven': () => breakEven(),
  'POST /api/finance': b => {
    const fixed = (Array.isArray(b.fixed) ? b.fixed : []).slice(0, 30).map(x => ({ name: String(x.name || '').trim().slice(0, 40), amt: Math.max(0, Math.round(+x.amt || 0)) })).filter(x => x.name || x.amt);
    data.settings.finance = { fixed, foodPct: Math.min(95, Math.max(0, Math.round((+b.foodPct || 0) * 10) / 10)) };
    return breakEven();
  },
  // วัตถุดิบ
  'POST /api/ingredients': b => { data.ingredients = cleanIngredients(b.list); return { ok: true, list: data.ingredients }; },
  // ต้นทุนวัตถุดิบต่อจาน
  'GET /api/dishcost': () => ({ dishes: dishCosts() }),
  // วิเคราะห์เมนูแบบมือโปร: /api/menu-eng?from=&to=&scope=food|drink|dessert|all|cat:ชื่อหมวด
  'GET /api/menu-eng': (b, q) => {
    const ok = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
    const to = ok(q.get('to')) ? q.get('to') : dayKey(Date.now()), from = ok(q.get('from')) ? q.get('from') : to;
    if (from > to) throw new Error('วันเริ่มต้องไม่เกินวันสุดท้าย');
    return menuEng(from, to, q.get('scope') || '');
  },
  // ---------- AI (Gemini) ----------
  'GET /api/ai': () => AI.status(),
  // {key ('-' = ลบ, ว่าง = คงเดิม), model, line}
  'POST /api/ai/settings': b => {
    const c = { ...(data.settings.ai || {}) };
    // คัดลอกมามักติดช่องว่าง/ขึ้นบรรทัด/อักษรล่องหน/เครื่องหมายคำพูด หรือข้อความรอบๆ → ล้างออก
    // คีย์ Google มีหลายแบบ (AIza… และแบบใหม่ที่มีจุด) → รับตัวอักษร ASCII ที่ใช้ในคีย์ได้ แล้วให้ปุ่ม "ทดสอบ" ตรวจจริงกับ Google
    let key = String(b.key ?? '').normalize('NFKC').replace(/[\s\u200b-\u200f\u2060\ufeff"'`“”‘’<>]/g, '');
    const m = /AIza[\w-]{30,}/.exec(key); if (m) key = m[0];
    if (key === '-') delete c.key;
    else if (key) {
      if (!/^[\x21-\x7e]{20,300}$/.test(key)) throw new Error('API key มีตัวอักษรแปลก (อาจคัดลอกมาไม่ครบ) · คัดลอกใหม่จาก aistudio.google.com แล้วกดทดสอบ');
      c.key = key;
    }
    if (b.model !== undefined) c.model = String(b.model || '').trim().replace(/[^\w.-]/g, '').slice(0, 60);
    if (b.line !== undefined) c.line = !!b.line;
    data.settings.ai = c;
    return AI.status();
  },
  'POST /api/ai/test': () => AI.test(),
  'POST /api/ai/ask': b => AI.ask(b.q, b.history, b.rid),
  'GET /api/ai/progress': (b, q) => AI.progress(q.get('rid')),
  // ความจำของ AI: {add: 'ข้อความ'} | {remove: 'คำ'} · ตอบรายการทั้งหมด
  'GET /api/ai/notes': () => ({ notes: AI.notes() }),
  'POST /api/ai/notes': b => { if (b.add) AI.noteAdd(b.add); if (b.remove) AI.noteDel(b.remove); return { notes: AI.notes() }; },
  // 🔥 เมนูไทยที่กำลังไวรัล: GET = ผลที่มีอยู่ (ไม่เรียก AI) · POST = หา (วันละครั้ง · force = หาใหม่)
  'GET /api/ai/trends': () => ({ trends: AI.trendsCached() }),
  'POST /api/ai/trends': b => AI.trends(!!b.force),
  'POST /api/ai/summary': b => AI.summary(b.from, b.to, !!b.force),
  'POST /api/ai/forecast': b => AI.forecast(!!b.force),
  'GET /api/usage': (b, q) => {
    const ok = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
    const to = ok(q.get('to')) ? q.get('to') : dayKey(Date.now()), from = ok(q.get('from')) ? q.get('from') : to;
    return usageReport(from, to);
  },
  // อากาศ
  'GET /api/weather': () => weatherInfo(),
  'POST /api/weather': async b => {
    const lat = +b.lat, lon = +b.lon;
    if (b.on && !(lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180)) throw new Error('พิกัดไม่ถูกต้อง');
    const old = wxCfg();
    data.settings.weather = { on: !!b.on, lat: lat || 13.7563, lon: lon || 100.5018, place: String(b.place || '').trim().slice(0, 40) || 'ร้าน' };
    // ย้ายที่ตั้ง → ข้อมูลอากาศเดิมใช้ไม่ได้ ดึงใหม่ทั้งหมด
    if (Math.abs(old.lat - data.settings.weather.lat) > 0.01 || Math.abs(old.lon - data.settings.weather.lon) > 0.01) { weather.daily = {}; weather.archAt = 0; }
    rainCache = null;
    if (b.on) { weather.at = 0; await fetchWeather(true); }
    return weatherInfo();
  },

  // พยากรณ์: 7 วันถัดไป (เริ่มพรุ่งนี้) + ความแม่นย้อนหลัง 14 วัน
  'GET /api/forecast': () => {
    const today = dayKey(Date.now());
    return { ...forecastRange(addDays(today, 1), 7, today), accuracy: fcAccuracy(today), busyPct: FC_BUSY };
  },

  // รายงานยอดขาย: /api/report?from=2026-10-01&to=2026-10-12 (ส่งพารามิเตอร์มาใน body ของ GET ไม่ได้ จึงอ่านจาก query)
  'GET /api/report': (b, q) => {
    const ok = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
    const to = ok(q.get('to')) ? q.get('to') : dayKey(Date.now());
    const from = ok(q.get('from')) ? q.get('from') : to;
    if (from > to) throw new Error('วันเริ่มต้องไม่เกินวันสุดท้าย');
    return buildReport(from, to);
  },

  // ประวัติการสั่ง (หน้าสั่งอาหาร): บิลของวันที่เลือก ทั้งจ่ายแล้ว ยกเลิก และที่ยังเปิดอยู่ (วันนี้)
  // บิลละเอียดเก็บไว้ 7 วัน (complete = false → วันนั้นเก่ากว่าที่เก็บ บิลอาจไม่ครบ)
  'GET /api/history': (b, q) => {
    const today = dayKey(Date.now());
    const k = /^\d{4}-\d{2}-\d{2}$/.test(q.get('date') || '') ? q.get('date') : today;
    const orders = data.orders.filter(o => o.status === 'paid' ? dayKey(o.paidAt) === k : o.status === 'void' ? dayKey(o.voidedAt) === k
      : o.status === 'open' && k === today);
    const ids = new Set(orders.map(o => o.id));
    const keepFrom = new Date(bizStart(addDays(today, -KEEP_DAYS)));
    return { date: k, orders, items: data.items.filter(i => ids.has(i.orderId)), complete: k >= dayKey(keepFrom) };
  },

  // เลขรุ่นของข้อมูล (เปลี่ยนทุกครั้งที่บันทึก) · หน้าเว็บถามทุก 15 วินาที ถ้าไม่ตรงกับที่มี → โหลดข้อมูลใหม่
  // กันกรณีสาย /events ตายเงียบๆ (มือถือพักหน้าจอ/สลับ Wi-Fi) แล้วเมนูที่เพิ่งแก้ไม่ขึ้น
  'GET /api/rev': () => ({ rev: data.rev || 0 }),

  'GET /api/state': () => {
    const dayStart = bizStart(dayKey(Date.now()));   // บิลของวันขายนี้ (ตัดรอบตามที่ตั้ง)
    const orders = data.orders.filter(o => o.status === 'open' || o.paidAt >= dayStart || o.voidedAt >= dayStart);
    const ids = new Set(orders.map(o => o.id));
    const rc = data.settings.receipt, imgs = rc.images || {};
    const settings = { ...data.settings, receipt: { ...rc, images: undefined, has: { logo: !!imgs.logo, footer: !!imgs.footer }, imgV: rc.imgV || 0 },
      // โทเค็น LINE ไม่ส่งออกไปหน้าเว็บ (หน้าสั่งอาหารก็อ่าน /api/state ได้)
      line: { ...(data.settings.line || {}), token: undefined, hasToken: !!data.settings.line?.token, counts: lineCountsOf() },
      ai: { ...(data.settings.ai || {}), key: undefined, hasKey: !!data.settings.ai?.key },
      presetModified: presetModified() };
    return { rev: data.rev || 0, settings, menu: data.menu, categories: data.categories, optionSets: data.optionSets, ingredients: data.ingredients || [], orders,
             items: data.items.filter(i => ids.has(i.orderId)), events: data.events, now: Date.now() };
  },

  'POST /api/settings': b => {
    const s = { ...data.settings, ...b };
    s.ai = data.settings.ai;   // AI ตั้งที่ /api/ai/settings เท่านั้น (หน้าเว็บไม่มีคีย์ ส่งมาทับจะทำคีย์หาย)
    if (!s.ai) delete s.ai;
    if (b.nodes) s.nodes = { main: normUrl(b.nodes.main), standby: normUrl(b.nodes.standby) };
    if (b.payments) {
      const p = { ...data.settings.payments, ...b.payments };
      p.cardFeePct = Math.min(20, Math.max(0, Number(p.cardFeePct) || 0));
      if (!p.cash && !p.transfer && !p.card) throw new Error('ต้องเปิดวิธีชำระเงินอย่างน้อย 1 วิธี');
      s.payments = p;
    }
    if (b.layout) s.layout = cleanLayout(b.layout);
    if (b.printers) s.printers = cleanPrinters(b.printers);
    if (b.kdsScreens) s.kdsScreens = cleanScreens(b.kdsScreens);
    if ('receiptCopies' in b) s.receiptCopies = Math.min(5, Math.max(1, Math.round(Number(b.receiptCopies)) || 1));
    if (!s.printers.some(p => p.id === s.receiptPrinter)) s.receiptPrinter = s.printers[0]?.id || '';
    if (b.receipt) {
      const old = data.settings.receipt, imgs = { ...(old.images || {}) };
      const num = (v, lo, hi, d) => { v = Number(v); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : d; };
      const r = { ...old, ...b.receipt };
      for (const k of ['logo', 'footer']) {
        const v = b.receipt.images?.[k];
        if (v === null) delete imgs[k];
        else if (typeof v === 'string') {
          if (!IMG_RE.test(v) || v.length > 700000) throw new Error('รูปไม่ถูกต้องหรือใหญ่เกินไป');
          imgs[k] = v;
        }
      }
      r.images = imgs;
      if (b.receipt.images) r.imgV = Date.now();
      r.logoWidth = num(r.logoWidth, 10, 100, 60); r.footerImgWidth = num(r.footerImgWidth, 10, 100, 50);
      r.nameSize = num(r.nameSize, 24, 60, 36); r.footerSize = num(r.footerSize, 18, 34, 22);
      r.logoMode = r.logoMode === 'threshold' ? 'threshold' : 'dither';
      r.footerImgMode = r.footerImgMode === 'dither' ? 'dither' : 'threshold';
      r.header = String(r.header || '').slice(0, 500);
      for (const k of ['showNo', 'showTime', 'showTable', 'showType']) r[k] = r[k] !== false;
      r.lang = LANGS.includes(r.lang) ? r.lang : 'th';
      r.headerEn = String(r.headerEn || '').slice(0, 500); r.footerEn = String(r.footerEn || '').slice(0, 500);
      s.receipt = r;
    }
    if (b.i18n) s.i18n = cleanI18n(b.i18n);
    if (b.ticket) s.ticket = cleanTicket(b.ticket);
    if (b.orderUi) s.orderUi = cleanOrderUi(b.orderUi);
    if (b.line) s.line = cleanLine(b.line, data.settings.line || {});
    if ('voidApproval' in b) s.voidApproval = !!b.voidApproval;
    if ('dayCutoff' in b) s.dayCutoff = Math.min(8, Math.max(0, Math.round(Number(b.dayCutoff) || 0)));
    data.settings = s;
    if (b.printers || b.kdsScreens) fixMenuRefs();
    // ตั้งค่าเมนูทั้งร้านพร้อมกันจากหน้าเครื่องพิมพ์/จอครัว: menuPrinters = {menuId: [printerIds]}
    for (const [k, list] of [['menuPrinters', s.printers], ['menuScreens', s.kdsScreens]]) {
      if (!b[k] || typeof b[k] !== 'object') continue;
      for (const m of data.menu) if (Array.isArray(b[k][m.id])) m[k === 'menuPrinters' ? 'printers' : 'screens'] = pickIds(b[k][m.id], list);
    }
  },

  // ---------- เมนู ----------
  'POST /api/menu': b => { data.menu = (b.menu || []).map(cleanMenuItem); },  // แทนทั้งหมด (แบบเดิม)
  // ---------- ชุดตัวเลือกสำเร็จรูป ----------
  'POST /api/optionsets/save': b => {
    const g = cleanGroup(b.set || {});
    if (!g.choices.length) throw new Error('ใส่ตัวเลือกอย่างน้อย 1 อย่าง');
    let id = b.set?.id;
    const i = id ? data.optionSets.findIndex(s => s.id === id) : -1;
    if (i < 0) { do { id = newId('os'); } while (data.optionSets.some(s => s.id === id)); data.optionSets.push({ id, ...g }); }
    else data.optionSets[i] = { id, ...g };
    // ใช้กับเมนูที่เลือก (ถ้าส่ง menuIds มา): เพิ่มให้เมนูที่ติ๊ก เอาออกจากเมนูที่ไม่ติ๊ก
    if (Array.isArray(b.menuIds)) {
      const on = new Set(b.menuIds);
      for (const m of data.menu) {
        const has = (m.groups || []).some(x => x.ref === id);
        if (on.has(m.id) && !has) m.groups = [...(m.groups || []), { ref: id }];
        if (!on.has(m.id) && has) m.groups = m.groups.filter(x => x.ref !== id);
      }
    }
    return { id };
  },
  'POST /api/optionsets/delete': b => {
    data.optionSets = data.optionSets.filter(s => s.id !== b.id);
    for (const m of data.menu) m.groups = (m.groups || []).filter(x => x.ref !== b.id);
  },

  'POST /api/menu/save': b => {
    const item = cleanMenuItem(b.item || {});
    const i = data.menu.findIndex(m => m.id === item.id);
    if (i >= 0) data.menu[i] = item; else data.menu.push(item);
    if (!data.categories.includes(item.category)) data.categories.push(item.category);
    return { id: item.id };
  },
  // นำเข้าเมนูทั้งร้านจากไฟล์ (หลังร้าน > เมนู > นำเข้าเมนูจากไฟล์) → แทนที่เมนูและหมวดเดิมทั้งหมด
  //  file = {edpos:'menu', categories, optionSets:[{id,...}], menu:[{name, category, price, groups:[{ref}|กลุ่ม], grid, route:'kitchen'|'drink'}], i18n}
  //  ชุดตัวเลือกชื่อเดียวกับที่มีอยู่ → แทนที่ (id เดิม) · route kitchen = เครื่องครัว + จอแรก, drink = เครื่องหน้าร้าน ไม่ขึ้นจอ
  //  บิลที่เปิดอยู่ไม่กระทบ (จานเก็บชื่อ/ราคาไว้แล้ว)
  'POST /api/menu/import': b => {
    const f = b.file;
    if (!f || f.edpos !== 'menu' || !Array.isArray(f.menu) || !f.menu.length) throw new Error('ไฟล์นี้ไม่ใช่ไฟล์เมนูของ ED POS');
    if (f.menu.length > 1000) throw new Error('เมนูเยอะเกินไป');
    const sets = JSON.parse(JSON.stringify(data.optionSets)), idMap = {};
    for (const os of f.optionSets || []) {
      const g = cleanGroup(os); if (!g.choices.length) continue;
      let ex = sets.find(s => s.name === g.name);
      if (ex) Object.assign(ex, g);
      else { let id; do { id = newId('os'); } while (sets.some(s => s.id === id)); ex = { id, ...g }; sets.push(ex); }
      idMap[os.id] = ex.id;
    }
    const S0 = data.settings, prn = S0.printers;
    const kp = prn.find(p => p.id === 'kitchen') || prn.find(p => p.id !== S0.receiptPrinter) || prn[0];
    const fp = prn.find(p => p.id === 'front') || prn.find(p => p.id === S0.receiptPrinter) || prn[0];
    const oldSets = data.optionSets; data.optionSets = sets;   // cleanMenuItem ตรวจ ref กับชุดใหม่
    let items;
    try {
      items = f.menu.map((m, i) => {
        try {
          const drink = m.route === 'drink';
          return cleanMenuItem({ ...m, id: '', available: true,
            groups: (m.groups || []).map(g => (g.ref ? (idMap[g.ref] ? { ref: idMap[g.ref] } : null) : g)).filter(Boolean),
            // ไฟล์ที่ส่งออกจาก ED POS มีเครื่องพิมพ์/จอของแต่ละเมนูมาด้วย → ใช้ตามนั้นถ้าร้านนี้มีเครื่องนั้น ไม่มีก็ใช้ตาม route
            printers: Array.isArray(m.printers) && pickIds(m.printers, prn).length ? m.printers : [(drink ? fp : kp)?.id].filter(Boolean),
            screens: Array.isArray(m.screens) && (!m.screens.length || pickIds(m.screens, S0.kdsScreens).length) ? m.screens
              : drink ? [] : [S0.kdsScreens[0].id] });
        } catch (e) { throw new Error(`รายการที่ ${i + 1} (${m.name || '?'}): ${e.message}`); }
      });
    } catch (e) { data.optionSets = oldSets; throw e; }
    data.menu = items;
    data.categories = [...new Set([...(f.categories || []), ...items.map(m => m.category)].map(c => String(c).trim()).filter(Boolean))];
    if (f.i18n?.en) S0.i18n = cleanI18n({ ...S0.i18n, en: { ...(S0.i18n?.en || {}), ...f.i18n.en } });
    if (Array.isArray(f.catGroups)) routes['POST /api/categories']({ groups: f.catGroups });
    return { count: items.length, categories: data.categories.length };
  },
  'POST /api/menu/delete': b => { data.menu = data.menu.filter(m => m.id !== b.id); },
  'POST /api/menu/available': b => {
    const m = data.menu.find(x => x.id === b.id);
    if (!m) throw new Error('ไม่พบเมนู');
    m.available = !!b.available;
  },
  // ลำดับเมนูในหมวด: ids เรียงตามที่ต้องการ
  'POST /api/menu/reorder': b => {
    const pos = new Map((b.ids || []).map((id, i) => [id, i]));
    const moved = data.menu.filter(m => pos.has(m.id)).sort((x, y) => pos.get(x.id) - pos.get(y.id));
    let k = 0;
    data.menu = data.menu.map(m => (pos.has(m.id) ? moved[k++] : m));
  },
  // หมวดหมู่: ตั้งลำดับใหม่ / เปลี่ยนชื่อ / ลบ (ลบได้เมื่อไม่มีเมนูในหมวด)
  'POST /api/categories': b => {
    if (b.rename) {
      const from = b.rename.from, to = String(b.rename.to || '').trim();
      if (!to) throw new Error('ใส่ชื่อหมวด');
      if (from !== to && data.categories.includes(to)) throw new Error('มีหมวดชื่อนี้แล้ว');
      data.categories = data.categories.map(c => (c === from ? to : c));
      data.menu.forEach(m => { if (m.category === from) m.category = to; });
      for (const g of data.settings.catGroups || []) g.cats = g.cats.map(c => (c === from ? to : c));
    }
    // หมวดใหญ่: [{name, cats:[ชื่อหมวด]}] · หมวดหนึ่งอยู่ได้หมวดใหญ่เดียว · หมวดที่ไม่อยู่ในหมวดใหญ่ไหน = "อื่นๆ"
    if (Array.isArray(b.groups)) {
      const seen = new Set(), names = new Set();
      data.settings.catGroups = b.groups.slice(0, 30).map(g => {
        const name = String(g?.name || '').trim().slice(0, 30);
        if (!name || names.has(name)) return null;
        names.add(name);
        const cats = (Array.isArray(g.cats) ? g.cats : []).map(String).filter(c => !seen.has(c) && seen.add(c));
        return { name, cats };
      }).filter(Boolean);
    }
    if (b.add) {
      const n = String(b.add).trim();
      if (!n) throw new Error('ใส่ชื่อหมวด');
      if (data.categories.includes(n)) throw new Error('มีหมวดชื่อนี้แล้ว');
      data.categories.push(n);
    }
    if (b.remove) {
      if (data.menu.some(m => m.category === b.remove)) throw new Error('ย้ายหรือลบเมนูในหมวดนี้ก่อน');
      data.categories = data.categories.filter(c => c !== b.remove);
      for (const g of data.settings.catGroups || []) g.cats = g.cats.filter(c => c !== b.remove);
    }
    if (Array.isArray(b.order)) {
      const rest = data.categories.filter(c => !b.order.includes(c));
      data.categories = [...b.order.filter(c => data.categories.includes(c)), ...rest];
    }
  },

  // สั่งอาหาร: เพิ่มรายการเข้าบิลที่เปิดอยู่ของโต๊ะนั้น หรือเปิดบิลใหม่
  'POST /api/order': (b, q, req) => {
    const by = whoOf(req).name;
    if (b.table != null) b.table = String(b.table).trim();   // test-1.93 กัน 1 กับ "1" เปิดเป็น 2 บิล
    if (!b.table || !Array.isArray(b.items) || !b.items.length) throw new Error('ข้อมูลไม่ครบ');
    // test-1.95 กดส่งซ้ำหลังสัญญาณหลุด (ครั้งแรกถึงเครื่องหลักแล้วแต่คำตอบหาย) → ไม่บันทึกซ้ำ คืนรายการเดิม
    const rid = b.rid ? String(b.rid).slice(0, 60) : '';
    if (rid) {
      const dup = data.items.filter(i => i.rid === rid);
      if (dup.length) { const o = data.orders.find(x => x.id === dup[0].orderId);
        return { orderId: dup[0].orderId, added: dup.map(i => i.id), items: dup, table: o ? o.table : b.table, moved: !!o && String(o.table) !== b.table, dup: true }; }
    }
    // ตรวจทุกรายการก่อน ถ้ามีรายการไหนผิดจะไม่บันทึกเลยสักรายการ
    const lines = b.items.map(it => {
      // เมนูพิเศษ: พนักงานพิมพ์ชื่อและราคาเอง (ไม่อยู่ในรายการเมนู)
      if (it.custom) {
        const name = String(it.custom.name || '').trim().slice(0, 60);
        const price = Number(it.custom.price);
        if (!name) throw new Error('ใส่ชื่อเมนูพิเศษ');
        if (!(price >= 0) || price > 100000) throw new Error(`ราคา ${name} ไม่ถูกต้อง`);
        // เลือกเครื่องพิมพ์/จอเองตอนสั่ง (รองรับแบบเก่า station: 'front'|'kitchen')
        const S0 = data.settings;
        const printers = Array.isArray(it.custom.printers) ? pickIds(it.custom.printers, S0.printers)
          : pickIds([it.custom.station === 'front' ? 'front' : 'kitchen'], S0.printers);
        const screens = Array.isArray(it.custom.screens) ? pickIds(it.custom.screens, S0.kdsScreens)
          : it.custom.kds === false ? [] : [S0.kdsScreens[0].id];
        const m = { id: 'custom', name, price: r2(price), category: 'เมนูพิเศษ', printers, screens, groups: [] };
        return { it, m, ch: { names: [], add: 0, opts: [], alerts: [] } };
      }
      const m = data.menu.find(x => x.id === it.menuId);
      if (!m) throw new Error('ไม่พบเมนู (อาจถูกลบไปแล้ว) ลองโหลดหน้าใหม่');
      if (m.available === false) throw new Error(`${m.name} หมดแล้ว`);
      const thai = !!it.thai && hasThaiPrice(m);
      return { it, m, thai, ch: resolveChoices(m, it.choices ?? it.option, thai) };
    });
    let order = data.orders.find(o => String(o.table) === b.table && o.status === 'open'), moved = false;
    // test-1.93 อีกเครื่องย้าย/รวมโต๊ะนี้ไปแล้ว แต่เครื่องนี้ยังเปิดโต๊ะเดิมอยู่ → ส่งเข้าบิลที่ย้ายไป (ไม่เปิดบิลใหม่ที่โต๊ะเดิม)
    if (b.orderId) {
      let mo = data.orders.find(o => o.id === b.orderId && o.status === 'open');
      if (!mo) { const it = data.items.find(i => i.movedFrom === b.orderId); if (it) mo = data.orders.find(o => o.id === it.orderId && o.status === 'open'); }
      if (mo && String(mo.table) !== b.table) { order = mo; moved = true; }
    }
    // test-1.95 เปิดบิลกลับบ้านใหม่ แต่เลขคิวนี้อีกเครื่องเพิ่งเปิดไป (สองเครื่องได้ "เลขถัดไป" เลขเดียวกัน) → ให้เลขใหม่ ไม่รวมกับลูกค้าคนอื่น
    let renamed = '';
    if (order && b.fresh && !b.orderId && !moved && String(b.table).startsWith('TA')) {
      const busy = new Set(data.orders.filter(o => o.status === 'open').map(o => String(o.table)));
      let t;
      if (/^TA\d+$/.test(b.table)) {
        const dayStart = bizStart(dayKey(Date.now()));
        const nums = data.orders.filter(o => o.status === 'open' || (o.paidAt || o.voidedAt || 0) >= dayStart).map(o => String(o.table))
          .filter(x => /^TA\d+$/.test(x)).map(x => +x.slice(2));
        let n = Math.max(0, ...nums) + 1; while (busy.has('TA' + n)) n++; t = 'TA' + n;
      } else { let n = 2; while (busy.has(`${b.table} ${n}`)) n++; t = `${b.table} ${n}`; }
      renamed = b.table; b.table = t; order = null; moved = true;
    }
    if (!order) {
      order = { id: newId('o'), table: b.table, status: 'open', createdAt: Date.now(), openedBy: by };
      data.orders.push(order);
    }
    order.kdsCleared = false;
    order.kdsDone = false; order.kdsDoneOn = {}; // สั่งเพิ่มหลังกดเสร็จทั้งโต๊ะ → กลับขึ้นจอ
    const added = [];
    for (const { it, m, ch, thai } of lines) {
      const printers = [...(m.printers || [])], screens = [...(m.screens || [])];
      const item = {
        id: newId('i'), orderId: order.id, menuId: m.id, name: m.name,
        option: ch.names.join(' '), opts: ch.opts,
        alerts: ch.alerts.length ? ch.alerts : undefined,  // เช่น แพ้ถั่ว → ครัวเห็นเป็นสีแดง
        splits: ch.split?.length ? ch.split : undefined,   // ตัวเลือกที่พิมพ์ใบแยกไปอีกเครื่อง เช่น ไข่ดาว → หน้าร้าน
        note: String(it.note || '').trim(), qty: Math.max(1, it.qty | 0),
        takeaway: !!it.takeaway || !!it.abroad || String(b.table).startsWith('TA'), // ห่อกลับบ้าน (นั่งโต๊ะก็ห่อได้รายจาน)
        abroad: !!it.abroad || undefined,  // กลับต่างประเทศ (ห่อแบบเดินทางไกล)
        custom: m.id === 'custom' || undefined,
        thai: thai || undefined,   // สั่งด้วยราคาคนไทย (พนักงานเห็นป้าย · ใบเสร็จไม่บอก)
        price: r2((ch.base ?? m.price) + ch.add),
        category: m.category, // เก็บไว้สำหรับรายงาน แม้ภายหลังจะย้ายหมวดเมนู
        printers, screens, by,   // by = ชื่อพนักงานที่สั่ง
        // เมนูที่ไม่ขึ้นจอไหนเลย (เครื่องดื่ม ของหวาน) ถือว่าเสร็จทันที ใช้ใบที่พิมพ์ออกแทน
        status: screens.length ? 'new' : 'done', createdAt: Date.now(),
        ...(rid ? { rid } : {}),
      };
      data.items.push(item);
      added.push(item.id);
    }
    return { orderId: order.id, added, items: data.items.filter(i => added.includes(i.id)), table: order.table, moved, ...(renamed ? { renamed } : {}) };
  },

  'POST /api/item/status': b => {
    for (const id of [].concat(b.ids || b.id)) {
      const it = data.items.find(x => x.id === id);
      // ใช้ได้แค่ new/done (ยกเลิกต้องผ่าน /api/item/cancel ที่ตรวจการจ่ายเงินและคืนสต๊อก)
      if (!['new', 'done'].includes(b.status)) throw new Error('สถานะไม่ถูกต้อง');
      if (it && it.status !== 'cancelled') { it.status = b.status; it.doneAt = b.status === 'done' ? Date.now() : null; }
    }
  },

  'POST /api/item/cancel': (b, q, req) => {
    const it = data.items.find(x => x.id === b.id);
    if (!it || it.status === 'cancelled') return;
    const ord = data.orders.find(o => o.id === it.orderId);
    // บิลปิดแล้ว (จ่ายครบ/ยกเลิกทั้งโต๊ะ) → ห้ามแก้ ยอดที่รับเงินไปแล้วจะไม่ตรงกับรายการ และสต๊อกจะถูกคืนผิด
    if (ord && ord.status !== 'open') throw new Error(`บิลนี้ปิดไปแล้ว ยกเลิก ${it.name} ไม่ได้`);
    if (ord && paidQtyOf(ord)[it.id]) throw new Error(`${it.name} จ่ายเงินไปแล้ว ยกเลิกไม่ได้`);
    if (ord?.payments?.some(p => p.kind === 'share')) throw new Error('บิลนี้เริ่มแยกจ่ายแล้ว ยกเลิกรายการไม่ได้');
    const wasCooking = onScreen(it) && it.status === 'new';
    it.status = 'cancelled';
    it.cancelledAt = Date.now(); it.cancelledBy = whoOf(req).name;
    it.kdsCancel = wasCooking; // ให้จอครัวแสดงว่า "ยกเลิก"
    const order = data.orders.find(o => o.id === it.orderId);
    if (wasCooking) addEvent('cancel', `ยกเลิก โต๊ะ ${order.table} ${it.name}${it.option ? ' ' + it.option : ''} x${it.qty}`);
  },

  // ยกเลิกทั้งโต๊ะ / ปิดโต๊ะที่ไม่มียอด (ลูกค้าสั่งแล้วไม่เอา)
  //  - ยังไม่ได้รับเงิน → ยกเลิกทุกจานที่เหลือ แล้วปิดบิลเป็น 'void' (ไม่นับยอดขาย แต่เก็บไว้ดูในรายงาน)
  //  - รับเงินไปบางส่วนแล้ว → ทำได้เมื่อไม่มียอดค้าง (จานที่เหลือถูกยกเลิกหมด) ปิดเป็นบิลที่จ่ายแล้วตามเงินที่รับจริง
  'POST /api/order/void': (b, q, req) => {
    const order = data.orders.find(o => o.id === b.orderId && o.status === 'open');
    if (!order) throw new Error('ไม่พบบิล (อาจปิดไปแล้ว)');
    const me = whoOf(req);
    const now = Date.now();
    const live = data.items.filter(i => i.orderId === order.id && i.status !== 'cancelled');
    const pays = order.payments || [];
    if (pays.length) {
      const subtotal = r2(live.reduce((s, i) => s + i.price * i.qty, 0));
      const left = r2(subtotal - pays.reduce((s, p) => s + p.amount, 0));
      if (left > 0.001) throw new Error(`บิลนี้รับเงินไปแล้วบางส่วน ยังค้างอีก ${left} บาท ยกเลิกทั้งโต๊ะไม่ได้ · ให้ยกเลิกเฉพาะจานที่ยังไม่จ่าย หรือรับเงินส่วนที่เหลือ`);
      const ms = [...new Set(pays.map(x => x.method))];
      Object.assign(order, { status: 'paid', paidAt: now, payMethod: ms.length === 1 ? ms[0] : 'split', subtotal,
        fee: r2(pays.reduce((s, x) => s + x.fee, 0)), total: r2(pays.reduce((s, x) => s + x.total, 0)), received: 0, paidBy: me.name });
      return { closed: true, paid: true };
    }
    // ตั้งให้ต้องอนุมัติ (หลังร้าน > รหัสผ่าน) และคนกดไม่ใช่หัวหน้า → ต้องมีรหัสเจ้าของร้านหรือหัวหน้า
    // บิลที่ไม่มีจานเหลือ (ปิดโต๊ะว่าง) ไม่ต้องอนุมัติ
    let approvedBy = '';
    if (live.length && data.settings.voidApproval && !me.lead) {
      if (b.approvePin == null || b.approvePin === '') { const e = new Error('ยกเลิกทั้งโต๊ะต้องให้หัวหน้าหรือเจ้าของร้านใส่รหัสอนุมัติ'); e.needApprove = true; throw e; }
      const ip = clientIp(req); checkPinLimit(ip);
      const h = pinHash(String(b.approvePin));
      approvedBy = h === data.auth.admin ? 'เจ้าของร้าน' : data.auth.staffs.find(s => s.lead && s.hash === h)?.name || '';
      if (!approvedBy) pinFailed(ip);
      pinFails.delete(ip);
    }
    const reason = String(b.reason || '').trim().slice(0, 100);
    const cooking = live.filter(i => onScreen(i) && i.status === 'new');
    for (const i of live) {
      i.kdsCancel = onScreen(i) && i.status === 'new';   // จอครัวเตือน "ยกเลิก" เฉพาะจานที่ยังไม่ได้ทำ
      i.status = 'cancelled'; i.cancelledAt = now;
    }
    Object.assign(order, { status: 'void', voidedAt: now, voidReason: reason, voidedBy: me.name, ...(approvedBy ? { approvedBy } : {}) });
    if (live.length) {
      addEvent('cancel', `ยกเลิกทั้งโต๊ะ ${order.table}${reason ? ' (' + reason + ')' : ''}`);
      const amt = r2(live.reduce((s, i) => s + i.price * i.qty, 0)), n = live.reduce((s, i) => s + i.qty, 0);
      lineAlert('void', `🚫 ยกเลิกทั้งโต๊ะ ${String(order.table).startsWith('TA') ? 'กลับบ้าน ' + String(order.table).slice(2) : order.table}\n${n} จาน · ${amt.toLocaleString('en-US')} ฿`
        + `\nโดย ${me.name}${approvedBy ? ` · อนุมัติโดย ${approvedBy}` : ''}${reason ? `\nเหตุผล: ${reason}` : ''}`);
    }
    return { closed: true, voided: true, cancelled: live.map(i => i.id), cooking: cooking.length };
  },

  // ภาษาใบแจ้งยอด/ใบเสร็จของบิลนี้ (ลูกค้าต่างชาติ/คนไทย)
  'POST /api/order/lang': b => {
    const o = data.orders.find(x => x.id === b.orderId);
    if (!o) throw new Error('ไม่พบบิล');
    if (!LANGS.includes(b.lang)) throw new Error('ภาษาไม่ถูกต้อง');
    o.lang = b.lang;
  },

  // test-1.93 แก้บัคย้าย/รวมโต๊ะ:
  //  · รวมเข้าโต๊ะที่ครัวกด "เสร็จทั้งโต๊ะ" ไปแล้ว → จานที่ยังไม่ทำหายจากจอครัว (kdsDone ของโต๊ะปลายทางค้าง) → ล้างให้กลับขึ้นจอ
  //  · ย้ายไปโต๊ะเดิม → บิลถูกลบ รายการหายทั้งหมด → ไม่ทำอะไร
  //  · ชื่อโต๊ะว่าง/ตัวเลข → ปฏิเสธ/แปลงเป็นข้อความ (กัน 1 กับ "1" กลายเป็น 2 บิล)
  //  · จอครัวที่ยังถือเลขบิลเก่า (ก่อนรวม) กดเสร็จได้ตามปกติ (movedFrom)
  'POST /api/order/move': (b, q, req) => {
    const to = String(b.table ?? '').trim().slice(0, 40);
    if (!to) throw new Error('เลือกโต๊ะปลายทางก่อน');
    const order = data.orders.find(o => o.id === b.orderId && o.status === 'open');
    if (!order) throw new Error('ไม่พบบิล (อาจถูกย้าย รวม หรือปิดไปแล้ว) ลองเปิดโต๊ะใหม่');
    if (String(order.table) === to) return { orderId: order.id };
    const target = data.orders.find(o => String(o.table) === to && o.status === 'open' && o.id !== order.id);
    if (target) {
      // โต๊ะปลายทางมีบิลอยู่แล้ว → รวมบิล
      if (order.payments?.length || target.payments?.length) throw new Error('โต๊ะที่เริ่มแยกจ่ายแล้วรวมกับโต๊ะอื่นไม่ได้ ย้ายไปโต๊ะว่างแทน');
      const moved = data.items.filter(i => i.orderId === order.id);
      moved.forEach(i => { i.orderId = target.id; i.movedFrom = order.id; });
      if (!target.lang && order.lang) target.lang = order.lang;
      if (moved.some(i => i.status === 'new')) { target.kdsDone = false; target.kdsDoneOn = {}; target.kdsCleared = false; }
      data.orders = data.orders.filter(o => o.id !== order.id);
      addEvent('move', `รวมโต๊ะ ${order.table} ไปโต๊ะ ${to} · ${moved.length} รายการ · ${whoOf(req).name}`);
      return { orderId: target.id, merged: true };
    }
    addEvent('move', `ย้ายโต๊ะ ${order.table} ไปโต๊ะ ${to} · ${whoOf(req).name}`);
    order.table = to;
    return { orderId: order.id };
  },

  // ชำระเงิน
  //  mode ไม่ระบุ / 'full' → จ่ายยอดที่เหลือทั้งหมด
  //  'items' → จ่ายเฉพาะรายการที่เลือก lines: [{id, qty}] (แยกจำนวนได้ เช่น กะเพรา 2 จาน จ่ายจานเดียว)
  //  'share' → หารเท่า จ่าย 1 ส่วน: amount, parts (หารกี่คน)
  // รายการอาหารยังอยู่ในบิลเดิม (จอครัวไม่สะดุด) แต่ละครั้งที่จ่ายเก็บเป็น payments[] มีเลขใบเสร็จของตัวเอง
  'POST /api/order/pay': (b, q, req) => {
    const by = whoOf(req).name;
    // test-1.95 กดรับเงินซ้ำหลังสัญญาณหลุด → ไม่บันทึกการจ่ายซ้ำ
    const rid = b.rid ? String(b.rid).slice(0, 60) : '';
    if (rid) for (const o of data.orders) {
      if (o.payRid === rid) return { receiptNo: o.receiptNo, closed: true, dup: true };
      const p = (o.payments || []).find(x => x.rid === rid);
      if (p) return { receiptNo: p.receiptNo, paymentNo: p.no, closed: o.status === 'paid', left: o.status === 'paid' ? 0 : undefined, dup: true };
    }
    const order = data.orders.find(o => o.id === b.orderId && o.status === 'open');
    if (!order) throw new Error('ไม่พบบิล (อาจปิดไปแล้ว)');
    const pay = data.settings.payments;
    const method = ['cash', 'transfer', 'card'].includes(b.method) ? b.method : 'cash';
    if (!pay[method]) throw new Error('วิธีชำระเงินนี้ปิดอยู่');
    const its = data.items.filter(i => i.orderId === order.id && i.status !== 'cancelled');
    const subtotal = r2(its.reduce((s, i) => s + i.price * i.qty, 0));
    const pays = order.payments || [];
    const paidSoFar = r2(pays.reduce((s, p) => s + p.amount, 0));
    const remaining = r2(subtotal - paidSoFar);
    const mode = b.mode || 'full';
    const paidQty = paidQtyOf(order);
    let amount, lines;

    if (mode === 'items') {
      if (pays.some(p => p.kind === 'share')) throw new Error('บิลนี้เริ่มหารเท่าไปแล้ว แยกตามรายการไม่ได้ จ่ายส่วนที่เหลือแทน');
      lines = (b.lines || []).map(l => ({ id: l.id, qty: Math.floor(Number(l.qty) || 0) })).filter(l => l.qty > 0);
      if (!lines.length) throw new Error('เลือกรายการที่จะจ่ายก่อน');
      amount = 0;
      for (const l of lines) {
        const it = its.find(i => i.id === l.id);
        if (!it) throw new Error('รายการนี้ถูกยกเลิกหรือย้ายไปแล้ว ลองเปิดใหม่');
        if (l.qty > it.qty - (paidQty[it.id] || 0)) throw new Error(`${it.name} เหลือให้จ่าย ${it.qty - (paidQty[it.id] || 0)} ที่`);
        amount += it.price * l.qty;
      }
      amount = r2(amount);
    } else if (mode === 'share') {
      amount = r2(Number(b.amount));
      if (!(amount > 0)) throw new Error('ยอดไม่ถูกต้อง');
      if (amount > remaining + 0.001) throw new Error(`ยอดเกินที่ค้างอยู่ (${remaining})`);
      if (b.parts) order.splitN = Math.max(2, Math.min(50, b.parts | 0));
    } else {
      amount = remaining;
      // จ่ายส่วนที่เหลือหลังแยกตามรายการ → บันทึกว่าเหลือจานไหน
      if (pays.length && !pays.some(p => p.kind === 'share'))
        lines = its.map(i => ({ id: i.id, qty: i.qty - (paidQty[i.id] || 0) })).filter(l => l.qty > 0);
    }
    if (amount > remaining + 0.001) throw new Error('ยอดเกินที่ค้างอยู่');
    // test-1.95 ระหว่างเปิดหน้ารับเงิน อีกเครื่องสั่งเพิ่ม/ยกเลิก → ยอดที่ลูกค้าเห็นไม่ตรง (โอน/บัตร ปิดบิลด้วยยอดใหม่โดยไม่รู้ตัว)
    if (b.expect != null && Math.abs(amount - Number(b.expect)) > 0.009)
      throw new Error(`ยอดเปลี่ยนแล้ว (มีการสั่งเพิ่มหรือยกเลิกจากเครื่องอื่น) ยอดใหม่ ${amount} บาท ตรวจแล้วกดรับเงินอีกครั้ง`);

    const feePct = method === 'card' ? Number(pay.cardFeePct) || 0 : 0;
    const fee = r2(amount * feePct / 100), total = r2(amount + fee);
    const received = method === 'cash' ? Number(b.received) || 0 : 0;
    if (received && received < total) throw new Error('รับเงินไม่พอ');
    const now = Date.now();

    // จ่ายครั้งเดียวทั้งบิล (แบบเดิม)
    if (mode === 'full' && !pays.length) {
      Object.assign(order, { status: 'paid', paidAt: now, payMethod: method, subtotal, feePct, fee, total, received,
        receiptNo: nextReceiptNo(), paidBy: by, ...(rid ? { payRid: rid } : {}) });
      return { receiptNo: order.receiptNo, closed: true };
    }

    const p = { no: pays.length + 1, kind: mode === 'full' ? 'rest' : mode, lines, amount, method, feePct, fee, total,
      received, at: now, receiptNo: nextReceiptNo(), parts: mode === 'share' ? order.splitN : undefined, by, ...(rid ? { rid } : {}) };
    order.payments = [...pays, p];
    const left = r2(remaining - amount);
    if (left <= 0.001) {
      const ms = [...new Set(order.payments.map(x => x.method))];
      Object.assign(order, { status: 'paid', paidAt: now, payMethod: ms.length === 1 ? ms[0] : 'split', subtotal,
        fee: r2(order.payments.reduce((s, x) => s + x.fee, 0)), total: r2(order.payments.reduce((s, x) => s + x.total, 0)),
        received: 0 });
    }
    return { receiptNo: p.receiptNo, paymentNo: p.no, closed: left <= 0.001, left: Math.max(0, left) };
  },

  // ปุ่มล้างแท็บ "โต๊ะที่เสร็จแล้ว" บนหน้า KDS
  // ---------- จอ KDS แบบเดิม (ไฟล์ที่เคยใช้กับ OrderPin) ----------
  // ส่งข้อมูลรูปแบบเดียวกับ OrderPin เพื่อให้จอเดิมใช้ได้โดยไม่ต้องแก้
  // จอครัวหลายจอ: /api/orders?screen=<id> (ไม่ใส่ = จอแรก · all = ทุกจอรวมกัน)
  'GET /api/orders': (b, q) => {
    const screen = kdsScreenOf(q.get('screen'));
    const mine = i => (screen === 'all' ? onScreen(i) : itemScreens(i).includes(screen));
    const orders = [];
    for (const o of data.orders) {
      if (o.kdsDone || o.kdsDoneOn?.[screen]) continue;
      const its = data.items.filter(i => i.orderId === o.id && mine(i));
      const pend = its.filter(i => i.status === 'new');
      if (!pend.length) continue; // ทำครบทุกจาน → หลุดจากรายการ จอจะย้ายไปแท็บ "เสร็จแล้ว" เอง
      const dish = i => ({ id: i.id, name: i.name, quantity: i.qty, spec: '', at: i.createdAt, thai: !!i.thai, cat: catOf(i),
        price: r2((i.price || 0) * i.qty), by: i.by || '',   // test-1.72: จอครัว 2.0 แสดงราคา/ชื่อคนสั่งได้ (จอเดิมไม่ใช้)   // cat = หมวด (จอครัวซ่อนหมวดได้ เช่น ของทอดช่วงยุ่ง)   // thai = ราคาคนไทย   // at = เวลาที่สั่งจานนี้ (จอครัวใช้นับเวลาใหม่เมื่อสั่งเพิ่ม)
        extra_option: i.opts || (i.option ? [i.option] : []),
        // จานที่ห่อกลับทั้งที่นั่งโต๊ะ → ขึ้นเป็นหมายเหตุสีแดง "กลับบ้าน" (ออเดอร์กลับบ้านทั้งบิลมีป้ายที่หัวการ์ดอยู่แล้ว)
        remark: [...(i.alerts || []).map(a => '⚠ ' + a),
          i.abroad ? 'กลับต่างประเทศ' : i.takeaway && !String(o.table).startsWith('TA') ? 'กลับบ้าน' : '', i.note].filter(Boolean).join(' · ') });
      const ta = String(o.table).startsWith('TA');
      const first = Math.min(...its.map(i => i.createdAt));
      orders.push({
        id: o.id,
        table_num: ta ? '' : String(o.table),
        pick_up_code: ta ? String(o.table).slice(2) : '',
        order_type: ta ? 'takeaway' : 'dine_in',
        third_party_platform: '',
        is_urge: false,
        unpaid: ta && o.status !== 'paid', // กลับบ้านที่ยังไม่ได้ชำระเงิน → จอครัวขึ้นป้ายเตือน
        is_add_dish: pend.some(i => i.createdAt - first > 60000),
        is_need_cutlery: false,
        is_cancel: false,
        order_at: o.createdAt,
        by: o.openedBy || '',
        pending_dishes: pend.map(dish),
        completed_dishes: its.filter(i => i.status === 'done').map(dish),
        cancelled_dishes: its.filter(i => i.status === 'cancelled' && i.kdsCancel).map(dish),
      });
    }
    orders.sort((a, b) => a.order_at - b.order_at);
    const knownDishes = [...new Set(data.menu.filter(m => (screen === 'all' ? m.screens?.length : m.screens?.includes(screen))).map(m => m.name))];
    // จานที่เพิ่งยกเลิก (15 นาที) ให้จอครัวเตือนได้ แม้ทั้งโต๊ะหายไปจากรายการแล้ว
    const since = Date.now() - 15 * 60000;
    const cancelled = {
      orders: data.orders.filter(o => o.status === 'void' && o.voidedAt >= since).map(o => o.id),
      dishes: data.items.filter(i => i.kdsCancel && i.cancelledAt >= since).map(i => i.id),
    };
    const scr = data.settings.kdsScreens;
    // หมวดที่มีเมนูขึ้นจอนี้ (ให้จอครัวเลือกซ่อน) เรียงตามหลังร้าน
    const myCats = new Set(data.menu.filter(m => (screen === 'all' ? m.screens?.length : m.screens?.includes(screen))).map(m => m.category));
    const categories = [...data.categories.filter(c => myCats.has(c)), ...[...myCats].filter(c => !data.categories.includes(c))];
    return { ok: true, orders, knownDishes, categories, cancelled, screen: { id: screen, name: screen === 'all' ? 'ทุกจอ' : scr.find(k => k.id === screen)?.name },
      screens: scr, shopName: data.settings.shopName };
  },

  'POST /api/dish/complete': b => {
    // test-1.93 หาด้วยเลขจานอย่างเดียว (จอครัวอาจยังถือเลขบิลเก่าหลังรวมโต๊ะ)
    const it = data.items.find(x => x.id === b.dishes_id && (x.orderId === b.order_id || x.movedFrom === b.order_id))
      || data.items.find(x => x.id === b.dishes_id);
    if (!it || it.status === 'cancelled') return;
    it.status = b.status === 'pending' ? 'new' : 'done';
    it.doneAt = it.status === 'done' ? Date.now() : null;
    if (it.status === 'new') {
      delete it.servedAt;   // test-1.95 ครัวเรียกจานกลับมาทำใหม่ → ทำเสร็จอีกรอบต้องขึ้นจอคนเสิร์ฟอีก
      // test-1.98 จานกลับมา "ต้องทำ" แต่โต๊ะนี้เคยกด "เสร็จทั้งโต๊ะ" ไว้ → เอาโต๊ะกลับขึ้นจอครัวด้วย
      // (เดิมต้องมีคำสั่งเรียกโต๊ะกลับตามมาอีกคำสั่ง · ถ้าคำสั่งนั้นหลุดกลางทาง จานจะค้างทำแต่ไม่อยู่บนจอครัวเลย)
      const o = data.orders.find(x => x.id === it.orderId);
      if (o && (o.kdsDone || o.kdsDoneOn)) { o.kdsDone = false; for (const sc of itemScreens(it)) if (o.kdsDoneOn) delete o.kdsDoneOn[sc]; o.kdsCleared = false; }
    }
  },

  'POST /api/order/complete': b => {
    const o = data.orders.find(x => x.id === b.order_id);
    if (!o) {
      // test-1.93 บิลนี้ถูกรวมเข้าโต๊ะอื่นแล้ว → ทำให้เฉพาะจานที่มาจากบิลนี้ (ไม่แตะจานเดิมของโต๊ะปลายทาง)
      if (b.status === 'pending') return;
      const screen = kdsScreenOf(b.screen), mine = i => (screen === 'all' ? onScreen(i) : itemScreens(i).includes(screen));
      for (const i of data.items) if (i.movedFrom === b.order_id && mine(i) && i.status === 'new') { i.status = 'done'; i.doneAt = Date.now(); }
      return;
    }
    // กด "เสร็จทั้งโต๊ะ" มีผลเฉพาะจอที่กด (จอบาร์ไม่หาย ถ้าครัวกดเสร็จ)
    const screen = kdsScreenOf(b.screen);
    const mine = i => (screen === 'all' ? onScreen(i) : itemScreens(i).includes(screen));
    if (b.status === 'pending') { o.kdsDone = false; if (o.kdsDoneOn) delete o.kdsDoneOn[screen]; return; } // เรียกกลับ
    o.kdsDoneOn = { ...(o.kdsDoneOn || {}), [screen]: true };
    for (const i of data.items) if (i.orderId === o.id && mine(i) && i.status === 'new') { i.status = 'done'; i.doneAt = Date.now(); }
  },

  // ===== test-1.81 จอคนเสิร์ฟ (serve.html) =====
  // ready = จานที่ครัวกดเสร็จ ยังไม่ได้เสิร์ฟ (ภายใน 4 ชม.) · prep = เมนูที่ตั้ง "เตรียมให้ครัว" สั่งเข้ามา ยังไม่ได้เตรียม
  // served = ที่เพิ่งเสิร์ฟ (30 นาที) ไว้กดเรียกกลับ
  'GET /api/serve': () => {
    const now = Date.now(), since = now - 4 * 3600e3, oById = new Map(data.orders.map(o => [o.id, o]));
    const live = o => o && o.status !== 'void' && (o.status !== 'paid' || (o.paidAt || 0) >= now - 45 * 60000);
    const menuOf = i => data.menu.find(m => m.id === i.menuId);
    const row = (i, o) => {
      const ta = String(o.table).startsWith('TA');
      return { id: i.id, orderId: o.id, table: ta ? '' : String(o.table), pickup: ta ? String(o.table).slice(2) : '', takeaway: ta,
        name: i.name, qty: i.qty, opts: i.opts || (i.option ? [i.option] : []), cat: catOf(i), thai: !!i.thai,
        remark: [...(i.alerts || []), i.abroad ? 'กลับต่างประเทศ' : i.takeaway && !ta ? 'กลับบ้าน' : '', i.note].filter(Boolean).join(' · '),
        at: i.createdAt, doneAt: i.doneAt || null, servedAt: i.servedAt || null };
    };
    const ready = [], prep = [], served = [], cooking = [];
    for (const i of data.items) {
      if (i.status === 'cancelled' || (i.createdAt || 0) < since) continue;
      const o = oById.get(i.orderId); if (!live(o) && !(i.servedAt >= now - 30 * 60000)) continue;
      if (i.status === 'done' && onScreen(i) && !i.servedAt && live(o)) ready.push(row(i, o));
      else if (i.servedAt >= now - 30 * 60000) served.push(row(i, o));
      // test-1.96 จานที่ครัวยังทำอยู่ → จอคนเสิร์ฟแบบ "จอครัว" เห็นทั้งโต๊ะ (จานที่เสร็จไฮไลต์ขยายใหญ่)
      if (i.status === 'new' && onScreen(i) && live(o)) cooking.push(row(i, o));
      const m = menuOf(i);
      // test-1.83 ขึ้น "เตรียมให้ครัว" เมื่อ: ทั้งเมนูเปิดไว้ หรือ ตัวเลือกที่ลูกค้าเลือกเปิดไว้ (เช่น ราดข้าว)
      if (m && !i.prepAt && i.status === 'new' && live(o)) {
        const opts = i.opts || (i.option ? [i.option] : []);
        // test-1.90 ตัวเลือกชื่อมี "ราดข้าว/ข้าวราด" นับเป็นงานเตรียมเองอัตโนมัติ (ไม่ต้องตั้ง) → ขึ้นว่า "ข้าวราด"
        const RICE = /ราดข้าว|ข้าวราด/;
        const gs = groupsOf(m), hit = gs.flatMap(g => g.choices || []).filter(c => (c.prep || RICE.test(c.name)) && opts.includes(c.name));
        if (!hit.length) { const r = opts.find(x => RICE.test(x)); if (r) hit.push({ name: r, prep: true }); }
        const why = [...new Set(hit.map(c => c.name))];
        // test-1.85 ขนาดของจาน (กลุ่มชื่อ ขนาด/size หรือ ธรรมดา/พิเศษ/S/M/L) แสดงบนการ์ดเตรียม
        const sizeNames = new Set(gs.filter(g => /ขนาด|size|ไซซ์|ไซส์/i.test(g.name || '')).flatMap(g => (g.choices || []).map(c => c.name)));
        const size = opts.filter(x => sizeNames.has(x) || /^(ธรรมดา|พิเศษ|จัมโบ้|เล็ก|กลาง|ใหญ่|[SMLX]{1,3})$/i.test(x)).join(' · ');
        // test-1.90 ส่งทุกจานที่ยังไม่ได้ทำ → จอคนเสิร์ฟเลือกเองว่าเมนูไหน (ไม่ได้ราดข้าว) จะขึ้น · menuPrep = เปิดสวิตช์ไว้ที่หลังร้าน
        prep.push({ ...row(i, o), why, size, menuId: m.id, menuPrep: !!m.prep,
          label: hit.length ? (RICE.test(hit[0].name) ? 'ข้าวราด' : typeof hit[0].prep === 'string' ? hit[0].prep : 'เตรียม' + hit[0].name) : '' });
      }
    }
    ready.sort((a, b) => a.doneAt - b.doneAt); prep.sort((a, b) => a.at - b.at); served.sort((a, b) => b.servedAt - a.servedAt);
    const cats = new Set(data.menu.filter(m => m.screens?.length).map(m => m.category));
    const categories = [...data.categories.filter(c => cats.has(c)), ...[...cats].filter(c => !data.categories.includes(c))];
    const menus = data.menu.map(m => ({ id: m.id, name: m.name, cat: m.category, prep: !!m.prep }));
    // test-1.92 กลุ่มตัวเลือกทั้งหมด (ไว้ตั้งไอคอน/สีขนาดที่จอคนเสิร์ฟ)
    const og = new Map();
    for (const m of data.menu) for (const g of groupsOf(m)) { const k = g.name || 'ตัวเลือก'; if (!og.has(k)) og.set(k, new Set()); for (const c of g.choices || []) if (c.name) og.get(k).add(c.name); }
    const optGroups = [...og].map(([name, set]) => ({ name, choices: [...set] }));
    cooking.sort((a, b) => a.at - b.at);
    return { ok: true, ready, prep, cooking, served: served.slice(0, 40), categories, menus, optGroups, shopName: data.settings.shopName, now };
  },
  'POST /api/serve/done': b => {
    const ids = new Set([].concat(b.ids || []));
    for (const i of data.items) if (ids.has(i.id)) { if (b.undo) delete i.servedAt; else if (i.status === 'done' && !i.servedAt) i.servedAt = Date.now(); }
  },
  'POST /api/serve/prep': b => {
    const ids = new Set([].concat(b.ids || []));
    for (const i of data.items) if (ids.has(i.id)) { if (b.undo) delete i.prepAt; else i.prepAt = Date.now(); }
  },

  // test-1.97 ฝากค่าตั้งจอครัว/จอคนเสิร์ฟของแต่ละแท็บเล็ตไว้ที่เครื่องหลัก (ซิงก์ไปเครื่องสำรองด้วย)
  // หน้าเว็บเก็บค่าตามที่อยู่ (IP:พอร์ต) · ที่อยู่เปลี่ยน (เราเตอร์แจก IP ใหม่ / สลับเครื่อง) = ค่าหายหมด → ดึงคืนจากที่นี่ตามรหัสแท็บเล็ต
  'GET /api/devcfg': (b, q) => {
    const id = String(q.get('id') || '');
    return { ok: true, cfg: (data.devCfg || {})[id] || null };
  },
  'POST /api/devcfg': b => {
    const id = String(b.id || '');
    if (!/^[\w.:-]{4,80}$/.test(id)) throw new Error('รหัสเครื่องไม่ถูกต้อง');
    const keys = {}; let size = 0;
    for (const [k, v] of Object.entries(b.keys && typeof b.keys === 'object' ? b.keys : {})) {
      if (!DEVCFG_KEY.test(k) || typeof v !== 'string') continue;
      size += v.length; if (size > 200000) throw new Error('ค่าตั้งใหญ่เกินไป');
      keys[k] = v;
    }
    const all = data.devCfg = data.devCfg && typeof data.devCfg === 'object' ? data.devCfg : {};
    // test-1.98 at = เลขรุ่นของค่าชุดนี้ (เพิ่มขึ้นเสมอ) · หน้าจอจำไว้ว่าที่อยู่นั้นตรงกับรุ่นไหน
    const at = Math.max(Date.now(), (all[id]?.at || 0) + 1);
    all[id] = { at, name: String(b.name || '').slice(0, 80), origin: String(b.origin || '').slice(0, 80), page: String(b.page || '').slice(0, 40), keys };
    const ids = Object.keys(all);
    if (ids.length > 60) ids.sort((x, y) => all[x].at - all[y].at).slice(0, ids.length - 60).forEach(k => delete all[k]);
    return { ok: true, at };
  },

  'POST /api/kds/clear': b => {
    for (const o of data.orders) if (!b.orderIds || b.orderIds.includes(o.id)) {
      const its = data.items.filter(i => i.orderId === o.id && onScreen(i));
      if (its.every(i => i.status !== 'new')) o.kdsCleared = true;
    }
  },
  'POST /api/events/clear': () => { data.events = []; },

  // เข้าคิวทีละงานต่อเครื่อง (เครื่องพิมพ์ส่วนใหญ่รับได้ทีละการเชื่อมต่อ)
  'POST /api/print': async b => {
    const key = String(b.printer || data.settings.receiptPrinter);
    // คิวต่อเครื่องพิมพ์ "ตัวจริง" (IP:พอร์ต) · test-1.98 เดิมแยกคิวตามรายการเครื่องพิมพ์ ถ้าตั้งสองรายการเป็น IP เดียวกัน งานจะชนกัน
    // งานถัดไปเริ่มหลังงานก่อนจบจริง (เครื่องพิมพ์รับครบ/พิมพ์จบ) · ตอบหน้าจอทันทีที่เครื่องพิมพ์รับงาน
    const pr = data.settings.printers.find(p => p.id === key), qk = pr?.ip ? prnKey(pr) : key;
    let markSent; const sentP = new Promise(r => (markSent = r));
    const job = (printQueue[qk] || Promise.resolve()).catch(() => {}).then(() => printRaster({ ...b, printer: key }, markSent));
    printQueue[qk] = job;
    job.then(() => printerResult(key), e => printerResult(key, e));   // แจ้งเข้า LINE ถ้าพิมพ์ไม่ออก
    await Promise.race([sentP, job]);
    return { ok: true };
  },
};

// ใช้ได้โดยไม่ต้องใส่รหัส: จอครัว (KDS) การสลับเครื่องสำรอง และหน้าใส่รหัสเอง
// ค่าตั้งในหน้าเว็บที่ฝากไว้ได้ (จอครัวเดิม · จอครัว 2.0 · จอคนเสิร์ฟ) · ไม่รวมสถานะชั่วคราว (จานที่ติ๊ก ประวัติเสร็จ)
const DEVCFG_KEY = /^(kds_(view|snd|tts|hide|nobatch|wait|screen|v2|tools|pop|popgeo|size|call)|kds2_(cfg|railhide)|kds3_cfg|serve_cfg)$/;
const PUBLIC_ROUTES = new Set(['GET /api/devcfg', 'POST /api/devcfg', 'GET /api/auth', 'POST /api/auth/setup', 'POST /api/login', 'GET /api/auth/me',
  'GET /api/role', 'GET /api/sync', 'POST /api/promote', 'POST /api/merge', 'POST /api/sync/key', 'POST /api/standby/pair', 'POST /api/standby/peer',
  'GET /api/orders', 'POST /api/dish/complete', 'POST /api/order/complete', 'POST /api/kds/clear', 'POST /api/events/clear',
  'GET /api/serve', 'POST /api/serve/done', 'POST /api/serve/prep']);   // test-1.81 จอคนเสิร์ฟ (แท็บเล็ตตั้งที่จุดรับอาหาร ไม่ต้องใส่รหัส เหมือนจอครัว)
// หน้าสั่งอาหาร (รหัสพนักงาน หรือรหัสเจ้าของร้าน)
const STAFF_ROUTES = new Set(['GET /api/state', 'GET /api/rev', 'GET /api/history', 'POST /api/order', 'POST /api/item/status', 'POST /api/item/cancel',
  'POST /api/order/void', 'POST /api/order/move', 'POST /api/order/lang', 'POST /api/order/pay', 'POST /api/print', 'POST /api/voice/alias']);

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.webp': 'image/webp', '.jpg': 'image/jpeg', '.woff2': 'font/woff2' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');

  if (url.pathname === '/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write('retry: 2000\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }

  if (url.pathname === '/api/export') {
    if (tokenLevel(url.searchParams.get('t')) < LEVELS.admin) { res.writeHead(401); return res.end('ต้องใส่รหัสเจ้าของร้าน'); }
    res.writeHead(200, { 'Content-Type': 'application/json',
      'Content-Disposition': `attachment; filename="ed-pos-${today()}.json"` });
    return res.end(JSON.stringify(data, null, 1));
  }

  // หน้าอื่นที่อยู่คนละเครื่องถามสถานะ/สั่งสลับเครื่องได้ (ใช้ตอนเครื่องหลักพัง)
  if (url.pathname === '/api/role' || url.pathname === '/api/promote') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type' });
      return res.end();
    }
  }
  // เครื่องสำรองอ่านได้อย่างเดียว
  if (role.role === 'standby' && req.method === 'POST' && !['/api/promote', '/api/standby/pair', '/api/standby/peer'].includes(url.pathname)) {
    res.writeHead(409, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'เครื่องนี้เป็นเครื่องสำรอง ใช้งานที่เครื่องหลัก', standby: true }));
  }
  // เปิดหน้าแรกของเครื่องสำรอง → หน้าสถานะเครื่องสำรอง
  if (role.role === 'standby' && (url.pathname === '/' || url.pathname === '/index.html')) url.pathname = '/standby.html';
  // เครื่องสำรองใช้สั่งอาหาร/หลังร้านไม่ได้ (อ่านอย่างเดียว ใส่รหัสแล้วก็เข้าไม่ได้) → ไปหน้าเครื่องสำรอง
  // ซึ่งจะพาไปหน้าเดียวกันของเครื่องหลักเองเมื่อติดต่อเครื่องหลักได้ (เช่น แอปเปิดตอนเครื่องหลักยังไม่พร้อม)
  const sbPage = role.role === 'standby' && req.method === 'GET' && url.pathname.match(/^\/(order|kds[23]?|serve|admin|sales)\.html$/);
  if (sbPage) { res.writeHead(302, { Location: '/standby.html?go=' + sbPage[1], 'Cache-Control': 'no-store' }); return res.end(); }

  // รูปบนใบเสร็จ: /receipt-img/logo  /receipt-img/footer
  const im = url.pathname.match(/^\/receipt-img\/(logo|footer)$/);
  if (im && req.method === 'GET') {
    const m = /^data:image\/(png|jpeg);base64,(.*)$/.exec(data.settings.receipt?.images?.[im[1]] || '');
    if (!m) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'image/' + m[1], 'Cache-Control': 'public, max-age=31536000, immutable' });
    return res.end(Buffer.from(m[2], 'base64'));
  }

  const key = `${req.method} ${url.pathname}`;
  const handler = routes[key];
  if (handler) {
    // ตรวจรหัส: จอครัว/เครื่องสำรอง/หน้าใส่รหัส ไม่ต้องใช้ · หน้าสั่งอาหาร = staff · ที่เหลือ = เจ้าของร้าน
    const need = PUBLIC_ROUTES.has(key) ? 0 : STAFF_ROUTES.has(key) ? LEVELS.staff : LEVELS.admin;
    if (need && tokenLevel(req.headers['x-pin-token']) < need) {
      req.resume();
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: data.auth.admin ? 'ต้องใส่รหัสก่อน' : 'ยังไม่ได้ตั้งรหัส', auth: need === LEVELS.admin ? 'admin' : 'staff' }));
    }
    // เก็บเป็น Buffer แล้วค่อยแปลงทีเดียว (ต่อทีละท่อนแบบข้อความ ตัวอักษรไทยที่ตกรอยต่อจะเพี้ยน · เกิดกับไฟล์ใหญ่ เช่น กู้คืน/นำเข้าเมนู)
    const parts = [];
    req.on('data', c => parts.push(c));
    req.on('end', async () => {
      try {
        // test-1.98 เครื่องนี้กำลังส่งงานให้เครื่องหลักตัวใหม่ (เครื่องหลักเดิมเพิ่งกลับมาเจอว่าอีกเครื่องรับงานแทนไปแล้ว)
        // ออเดอร์/การรับเงินที่เข้ามาช่วงนี้ไม่ได้อยู่ในชุดที่ส่งไปรวม และข้อมูลเครื่องนี้กำลังจะถูกแทนด้วยของเครื่องใหม่
        // → เดิมตอบว่าสำเร็จ (ใบสั่ง/ใบเสร็จออก) แล้วรายการหายไปเงียบ ๆ · ตอนนี้ไม่รับ ให้กดอีกครั้ง (ไปเข้าเครื่องหลักตัวใหม่)
        if (yielding && req.method === 'POST' && !['/api/print', '/api/login', '/api/promote', '/api/sync/key', '/api/standby/pair', '/api/standby/peer'].includes(url.pathname)) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'เครื่องนี้กำลังย้ายงานไปเครื่องหลักตัวใหม่ รอสักครู่แล้วกดอีกครั้ง', yielding: true }));
        }
        // คำขอที่เริ่มส่งตอนยังเป็นเครื่องหลัก แต่มาถึงครบหลังเปลี่ยนเป็นเครื่องสำรองพอดี → ไม่รับ (เดิมตอบสำเร็จแต่ไม่ได้บันทึก)
        if (role.role === 'standby' && req.method === 'POST' && !['/api/promote', '/api/standby/pair', '/api/standby/peer'].includes(url.pathname)) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'เครื่องนี้เป็นเครื่องสำรอง ใช้งานที่เครื่องหลัก', standby: true }));
        }
        const body = Buffer.concat(parts).toString('utf8');
        const result = await handler(body ? JSON.parse(body) : {}, url.searchParams, req);
        // เครื่องสำรองไม่บันทึกเอง (ข้อมูลมาจากเครื่องหลักเท่านั้น) · ขอกุญแจ/ใส่รหัสไม่ได้เปลี่ยนข้อมูล
        if (req.method === 'POST' && role.role === 'main' && !['/api/print', '/api/login', '/api/sync/key', '/api/ai/ask', '/api/ai/test', '/api/ai/trends'].includes(url.pathname)) { prune(); save(); if (url.pathname !== '/api/devcfg') broadcast(); }
        const out = JSON.stringify(result || { ok: true });
        const head = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };   // ห้ามแคช ข้อมูลต้องสดเสมอ
        // test-1.95 ข้อมูลก้อนใหญ่ (หน้าสั่งอาหาร/เครื่องสำรอง ดึงทุกครั้งที่มีอะไรเปลี่ยน) บีบอัดก่อนส่ง เล็กลง ~10 เท่า Wi-Fi ไม่อืดช่วงคนเยอะ
        if (out.length > 32768 && /\bgzip\b/.test(req.headers['accept-encoding'] || ''))
          return zlib.gzip(out, (err, buf) => {
            if (err) { res.writeHead(200, head); return res.end(out); }
            res.writeHead(200, { ...head, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' }); res.end(buf);
          });
        res.writeHead(200, head);
        res.end(out);
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message, ...(e.needApprove ? { needApprove: true } : {}), ...(e.router ? { router: e.router } : {}) }));
      }
    });
    return;
  }

  // ไฟล์หน้าเว็บ
  let p = url.pathname === '/' ? '/index.html' : url.pathname;
  const file = path.join(PUBLIC_DIR, path.normalize(p).replace(/^(\.\.[\/\\])+/, ''));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    // ให้เบราว์เซอร์/แอปถามใหม่ทุกครั้ง: อัปเดตโปรแกรมแล้วทุกเครื่องได้หน้าใหม่ทันที ไม่ค้างของเก่า
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
});

// พอร์ตถูกใช้อยู่ (เช่น เปิด Termux และแอปเป็นเซิร์ฟเวอร์พร้อมกัน) → บอกชัดๆ แล้วปิด ไม่ค้างเงียบ
server.on('error', e => {
  if (e.code === 'EADDRINUSE') { console.error(`พอร์ต ${PORT} ถูกใช้อยู่ มีโปรแกรม ED POS เปิดอยู่แล้วในเครื่องนี้ (Termux หรือแอป MAMA POS) ปิดอันหนึ่งก่อน`); process.exit(1); }
  logError('server', e);
});
server.listen(PORT, '0.0.0.0', () => {
  if (role.role === 'main') { prune(); save(); } else saveRaw();
  dailyBackup();
  if (startupWarn) {
    addEvent('restore', startupWarn);
    setTimeout(() => lineAlert('system', '⚠ ' + startupWarn), 3000);
  }
  if (pinResetByFlag) setTimeout(() => lineAlert('system', '🔑 มีการล้างรหัสเจ้าของร้านและพนักงานจากแอปที่เครื่องหลัก ต้องตั้งรหัสใหม่ทั้งหมด ถ้าไม่ได้ทำเอง ให้ตรวจดูเครื่องหลัก'), 3000);
  const ips = myIps();
  if (role.role === 'standby') {
    console.log(`ED POS เครื่องสำรอง · คัดลอกข้อมูลจาก ${role.peer}`);
    console.log(`  ถ้าเครื่องหลักพัง เปิด http://${ips[0] || 'localhost'}:${PORT} แล้วกด "ใช้เครื่องนี้เป็นเครื่องหลัก"`);
    syncTick();
    return;
  }
  peerTick();
  console.log('ED POS พร้อมใช้งาน (เครื่องหลัก)');
  for (const ip of ips.length ? ips : ['localhost']) {
    console.log(`  สั่งอาหาร : http://${ip}:${PORT}/order.html`);
    console.log(`  KDS ครัว  : http://${ip}:${PORT}/kds.html`);
    console.log(`  ตั้งค่า    : http://${ip}:${PORT}/admin.html`);
  }
});
