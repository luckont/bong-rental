import { COLLECTIONS, listenCollection, listenSettings, saveDoc, removeDoc } from "./firebase.js";
import { uploadToCloudinary } from "./cloudinary.js";

// ==================== STATE ====================
// Trạng thái dùng chung của ứng dụng: dữ liệu lấy từ Firestore và cấu hình cửa hàng.
const state = {
  dresses: [],
  orders: [],
  customers: [],
  fittings: [],
  logs: [],
  settings: {
    pin: "1234",
    baseDays: 3,
    extraDayMode: "fixed", // 'fixed' | 'percent'
    extraDayValue: 30000,
    defaultReturnTime: "20:00",
    graceMinutes: 30,
    lateHourFee: 20000,
    shippingDaysOnline: 2,
    laundryDays: 1,
    // Giữ hai cài đặt cũ để tương thích dữ liệu đã lưu trước đây.
    bufferOffline: 1,
    bufferOnline: 2,
  },
};

let activeTab = "dashboard";
let ownerUnlocked = false;
let ownerSubTab = "reports";
let activeReceiptOrderId = null;
let activeSettleId = null;
let deleteCallback = null;

// Mỗi biến dưới đây lưu lựa chọn giao diện hiện tại, không phải dữ liệu lâu dài trong Firestore.
// Phân trang kho váy để giao diện không phải dựng quá nhiều thẻ cùng lúc.
const PAGE_SIZE = 24;
let dressPage = 1;

let dressFilter = { q: "", size: "ALL", category: "ALL", maxPrice: "ALL", sort: "rentals_desc" };
let orderFilter = { q: "", status: "ALL", channel: "ALL" };
let logSearch = "";
let orderSaving = false;
let initialSyncError = false;
const pendingInitialData = new Set(["dresses", "orders", "customers", "fittings", "logs", "settings"]);

/** Trả ngày hiện tại theo múi giờ máy dưới dạng YYYY-MM-DD (dùng cho input date). */
function todayISO() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
/** Cộng số ngày vào ngày ISO, giữ phép tính theo lịch địa phương để tránh lệch múi giờ. */
function addDaysISO(iso, days) {
  const d = new Date(iso + "T12:00:00");
  d.setDate(d.getDate() + days);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
/** Lấy giờ hiện tại theo định dạng HH:MM. */
function nowTimeStr() { return new Date().toTimeString().slice(0, 5); }
/** Tạo mốc thời gian địa phương dạng HH:MM:SS - DD/MM/YYYY để ghi nhật ký. */
function nowLogStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} - ${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}`;
}
/** Định dạng một số tiền theo kiểu Việt Nam và thêm ký hiệu đồng. */
function fmtMoney(n) { return Number(n || 0).toLocaleString("vi-VN") + "đ"; }
/** Chuyển số nhập theo định dạng Việt Nam về Number để lưu/tính toán. */
function parseNumericInput(value) {
  const normalized = String(value ?? "").trim().replace(/\s/g, "");
  if (!normalized) return 0;
  if (/^\d{1,3}(,\d{3})+$/.test(normalized)) return Number(normalized.replace(/,/g, ""));
  const canonical = normalized.includes(",")
    ? normalized.replace(/\./g, "").replace(",", ".")
    : /^-?\d{1,3}(?:\.\d{3})+$/.test(normalized)
      ? normalized.replace(/\./g, "")
      : normalized;
  const parsed = Number(canonical);
  return Number.isFinite(parsed) ? parsed : 0;
}
/** Hiển thị số có phân nhóm hàng nghìn khi rời ô nhập. */
function formatNumericInput(input) {
  const raw = String(input.value || "").trim();
  if (!raw) return;
  const number = parseNumericInput(raw);
  input.value = number.toLocaleString("vi-VN", { maximumFractionDigits: 2 });
}
/** Bỏ dấu phân nhóm khi bắt đầu nhập để con trỏ không bị nhảy. */
function unformatNumericInput(input) {
  const value = String(input.value || "").trim();
  input.value = value.includes(",") ? value.replace(/\./g, "").replace(",", ".") : value.replace(/^(-?\d{1,3})(?:\.(\d{3}))+$/, (grouped) => grouped.replace(/\./g, ""));
}
window.formatNumericInput = formatNumericInput;
window.unformatNumericInput = unformatNumericInput;
window.parseNumericInput = parseNumericInput;
/** Đổi ngày ISO sang DD/MM/YYYY; dữ liệu ngày sai định dạng được hiển thị an toàn. */
function fmtDateVN(iso) {
  if (!iso) return "";
  if (!isValidISODate(iso)) return escapeHTML(iso);
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y}`;
}
/** Mã hóa ký tự HTML đặc biệt trước khi chèn dữ liệu Firestore/người dùng vào giao diện. */
function escapeHTML(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}
/** Mã hóa chuỗi thành đối số an toàn cho các handler inline trong HTML được dựng động. */
function inlineArg(value) {
  return JSON.stringify(String(value ?? ""))
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
/** Kiểm tra chuỗi có phải ngày ISO thực sự hợp lệ hay không (ví dụ loại 31/02). */
function isValidISODate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ""))) return false;
  const date = new Date(`${value}T00:00:00`);
  const p = (n) => String(n).padStart(2, "0");
  return !Number.isNaN(date.getTime()) && `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}` === value;
}
/** Tính số ngày lịch giữa hai ngày ISO theo UTC để không bị sai lệch do DST/múi giờ. */
function daysBetweenISO(startISO, endISO) {
  const [startYear, startMonth, startDay] = startISO.split("-").map(Number);
  const [endYear, endMonth, endDay] = endISO.split("-").map(Number);
  return Math.round((Date.UTC(endYear, endMonth - 1, endDay) - Date.UTC(startYear, startMonth - 1, startDay)) / 86400000);
}

// Bản nháp đơn hiện tại trong form; chỉ ghi lên Firestore khi bấm xác nhận.
let orderDraft = {
  editOrderId: null,
  customerName: "",
  customerPhone: "",
  customerAddress: "",
  deliveryAddress: "",
  channel: "Offline",
  shippingDaysOverride: null,
  chargeShippingDays: true,
  shippingSentDate: "",
  shippingReceivedDate: "",
  shippingNote: "",
  startDate: todayISO(),
  returnDate: addDaysISO(todayISO(), 2),
  returnTime: "20:00",
  securityMode: "Tiền mặt",
  discount: 0,
  extraFeeOverride: null,
  bookingDepositOverride: null,
  note: "",
  cart: [],
  dressSearch: "",
};

/** Tạo thuộc tính window có getter/setter nối tới biến trong module, để HTML inline handler cập nhật đúng state. */
function exposeModuleState(name, getValue, setValue) {
  Object.defineProperty(window, name, {
    configurable: true,
    get: getValue,
    set: setValue,
  });
}

exposeModuleState("orderDraft", () => orderDraft, (value) => { orderDraft = value; });
exposeModuleState("dressFilter", () => dressFilter, (value) => { dressFilter = value; });
exposeModuleState("orderFilter", () => orderFilter, (value) => { orderFilter = value; });
exposeModuleState("dressPage", () => dressPage, (value) => { dressPage = value; });
exposeModuleState("logSearch", () => logSearch, (value) => { logSearch = value; });
exposeModuleState("ownerSubTab", () => ownerSubTab, (value) => { ownerSubTab = value; });
exposeModuleState("ownerUnlocked", () => ownerUnlocked, (value) => { ownerUnlocked = value; });

const NAV_ITEMS = [
  { id: "dashboard", label: "Tổng quan", icon: "⚡" },
  { id: "dresses", label: "Kho váy", icon: "👗" },
  { id: "orders", label: "Đơn hàng", icon: "📋" },
  { id: "create", label: "Tạo đơn", icon: "➕" },
  { id: "customers", label: "Khách quen", icon: "👥" },
  { id: "fittings", label: "Lịch thử", icon: "🪞" },
  { id: "owner", label: "Báo cáo & Cài đặt", icon: "🔒" },
];
const SHIPPING_STATUSES = ["Chờ gửi", "Đã gửi hàng", "Đang giao", "Khách đã nhận", "Khách gửi trả", "Đã nhận lại"];

// ==================== HELPERS ====================
/** Hiện thông báo ngắn ở góc màn hình rồi tự ẩn sau vài giây. */
function showToast(msg) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(window._toastTimer);
  window._toastTimer = setTimeout(() => el.classList.add("hidden"), 2800);
}

/** Chạy thao tác Firestore và đổi lỗi bất đồng bộ thành log + thông báo dễ hiểu cho người dùng. */
function withCloudError(actionName, action) {
  return Promise.resolve().then(action).catch((error) => {
    console.error(`Firestore action failed (${actionName}):`, error);
    showToast(`Không thể ${actionName}. Kiểm tra kết nối và quyền Firestore rồi thử lại.`);
  });
}

/** Cập nhật huy hiệu kết nối Cloud: đang đồng bộ, thành công hoặc lỗi. */
function setBadge(mode, text) {
  const badge = document.getElementById("cloudBadge");
  const dot = document.getElementById("cloudDot");
  const label = document.getElementById("cloudText");
  if (!badge || !dot || !label) return;
  label.textContent = text;
  badge.className = "flex items-center gap-1.5 text-[11px] font-semibold px-2.5 py-1.5 rounded-full border " + (
    mode === "ok" ? "bg-emerald-50 text-emerald-700 border-emerald-200" :
    mode === "sync" ? "bg-amber-50 text-amber-700 border-amber-200" :
    "bg-red-50 text-red-700 border-red-200"
  );
  dot.className = "w-2 h-2 rounded-full " + (
    mode === "ok" ? "bg-emerald-500" :
    mode === "sync" ? "bg-amber-500 animate-pulse" :
    "bg-red-500"
  );
}

/** Ghi một sự kiện vận hành vào collection logs; lỗi log không làm hỏng thao tác chính. */
async function addLog(type, detail) {
  const id = "log_" + Date.now() + "_" + Math.random().toString(36).slice(2, 5);
  try {
    await saveDoc(COLLECTIONS.logs, id, { time: nowLogStamp(), type, detail });
  } catch (e) {
    console.error("Log error:", e);
  }
}

/** Đếm lượt thuê thực tế: chỉ tính các đơn đã chuyển sang trạng thái đã giao váy trở đi. */
function getDressRentalCount(dressId) {
  return state.orders.filter((o) => ["Đang giữ váy", "Chờ hoàn cọc", "Hoàn tất"].includes(o.status) && (o.items || []).some((item) => item.id === dressId)).length;
}

/** CCCD là tài sản thế chân, không tính là khoản tiền đang giữ. */
function getOrderSecurityDeposit(order) {
  const storedDeposit = Math.max(0, Number(order.securityDeposit || 0));
  return order.securityMode === "CCCD" ? 0 : storedDeposit;
}

/** Kiểm tra tình trạng kho theo ngày nhận; Tạm ngưng chặn tuyệt đối, Đang giặt ủi chỉ chặn khi nhận quá gần. */
function isDressAvailableForDate(dress, receiveISO) {
  if (!dress) return false;
  if (dress.status === "Tạm ngưng") return false;
  if (dress.status === "Đang giặt ủi") {
    const serviceDays = getOrderServiceDays(orderDraft.channel, orderDraft.shippingDaysOverride);
    const earliestReceive = addDaysISO(todayISO(), serviceDays.laundryDays + (orderDraft.channel === "Online" ? serviceDays.shippingDays : 0));
    return isValidISODate(receiveISO) && receiveISO > earliestReceive;
  }
  if (dress.status !== "Sẵn sàng") return false;
  return true;
}

/** Tìm đơn đang chiếm váy trong khoảng thuê, tính cả số ngày đệm theo kênh Online/Offline. */
function getDressConflict(dressId, startISO, returnISO, channel, excludeOrderId = null) {
  const service = getOrderServiceDays(channel, channel === "Online" ? orderDraft.shippingDaysOverride : null);
  let reqStart = new Date(startISO + "T00:00:00").getTime();
  if (channel === "Online") {
    const receivedISO = orderDraft.shippingReceivedDate || startISO;
    const sentISO = orderDraft.shippingSentDate || (receivedISO ? addDaysISO(receivedISO, -service.shippingDays) : startISO);
    reqStart = new Date(sentISO + "T00:00:00").getTime();
  }
  const reqEnd = new Date(addDaysISO(returnISO, service.laundryDays + (channel === "Online" ? service.shippingDays : 0)) + "T23:59:59").getTime();
  for (const ord of state.orders) {
    if (excludeOrderId && ord.id === excludeOrderId) continue;
    if (["Chờ hoàn cọc", "Hoàn tất", "Đã hủy"].includes(ord.status)) continue;
    if (!(ord.items || []).some((i) => i.id === dressId)) continue;
    const oService = getOrderServiceDays(ord.channel, ord.shippingDays);
    let oStartISO = ord.startDate;
    if (ord.channel === "Online") {
      const receivedISO = ord.shippingReceivedDate || ord.startDate;
      oStartISO = ord.shippingSentDate || (receivedISO ? addDaysISO(receivedISO, -oService.shippingDays) : addDaysISO(ord.startDate, -oService.shippingDays));
    }
    const oStart = new Date(oStartISO + "T00:00:00").getTime();
    const effectiveReturnISO = ord.status === "Đang giữ váy" && ord.returnDate < todayISO() ? todayISO() : ord.returnDate;
    const oEnd = new Date(addDaysISO(effectiveReturnISO, oService.laundryDays + (ord.channel === "Online" ? oService.shippingDays : 0)) + "T23:59:59").getTime();
    if (reqStart <= oEnd && reqEnd >= oStart) return ord;
  }
  return null;
}

/** Số ngày ngoài lịch khách: vận chuyển chỉ cho đơn Online, giặt và giao nhận áp dụng mọi đơn. */
function getOrderServiceDays(channel, shippingDaysOverride = null) {
  const shippingDays = channel === "Online"
    ? Math.max(0, Number(shippingDaysOverride ?? state.settings.shippingDaysOnline ?? state.settings.bufferOnline ?? 2))
    : 0;
  const laundryDays = Math.max(0, Number(state.settings.laundryDays ?? state.settings.bufferOffline ?? 1));
  return { shippingDays, laundryDays, totalDays: shippingDays + laundryDays };
}

/** Tính nhãn trạng thái vận hành trên kho từ đơn đang thuê/đã đặt; không sửa trạng thái tình trạng váy lưu trong kho. */
function getDressOperationalStatus(dress, date = todayISO()) {
  const activeOrders = state.orders.filter((order) =>
    !["Chờ hoàn cọc", "Hoàn tất", "Đã hủy"].includes(order.status) &&
    (order.items || []).some((item) => item.id === dress.id)
  );
  if (activeOrders.some((order) => order.status === "Đang giữ váy" && order.startDate <= date)) {
    return { label: "Đang thuê", className: "bg-red-100 text-red-700", isRented: true };
  }
  if (activeOrders.some((order) => order.status === "Đã cọc giữ lịch")) {
    return { label: "Đã đặt lịch", className: "bg-blue-100 text-blue-700", isRented: false };
  }
  return {
    label: dress.status || "Sẵn sàng",
    className: (dress.status || "Sẵn sàng") === "Sẵn sàng" ? "bg-emerald-100 text-emerald-700" : "bg-amber-100 text-amber-800",
    isRented: false,
  };
}

/** Tính số ngày, tiền gói, phụ thu, giảm giá, cọc lịch và cọc thế chân cho bản nháp. */
function calcDraftPricing() {
  const s = new Date(orderDraft.startDate + "T00:00:00");
  const e = new Date(orderDraft.returnDate + "T00:00:00");
  const calendarDays = Math.max(1, Math.round((e - s) / 86400000) + 1);
  const serviceDays = getOrderServiceDays(orderDraft.channel, orderDraft.shippingDaysOverride);
  const chargedShippingDays = orderDraft.channel === "Online" && orderDraft.chargeShippingDays === false ? 0 : serviceDays.shippingDays;
  const days = calendarDays + chargedShippingDays;
  const baseDays = Math.max(1, Number(state.settings.baseDays || 3));
  const extraDays = Math.max(0, days - baseDays);
  const baseTotal = orderDraft.cart.reduce((sum, i) => sum + Number(i.price || 0), 0);
  let autoExtra = 0;
  if (extraDays > 0) {
    autoExtra = state.settings.extraDayMode === "percent"
      ? Math.round(baseTotal * (Number(state.settings.extraDayValue || 0) / 100) * extraDays)
      : Math.round(Number(state.settings.extraDayValue || 0) * extraDays * orderDraft.cart.length);
  }
  const extraFee = orderDraft.extraFeeOverride !== null ? Number(orderDraft.extraFeeOverride) : autoExtra;
  const discount = Number(orderDraft.discount || 0);
  const totalRental = Math.max(0, baseTotal + extraFee - discount);
  const bookingDeposit = orderDraft.bookingDepositOverride !== null ? Number(orderDraft.bookingDepositOverride) : Math.round(totalRental * 0.5);
  const securityTotal = orderDraft.cart.reduce((sum, item) => sum + Number(item.deposit || 0), 0);
  const securityDeposit = orderDraft.securityMode === "CCCD" ? 0 : securityTotal;
  return { days, calendarDays, ...serviceDays, chargedShippingDays, baseDays, extraDays, baseTotal, extraFee, discount, totalRental, bookingDeposit, securityDeposit, securityTotal };
}

/** Cập nhật tóm tắt giá ngay trên DOM mà không thay form, để nhập được số 0 và không mất focus. */
function updateDraftPricingDisplay(preserveBookingInput = false) {
  const p = calcDraftPricing();
  const days = document.getElementById("draftDaysSummary");
  const total = document.getElementById("draftTotalRental");
  if (days) days.textContent = `Tính giá: ${p.calendarDays} ngày thuê${p.chargedShippingDays > 0 ? ` + ${p.chargedShippingDays} ngày vận chuyển tính phí` : ""} = ${p.days} ngày${p.extraDays > 0 ? ` (vượt gói ${p.extraDays} ngày)` : ""}. Ngày giặt/giao nhận ${p.laundryDays} ngày chỉ dùng làm đệm lịch; vận chuyển thực tế ${p.shippingDays} ngày.`;
  if (total) total.textContent = fmtMoney(p.totalRental);
  const booking = document.getElementById("orderBookingDeposit");
  if (!preserveBookingInput && booking && orderDraft.bookingDepositOverride === null) booking.value = p.bookingDeposit.toLocaleString("vi-VN");
}
window.updateDraftPricingDisplay = updateDraftPricingDisplay;

// ==================== MODALS INJECTION ====================
// Các modal được thêm một lần vào DOM, sau đó mở/đóng bằng cách đổi class hidden.
/** Tạo khung modal dùng chung (xóa, ảnh, váy, tất toán, chi tiết đơn, biên nhận, khách, lịch thử). */
function injectModalsOnce() {
  if (document.getElementById("bongModalsRoot")) return;
  const div = document.createElement("div");
  div.id = "bongModalsRoot";
  div.innerHTML = `
    <div id="mobileMoreModal" class="hidden fixed inset-0 z-50 bg-black/40 flex items-end">
      <div class="bg-white w-full rounded-t-3xl p-5 shadow-2xl space-y-3">
        <div class="flex items-center justify-between border-b border-sand pb-3">
          <h3 class="font-bold text-base text-cocoa">Menu mở rộng</h3>
          <button onclick="closeMobileMore()" class="w-8 h-8 rounded-full bg-cream text-cocoa">✕</button>
        </div>
        <div class="grid grid-cols-2 gap-3" id="mobileMoreGrid"></div>
      </div>
    </div>

    <div id="deleteModal" class="hidden fixed inset-0 z-[70] bg-black/45 flex items-center justify-center p-4">
      <div class="bg-white rounded-2xl max-w-sm w-full p-5 shadow-2xl border border-sand space-y-4">
        <h3 class="font-bold text-cocoa">⚠️ Xác nhận thao tác</h3>
        <p id="deleteModalMsg" class="text-sm text-cocoa bg-cream p-3 rounded-xl border border-sand"></p>
        <div class="flex gap-2 justify-end">
          <button onclick="closeDeleteModal()" class="px-4 py-2 rounded-xl border border-sand text-sm">Hủy</button>
          <button id="deleteConfirmBtn" class="px-4 py-2 rounded-xl bg-red-600 text-white text-sm font-semibold">Tiếp tục</button>
        </div>
      </div>
    </div>

    <div id="lightboxModal" class="hidden fixed inset-0 z-[80] bg-black/85 flex items-center justify-center p-4" onclick="closeLightbox()">
      <img id="lightboxImg" src="" class="max-h-[85vh] max-w-[92vw] rounded-xl object-contain" onclick="event.stopPropagation()" />
    </div>

    <div id="dressModal" class="hidden fixed inset-0 z-[60] bg-black/45 flex items-center justify-center p-3 overflow-y-auto">
      <div class="bg-white rounded-2xl max-w-lg w-full p-5 shadow-2xl border border-sand my-auto max-h-[92vh] overflow-y-auto">
        <div class="flex items-center justify-between border-b border-sand pb-3 mb-4">
          <h3 id="dressModalTitle" class="font-bold text-lg text-cocoa">Thêm váy mới</h3>
          <button onclick="closeDressModal()" class="w-8 h-8 rounded-full bg-cream">✕</button>
        </div>
        <form onsubmit="saveDress(event)" class="space-y-3 text-sm">
          <input type="hidden" id="dressEditId" />
          <div class="grid grid-cols-2 gap-3">
            <div><label class="block text-xs font-semibold mb-1">Mã chiếc (Serial) *</label><input id="dCode" required placeholder="V01-S1" class="w-full px-3 py-2 rounded-xl border border-sand bg-cream/40" /></div>
            <div><label class="block text-xs font-semibold mb-1">Size *</label><select id="dSize" class="w-full px-3 py-2 rounded-xl border border-sand bg-cream/40"><option>S</option><option>M</option><option>L</option><option>XL</option><option>Freesize</option></select></div>
          </div>
          <div><label class="block text-xs font-semibold mb-1">Tên mẫu váy *</label><input id="dName" required placeholder="Váy dạ hội lụa đỏ" class="w-full px-3 py-2 rounded-xl border border-sand bg-cream/40" /></div>
          <div class="grid grid-cols-2 gap-3">
            <div><label class="block text-xs font-semibold mb-1">Phân loại</label><select id="dCategory" class="w-full px-3 py-2 rounded-xl border border-sand bg-cream/40"><option>Váy dự tiệc</option><option>Áo dài</option><option>Váy cưới / Chụp ảnh</option><option>Đầm ngắn / Set</option><option>Váy đi biển / Du lịch</option></select></div>
            <div><label class="block text-xs font-semibold mb-1">Trạng thái</label><select id="dStatus" class="w-full px-3 py-2 rounded-xl border border-sand bg-cream/40"><option value="Sẵn sàng">Sẵn sàng</option><option value="Đang giặt ủi">Đang giặt ủi</option><option value="Đang sửa chữa">Đang sửa chữa</option><option value="Tạm ngưng">Tạm ngưng</option></select></div>
          </div>
          <div class="grid grid-cols-2 gap-3">
            <div><label class="block text-xs font-semibold mb-1">Giá gói cơ bản (VNĐ) *</label><input id="dPrice" type="text" inputmode="numeric" autocomplete="off" placeholder="Ví dụ: 200.000" required onfocus="unformatNumericInput(this)" onblur="formatNumericInput(this)" class="w-full px-3 py-2 rounded-xl border border-sand bg-cream/40 text-right tabular-nums" /></div>
            <div><label class="block text-xs font-semibold mb-1">Cọc tiền thế chân (VNĐ) *</label><input id="dDeposit" type="text" inputmode="numeric" autocomplete="off" placeholder="Ví dụ: 300.000" required value="300.000" onfocus="unformatNumericInput(this)" onblur="formatNumericInput(this)" class="w-full px-3 py-2 rounded-xl border border-sand bg-cream/40 text-right tabular-nums" /></div>
          </div>
          <div class="p-3 rounded-xl bg-cream/70 border border-sand space-y-2">
            <label class="block text-xs font-semibold">Ảnh sản phẩm (Tự nén WebP & tải lên Cloudinary)</label>
            <input id="dImageUrl" type="url" placeholder="Hoặc dán URL ảnh có sẵn..." class="w-full px-3 py-1.5 rounded-lg border border-sand bg-white text-xs" />
            <div class="flex items-center gap-3">
              <label class="px-3 py-1.5 rounded-lg bg-blush/15 text-blushDark text-xs font-semibold cursor-pointer">
                📷 Chọn ảnh từ máy
                <input id="dImageFile" type="file" accept="image/*" class="hidden" onchange="previewLocalFile(event)" />
              </label>
              <button type="button" onclick="clearDressImg()" class="text-xs text-cocoaLight underline">Xóa ảnh</button>
            </div>
            <img id="dImagePreview" src="" class="hidden w-24 h-28 object-cover rounded-lg border border-sand" />
          </div>
          <div><label class="block text-xs font-semibold mb-1">Ghi chú</label><textarea id="dNote" rows="2" class="w-full px-3 py-2 rounded-xl border border-sand bg-cream/40"></textarea></div>
          <div class="flex justify-end gap-2 pt-2">
            <button type="button" onclick="closeDressModal()" class="px-4 py-2 rounded-xl border border-sand">Hủy</button>
            <button id="saveDressBtn" type="submit" class="px-5 py-2 rounded-xl bg-blush text-white font-semibold">Lưu váy</button>
          </div>
        </form>
      </div>
    </div>

    <div id="settleModal" class="hidden fixed inset-0 z-[65] bg-black/45 flex items-center justify-center p-3 overflow-y-auto">
      <div class="bg-white rounded-2xl max-w-lg w-full p-5 shadow-2xl border border-sand my-auto">
        <div class="flex items-center justify-between border-b border-sand pb-3 mb-4">
          <h3 class="font-bold text-lg text-cocoa">Kiểm tra & Tất toán trả váy</h3>
          <button onclick="closeSettleModal()" class="w-8 h-8 rounded-full bg-cream">✕</button>
        </div>
        <div id="settleContent" class="space-y-3 text-sm"></div>
      </div>
    </div>

    <div id="orderDetailModal" class="hidden fixed inset-0 z-[65] bg-black/50 flex items-center justify-center p-3 overflow-y-auto" onclick="if(event.target===this)closeOrderDetail()">
      <div class="bg-white rounded-2xl max-w-2xl w-full p-5 shadow-2xl border border-sand my-auto max-h-[92vh] overflow-y-auto">
        <div class="flex items-center justify-between border-b border-sand pb-3 mb-4">
          <h3 class="font-bold text-lg text-cocoa">Chi tiết đơn hàng</h3>
          <button onclick="closeOrderDetail()" class="w-9 h-9 rounded-full bg-cream text-cocoa" aria-label="Đóng chi tiết đơn hàng">✕</button>
        </div>
        <div id="orderDetailContent" class="space-y-4 text-sm"></div>
      </div>
    </div>

    <div id="receiptModal" class="hidden fixed inset-0 z-[65] bg-black/50 flex items-center justify-center p-3 overflow-y-auto">
      <div class="bg-white rounded-2xl max-w-2xl w-full p-5 shadow-2xl border border-sand my-auto space-y-4">
        <div class="flex items-center justify-between border-b border-sand pb-3">
          <h3 class="font-bold text-lg text-cocoa">Phiếu biên nhận A5 & Tin nhắn Zalo</h3>
          <button onclick="closeReceiptModal()" class="w-8 h-8 rounded-full bg-cream">✕</button>
        </div>
        <div id="receiptPrintArea" class="bg-cream/30 border border-sand rounded-xl p-5 text-sm space-y-3"></div>
        <div class="flex flex-wrap gap-2 justify-end">
          <button onclick="copyZaloMsg()" class="px-4 py-2 rounded-xl bg-emerald-600 text-white text-sm font-semibold">📋 Copy Zalo</button>
          <button onclick="window.print()" class="px-4 py-2 rounded-xl bg-cocoa text-white text-sm font-semibold">🖨️ In A5</button>
        </div>
      </div>
    </div>

    <div id="customerModal" class="hidden fixed inset-0 z-[60] bg-black/45 flex items-center justify-center p-3">
      <div class="bg-white rounded-2xl max-w-md w-full p-5 shadow-2xl border border-sand">
        <div class="flex items-center justify-between border-b border-sand pb-3 mb-4">
          <h3 id="custModalTitle" class="font-bold text-lg text-cocoa">Thêm khách quen</h3>
          <button onclick="closeCustomerModal()" class="w-8 h-8 rounded-full bg-cream">✕</button>
        </div>
        <form onsubmit="saveCustomer(event)" class="space-y-3 text-sm">
          <input type="hidden" id="cEditId" />
          <input id="cName" required placeholder="Họ tên khách *" class="w-full px-3 py-2 rounded-xl border border-sand bg-cream/40" />
          <div class="grid grid-cols-2 gap-3">
            <input id="cPhone" required placeholder="SĐT *" class="w-full px-3 py-2 rounded-xl border border-sand bg-cream/40" />
            <select id="cChannel" class="w-full px-3 py-2 rounded-xl border border-sand bg-cream/40"><option value="Offline">Offline</option><option value="Online">Online</option></select>
          </div>
          <input id="cAddress" placeholder="Địa chỉ" class="w-full px-3 py-2 rounded-xl border border-sand bg-cream/40" />
          <textarea id="cNote" rows="2" placeholder="Số đo / lưu ý..." class="w-full px-3 py-2 rounded-xl border border-sand bg-cream/40"></textarea>
          <label class="flex items-center gap-2 text-xs font-semibold"><input id="cVip" type="checkbox" /> Khách VIP / Uy tín</label>
          <div class="flex justify-end gap-2 pt-2">
            <button type="button" onclick="closeCustomerModal()" class="px-4 py-2 rounded-xl border border-sand">Hủy</button>
            <button type="submit" class="px-5 py-2 rounded-xl bg-blush text-white font-semibold">Lưu khách</button>
          </div>
        </form>
      </div>
    </div>

    <div id="fittingModal" class="hidden fixed inset-0 z-[60] bg-black/45 flex items-center justify-center p-3">
      <div class="bg-white rounded-2xl max-w-md w-full p-5 shadow-2xl border border-sand">
        <div class="flex items-center justify-between border-b border-sand pb-3 mb-4">
          <h3 class="font-bold text-lg text-cocoa">Đặt lịch hẹn thử đồ</h3>
          <button onclick="closeFittingModal()" class="w-8 h-8 rounded-full bg-cream">✕</button>
        </div>
        <form onsubmit="saveFitting(event)" class="space-y-3 text-sm">
          <div class="grid grid-cols-2 gap-3">
            <input id="fName" required placeholder="Tên khách *" class="w-full px-3 py-2 rounded-xl border border-sand bg-cream/40" />
            <input id="fPhone" required placeholder="SĐT *" class="w-full px-3 py-2 rounded-xl border border-sand bg-cream/40" />
          </div>
          <div class="grid grid-cols-2 gap-3">
            <input id="fDate" type="date" required class="w-full px-3 py-2 rounded-xl border border-sand bg-cream/40" />
            <input id="fTime" type="time" required value="15:00" class="w-full px-3 py-2 rounded-xl border border-sand bg-cream/40" />
          </div>
          <select id="fDressId" class="w-full px-3 py-2 rounded-xl border border-sand bg-cream/40"></select>
          <textarea id="fNote" rows="2" placeholder="Ghi chú trước buổi thử / yêu cầu của khách" class="w-full px-3 py-2 rounded-xl border border-sand bg-cream/40"></textarea>
          <div class="flex justify-end gap-2 pt-2">
            <button type="button" onclick="closeFittingModal()" class="px-4 py-2 rounded-xl border border-sand">Hủy</button>
            <button type="submit" class="px-5 py-2 rounded-xl bg-blush text-white font-semibold">Lưu lịch hẹn</button>
          </div>
        </form>
      </div>
    </div>

    <div id="fittingDetailModal" class="hidden fixed inset-0 z-[65] bg-black/50 flex items-center justify-center p-3 overflow-y-auto" onclick="if(event.target===this)closeFittingDetail()">
      <div class="bg-white rounded-2xl max-w-lg w-full p-5 shadow-2xl border border-sand my-auto max-h-[92vh] overflow-y-auto">
        <div class="flex items-center justify-between border-b border-sand pb-3 mb-4">
          <h3 class="font-bold text-lg text-cocoa">Chi tiết lịch hẹn thử</h3>
          <button onclick="closeFittingDetail()" class="w-9 h-9 rounded-full bg-cream text-cocoa" aria-label="Đóng chi tiết lịch hẹn">✕</button>
        </div>
        <div id="fittingDetailContent" class="space-y-4 text-sm"></div>
      </div>
    </div>

    <div id="fittingFeedbackModal" class="hidden fixed inset-0 z-[60] bg-black/45 flex items-center justify-center p-3">
      <div class="bg-white rounded-2xl max-w-md w-full p-5 shadow-2xl border border-sand">
        <div class="flex items-center justify-between border-b border-sand pb-3 mb-4">
          <div>
            <h3 class="font-bold text-lg text-cocoa">Ghi nhận buổi thử đồ</h3>
            <p id="fittingFeedbackCustomer" class="text-xs text-cocoaLight mt-1"></p>
          </div>
          <button onclick="closeFittingFeedbackModal()" class="w-8 h-8 rounded-full bg-cream">✕</button>
        </div>
        <form onsubmit="saveFittingFeedback(event)" class="space-y-3 text-sm">
          <input id="fittingFeedbackId" type="hidden" />
          <div>
            <label class="block text-xs font-semibold mb-1">Mức độ hài lòng</label>
            <select id="fittingRating" class="w-full px-3 py-2 rounded-xl border border-sand bg-cream/40">
              <option value="">Chưa đánh giá</option>
              <option value="5">⭐⭐⭐⭐⭐ — Rất hài lòng</option>
              <option value="4">⭐⭐⭐⭐ — Hài lòng</option>
              <option value="3">⭐⭐⭐ — Bình thường</option>
              <option value="2">⭐⭐ — Chưa hài lòng</option>
              <option value="1">⭐ — Không hài lòng</option>
            </select>
          </div>
          <div>
            <label class="block text-xs font-semibold mb-1">Kết quả thử</label>
            <select id="fittingResult" class="w-full px-3 py-2 rounded-xl border border-sand bg-cream/40">
              <option value="">Chưa ghi nhận</option>
              <option value="Vừa / phù hợp">Vừa / phù hợp</option>
              <option value="Cần chỉnh sửa">Cần chỉnh sửa</option>
              <option value="Chưa vừa">Chưa vừa</option>
              <option value="Chưa chọn được váy">Chưa chọn được váy</option>
              <option value="Đã xác nhận thuê">Đã xác nhận thuê</option>
            </select>
          </div>
          <div>
            <label class="block text-xs font-semibold mb-1">Feedback / trải nghiệm khách hàng</label>
            <textarea id="fittingFeedback" rows="4" placeholder="Ví dụ: Khách thích váy A, cần chỉnh eo, muốn xem thêm màu khác..." class="w-full px-3 py-2 rounded-xl border border-sand bg-cream/40"></textarea>
          </div>
          <div class="flex justify-end gap-2 pt-2">
            <button type="button" onclick="closeFittingFeedbackModal()" class="px-4 py-2 rounded-xl border border-sand">Hủy</button>
            <button type="submit" class="px-5 py-2 rounded-xl bg-emerald-600 text-white font-semibold">Lưu & hoàn tất</button>
          </div>
        </form>
      </div>
    </div>
  `;
  document.body.appendChild(div);
}

// ==================== RENDER NAV ====================
/** Dựng thanh điều hướng desktop, thanh điều hướng mobile và menu "Thêm". */
function renderNav() {
  const dNav = document.getElementById("desktopNav");
  if (dNav) {
    dNav.innerHTML = NAV_ITEMS.map((item) => `
      <button onclick="switchTab('${item.id}')" class="px-3.5 py-2 rounded-xl text-sm font-semibold whitespace-nowrap transition flex items-center gap-1.5 ${activeTab === item.id ? "bg-blush text-white shadow-sm" : "text-cocoa hover:bg-cream"}">
        <span>${item.icon}</span><span>${item.label}</span>
      </button>
    `).join("");
  }

  const mNav = document.getElementById("mobileBottomNav");
  if (mNav) {
    const primary = [
      { id: "dashboard", label: "Tổng quan", icon: "⚡" },
      { id: "dresses", label: "Kho váy", icon: "👗" },
      { id: "create", label: "Tạo đơn", icon: "➕" },
      { id: "orders", label: "Đơn hàng", icon: "📋" },
    ];
    mNav.innerHTML = primary.map((item) => `
      <button onclick="switchTab('${item.id}')" class="flex flex-col items-center justify-center gap-0.5 text-[11px] font-semibold ${activeTab === item.id ? "text-blush" : "text-cocoaLight"}">
        <span class="text-lg leading-none">${item.icon}</span><span>${item.label}</span>
      </button>
    `).join("") + `
      <button onclick="openMobileMore()" class="flex flex-col items-center justify-center gap-0.5 text-[11px] font-semibold ${["customers","fittings","owner"].includes(activeTab) ? "text-blush" : "text-cocoaLight"}">
        <span class="text-lg leading-none">☰</span><span>Thêm</span>
      </button>
    `;
  }

  const mGrid = document.getElementById("mobileMoreGrid");
  if (mGrid) {
    mGrid.innerHTML = [
      { id: "customers", label: "Khách quen (CRM)", icon: "👥" },
      { id: "fittings", label: "Lịch hẹn thử đồ", icon: "🪞" },
      { id: "owner", label: "Báo cáo & Cài đặt (PIN)", icon: "🔒" },
    ].map((item) => `
      <button onclick="switchTab('${item.id}')" class="p-3.5 rounded-2xl border border-sand bg-cream/60 text-left flex flex-col gap-1">
        <span class="text-xl">${item.icon}</span>
        <span class="text-sm font-semibold text-cocoa">${item.label}</span>
      </button>
    `).join("");
  }
}

// ==================== RENDER VIEWS ====================
/** Dựng lại màn hình đang chọn; giữ focus/con trỏ cho các ô nhập và hiển thị trạng thái tải ban đầu. */
function render() {
  const focusedId = document.activeElement?.id;
  const selection = focusedId && typeof document.activeElement.selectionStart === "number"
    ? [document.activeElement.selectionStart, document.activeElement.selectionEnd]
    : null;
  renderNav();
  const root = document.getElementById("appRoot");
  if (!root) return;
  if (pendingInitialData.size) {
    root.innerHTML = `<div class="max-w-lg mx-auto mt-16 bg-white p-8 rounded-3xl border border-sand text-center"><div class="mx-auto mb-4 h-10 w-10 rounded-full border-4 border-sand border-t-blush animate-spin"></div><h2 class="font-bold text-lg">Đang tải dữ liệu cửa hàng</h2><p class="text-sm text-cocoaLight mt-1">Đang kết nối dữ liệu đơn hàng, kho váy và khách quen…</p></div>`;
    return;
  }
  if (activeTab === "dashboard") root.innerHTML = renderDashboard();
  else if (activeTab === "dresses") root.innerHTML = renderDresses();
  else if (activeTab === "orders") root.innerHTML = renderOrders();
  else if (activeTab === "create") root.innerHTML = renderCreateOrder();
  else if (activeTab === "customers") root.innerHTML = renderCustomers();
  else if (activeTab === "fittings") root.innerHTML = renderFittings();
  else if (activeTab === "owner") root.innerHTML = renderOwner();
  if (focusedId) {
    const nextFocus = document.getElementById(focusedId);
    if (nextFocus) {
      nextFocus.focus({ preventScroll: true });
      if (selection && typeof nextFocus.setSelectionRange === "function") {
        try { nextFocus.setSelectionRange(...selection); } catch { /* Number inputs do not support selection ranges. */ }
      }
    }
  }
}
// Cho phép các thuộc tính oninput/onchange trong HTML gọi lại bộ dựng giao diện.
window.render = render;

/** Màn hình công việc trong ngày: lượt giao/trả, quá hạn, hoàn cọc và lịch thử. */
function renderDashboard() {
  const t = todayISO();
  const pickupToday = state.orders.filter((o) => o.status === "Đã cọc giữ lịch" && o.startDate === t);
  const overdue = state.orders.filter((o) => o.status === "Đang giữ váy" && o.returnDate < t);
  const returnToday = state.orders.filter((o) => o.status === "Đang giữ váy" && o.returnDate === t);
  const pendingRefund = state.orders.filter((o) => o.status === "Chờ hoàn cọc");
  const fittingsToday = state.fittings.filter((f) => f.date === t && f.status === "Chờ đến");

  const cardList = (list, empty, fn) => list.length === 0
    ? `<p class="text-xs text-cocoaLight italic py-3">${empty}</p>`
    : `<div class="space-y-2 mt-2">${list.map(fn).join("")}</div>`;

  return `
    <div class="space-y-5">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="text-xl sm:text-2xl font-bold text-cocoa">Bảng công việc hôm nay</h2>
          <p class="text-xs sm:text-sm text-cocoaLight">Ngày ${fmtDateVN(t)} • Tập trung vận hành (ẩn số liệu doanh thu)</p>
        </div>
        <div class="flex gap-2">
          <button onclick="startNewOrder()" class="px-4 py-2 rounded-xl bg-blush text-white text-sm font-semibold">+ Tạo đơn mới</button>
          <button onclick="openFittingModal()" class="px-4 py-2 rounded-xl bg-white border border-sand text-sm font-semibold">🪞 Hẹn thử</button>
        </div>
      </div>

      <div class="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div class="bg-white p-4 rounded-2xl border border-amber-200"><p class="text-xs font-semibold text-amber-700">Lấy váy hôm nay</p><p class="text-3xl font-bold mt-1">${pickupToday.length}</p></div>
        <div class="bg-white p-4 rounded-2xl border border-red-200"><p class="text-xs font-semibold text-red-600">Quá hạn trả váy</p><p class="text-3xl font-bold text-red-600 mt-1">${overdue.length}</p></div>
        <div class="bg-white p-4 rounded-2xl border border-blue-200"><p class="text-xs font-semibold text-blue-700">Chờ hoàn cọc Online</p><p class="text-3xl font-bold text-blue-700 mt-1">${pendingRefund.length}</p></div>
        <div class="bg-white p-4 rounded-2xl border border-emerald-200"><p class="text-xs font-semibold text-emerald-700">Lịch thử hôm nay</p><p class="text-3xl font-bold text-emerald-700 mt-1">${fittingsToday.length}</p></div>
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div class="bg-white rounded-2xl p-4 border border-red-200">
          <h3 class="font-bold text-red-700">🚨 Đơn quá hạn trả váy (${overdue.length})</h3>
          ${cardList(overdue, "Không có đơn nào trễ hạn 🎉", (o) => `
            <div class="p-3 rounded-xl bg-red-50/70 border border-red-100 flex items-center justify-between gap-2">
              <div class="min-w-0"><p class="font-semibold text-sm truncate">${escapeHTML(o.id)} — ${escapeHTML(o.customerName)}</p><p class="text-xs text-red-700">Hạn: ${fmtDateVN(o.returnDate)} ${escapeHTML(o.returnTime || "")}</p></div>
              <button onclick="openSettleModal(${inlineArg(o.id)})" class="px-3 py-1.5 rounded-lg bg-red-600 text-white text-xs font-semibold shrink-0">Tất toán</button>
            </div>`)}
        </div>
        <div class="bg-white rounded-2xl p-4 border border-blue-200">
          <h3 class="font-bold text-blue-700">💸 Chờ hoàn cọc 24h (${pendingRefund.length})</h3>
          ${cardList(pendingRefund, "Không có đơn chờ hoàn cọc.", (o) => `
            <div class="p-3 rounded-xl bg-blue-50/70 border border-blue-100 flex items-center justify-between gap-2">
              <div class="min-w-0"><p class="font-semibold text-sm truncate">${escapeHTML(o.id)} — ${escapeHTML(o.customerName)}</p><p class="text-xs text-blue-700">Cọc tiền thế chân: ${fmtMoney(getOrderSecurityDeposit(o))}</p></div>
              <button onclick="markRefundDone(${inlineArg(o.id)})" class="px-3 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-semibold shrink-0">Đã hoàn</button>
            </div>`)}
        </div>
        <div class="bg-white rounded-2xl p-4 border border-amber-200">
          <h3 class="font-bold text-amber-800">📦 Giao / Nhận hôm nay (${pickupToday.length + returnToday.length})</h3>
          ${cardList([...pickupToday, ...returnToday], "Hôm nay chưa có lượt giao/nhận mới.", (o) => `
            <div class="p-3 rounded-xl bg-cream border border-sand flex items-center justify-between gap-2">
              <div class="min-w-0"><p class="font-semibold text-sm truncate">${escapeHTML(o.id)} — ${escapeHTML(o.customerName)}</p><p class="text-xs text-cocoaLight">${escapeHTML(o.status)} • ${escapeHTML(o.channel)}</p></div>
              ${o.status === "Đã cọc giữ lịch"
                ? `<button onclick="markHandedOver(${inlineArg(o.id)})" class="px-3 py-1.5 rounded-lg bg-blush text-white text-xs font-semibold">Giao váy</button>`
                : `<button onclick="openSettleModal(${inlineArg(o.id)})" class="px-3 py-1.5 rounded-lg bg-cocoa text-white text-xs font-semibold">Tất toán</button>`}
            </div>`)}
        </div>
        <div class="bg-white rounded-2xl p-4 border border-emerald-200">
          <h3 class="font-bold text-emerald-800">🪞 Lịch hẹn thử hôm nay (${fittingsToday.length})</h3>
          ${cardList(fittingsToday, "Hôm nay chưa có lịch hẹn thử.", (f) => `
            <div class="p-3 rounded-xl bg-emerald-50/70 border border-emerald-100 flex items-center justify-between gap-2">
              <div class="min-w-0"><p class="font-semibold text-sm truncate">${escapeHTML(f.time)} — ${escapeHTML(f.name)}</p><p class="text-xs text-emerald-800">Váy: ${escapeHTML(f.dressCode || "Tự chọn")} • ${escapeHTML(f.phone)}</p></div>
              <div class="flex gap-1.5 shrink-0">
                <button onclick="openFittingDetail(${inlineArg(f.id)})" class="px-2.5 py-1.5 rounded-lg bg-white border border-emerald-200 text-emerald-800 text-xs font-semibold">Chi tiết</button>
                <button onclick="openFittingFeedbackModal(${inlineArg(f.id)})" class="px-2.5 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-semibold">Ghi nhận</button>
              </div>
            </div>`)}
        </div>
      </div>
    </div>
  `;
}

/** Màn hình kho váy: lọc, sắp xếp, phân trang, xem ảnh và thao tác trên từng sản phẩm. */
function renderDresses() {
  const filtered = state.dresses.filter((d) => {
    const q = dressFilter.q.trim().toLowerCase();
    if (q && !(String(d.name || "").toLowerCase().includes(q) || String(d.code || "").toLowerCase().includes(q))) return false;
    if (dressFilter.size !== "ALL" && d.size !== dressFilter.size) return false;
    if (dressFilter.category !== "ALL" && d.category !== dressFilter.category) return false;
    if (dressFilter.maxPrice !== "ALL" && Number(d.price) > Number(dressFilter.maxPrice)) return false;
    return true;
  }).sort((a, b) => {
    if (dressFilter.sort === "rentals_desc") return getDressRentalCount(b.id) - getDressRentalCount(a.id);
    if (dressFilter.sort === "rentals_asc") return getDressRentalCount(a.id) - getDressRentalCount(b.id);
    if (dressFilter.sort === "price_asc") return Number(a.price) - Number(b.price);
    return Number(b.price) - Number(a.price);
  });

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  if (dressPage > totalPages) dressPage = totalPages;
  const pageItems = filtered.slice((dressPage - 1) * PAGE_SIZE, dressPage * PAGE_SIZE);

  return `
    <div class="space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="text-xl sm:text-2xl font-bold text-cocoa">Kho váy (${filtered.length}/${state.dresses.length})</h2>
          <p class="text-xs text-cocoaLight">Hiển thị ${PAGE_SIZE} váy/trang • Tải ảnh lười tối ưu cho 1.000+ váy</p>
        </div>
        <button onclick="openDressModal()" class="px-4 py-2 rounded-xl bg-blush text-white text-sm font-semibold">+ Thêm váy mới</button>
      </div>

      <div class="bg-white p-3.5 rounded-2xl border border-sand grid grid-cols-2 sm:grid-cols-5 gap-2.5 text-sm">
        <input id="dressSearchInput" placeholder="Tìm tên / mã chiếc..." value="${escapeHTML(dressFilter.q)}" oninput="dressFilter.q=this.value;dressPage=1;render()" class="col-span-2 sm:col-span-1 px-3 py-2 rounded-xl border border-sand bg-cream/40" />
        <select onchange="dressFilter.size=this.value;dressPage=1;render()" class="px-3 py-2 rounded-xl border border-sand bg-cream/40">
          <option value="ALL">Tất cả Size</option>
          ${["S","M","L","XL","Freesize"].map((s) => `<option value="${s}" ${dressFilter.size === s ? "selected" : ""}>Size ${s}</option>`).join("")}
        </select>
        <select onchange="dressFilter.category=this.value;dressPage=1;render()" class="px-3 py-2 rounded-xl border border-sand bg-cream/40">
          <option value="ALL">Tất cả loại</option>
          ${["Váy dự tiệc","Áo dài","Váy cưới / Chụp ảnh","Đầm ngắn / Set","Váy đi biển / Du lịch"].map((c) => `<option value="${c}" ${dressFilter.category === c ? "selected" : ""}>${c}</option>`).join("")}
        </select>
        <select onchange="dressFilter.maxPrice=this.value;dressPage=1;render()" class="px-3 py-2 rounded-xl border border-sand bg-cream/40">
          <option value="ALL">Mọi mức giá</option>
          <option value="200000" ${dressFilter.maxPrice === "200000" ? "selected" : ""}>Dưới 200k</option>
          <option value="300000" ${dressFilter.maxPrice === "300000" ? "selected" : ""}>Dưới 300k</option>
          <option value="500000" ${dressFilter.maxPrice === "500000" ? "selected" : ""}>Dưới 500k</option>
        </select>
        <select onchange="dressFilter.sort=this.value;render()" class="px-3 py-2 rounded-xl border border-sand bg-cream/40">
          <option value="rentals_desc" ${dressFilter.sort === "rentals_desc" ? "selected" : ""}>Thuê nhiều nhất</option>
          <option value="rentals_asc" ${dressFilter.sort === "rentals_asc" ? "selected" : ""}>Thuê ít nhất</option>
          <option value="price_asc" ${dressFilter.sort === "price_asc" ? "selected" : ""}>Giá thấp → cao</option>
          <option value="price_desc" ${dressFilter.sort === "price_desc" ? "selected" : ""}>Giá cao → thấp</option>
        </select>
      </div>

      ${pageItems.length === 0 ? `<div class="bg-white p-10 rounded-2xl border border-sand text-center text-sm text-cocoaLight">Kho váy đang trống. Bấm <b>"+ Thêm váy mới"</b> để bắt đầu nhé!</div>` : `
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
          ${pageItems.map((d) => {
            const operationalStatus = getDressOperationalStatus(d);
            return `
            <div class="bg-white rounded-2xl border border-sand overflow-hidden flex flex-col">
              <div class="relative h-48 bg-sand/50 flex items-center justify-center overflow-hidden">
                ${d.image
                  ? `<img loading="lazy" src="${escapeHTML(d.image)}" alt="${escapeHTML(d.name)}" class="w-full h-full object-cover cursor-zoom-in" onclick="openLightbox(${inlineArg(d.image)})" />`
                  : `<span class="text-4xl opacity-40">👗</span>`}
                <span class="absolute top-2.5 left-2.5 px-2 py-0.5 rounded-full text-[11px] font-bold bg-white/95 text-cocoa">${escapeHTML(d.code)}</span>
                <span class="absolute top-2.5 right-2.5 px-2 py-0.5 rounded-full text-[11px] font-semibold ${operationalStatus.className}">${escapeHTML(operationalStatus.label)}</span>
              </div>
              <div class="p-3.5 flex-1 flex flex-col justify-between gap-2">
                <div>
                  <h3 class="font-bold text-sm text-cocoa line-clamp-2">${escapeHTML(d.name)}</h3>
                  <p class="text-xs text-cocoaLight mt-0.5">${escapeHTML(d.category)} • Size <b>${escapeHTML(d.size)}</b> • <b>${getDressRentalCount(d.id)}</b> lượt</p>
                  <p class="text-sm font-bold text-blushDark mt-1">${fmtMoney(d.price)} <span class="text-[11px] font-normal text-cocoaLight">/ ${state.settings.baseDays} ngày</span></p>
                  <p class="text-[11px] text-cocoaLight">Cọc: ${fmtMoney(d.deposit)}</p>
                </div>
                <div class="grid grid-cols-3 gap-1.5 pt-2 border-t border-sand/60">
                  ${d.status === "Sẵn sàng" && !operationalStatus.isRented ? `<button onclick="quickRentDress(${inlineArg(d.id)})" class="col-span-3 py-1.5 rounded-lg bg-blush text-white text-xs font-semibold">➕ Tạo đơn ngay</button>` : `<span class="col-span-3 text-center text-[11px] text-amber-700 py-1">${operationalStatus.isRented ? "Váy đang được khách thuê" : `Chưa thể cho thuê khi ${escapeHTML(operationalStatus.label)}`}</span>`}
                  <button onclick="openDressModal(${inlineArg(d.id)})" class="col-span-2 py-1 rounded-lg bg-cream border border-sand text-xs font-semibold">Sửa</button>
                  <button onclick="confirmDelete(${inlineArg(`Xóa chiếc váy ${d.code}?`)}, () => deleteDress(${inlineArg(d.id)}))" class="py-1 rounded-lg bg-red-50 text-red-600 text-xs font-semibold">Xóa</button>
                </div>
              </div>
            </div>
          `;
          }).join("")}
        </div>
      `}

      ${totalPages > 1 ? `
        <div class="flex items-center justify-center gap-2 pt-2">
          <button onclick="dressPage=Math.max(1,dressPage-1);render();window.scrollTo(0,0)" class="px-3 py-1.5 rounded-lg bg-white border border-sand text-xs font-semibold">← Trước</button>
          <span class="text-xs font-semibold px-2">Trang ${dressPage} / ${totalPages}</span>
          <button onclick="dressPage=Math.min(${totalPages},dressPage+1);render();window.scrollTo(0,0)" class="px-3 py-1.5 rounded-lg bg-white border border-sand text-xs font-semibold">Sau →</button>
        </div>
      ` : ""}
    </div>
  `;
}

/** Màn hình danh sách đơn: tìm kiếm/lọc đơn, xem chi tiết, in phiếu và đổi trạng thái. */
function renderOrders() {
  const filtered = state.orders.filter((o) => {
    const q = orderFilter.q.trim().toLowerCase();
    if (q && !(String(o.id).toLowerCase().includes(q) || String(o.customerName || "").toLowerCase().includes(q) || String(o.customerPhone || "").includes(q))) return false;
    if (orderFilter.status !== "ALL" && o.status !== orderFilter.status) return false;
    if (orderFilter.channel !== "ALL" && o.channel !== orderFilter.channel) return false;
    return true;
  }).sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));

  return `
    <div class="space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <h2 class="text-xl sm:text-2xl font-bold text-cocoa">Đơn hàng & Lịch thuê (${filtered.length})</h2>
        <button onclick="startNewOrder()" class="px-4 py-2 rounded-xl bg-blush text-white text-sm font-semibold">+ Tạo đơn mới</button>
      </div>
      <div class="bg-white p-3.5 rounded-2xl border border-sand grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-sm">
        <input id="orderSearchInput" placeholder="Tìm mã đơn, tên, SĐT..." value="${escapeHTML(orderFilter.q)}" oninput="orderFilter.q=this.value;render()" class="px-3 py-2 rounded-xl border border-sand bg-cream/40" />
        <select onchange="orderFilter.status=this.value;render()" class="px-3 py-2 rounded-xl border border-sand bg-cream/40">
          <option value="ALL">Tất cả trạng thái</option>
          ${["Đã cọc giữ lịch","Đang giữ váy","Chờ hoàn cọc","Hoàn tất","Đã hủy"].map((s) => `<option value="${s}" ${orderFilter.status === s ? "selected" : ""}>${s}</option>`).join("")}
        </select>
        <select onchange="orderFilter.channel=this.value;render()" class="px-3 py-2 rounded-xl border border-sand bg-cream/40">
          <option value="ALL">Mọi kênh</option>
          <option value="Offline" ${orderFilter.channel === "Offline" ? "selected" : ""}>Offline</option>
          <option value="Online" ${orderFilter.channel === "Online" ? "selected" : ""}>Online</option>
        </select>
      </div>
      <div class="space-y-3">
        ${filtered.length === 0 ? `<div class="bg-white p-8 rounded-2xl border border-sand text-center text-sm text-cocoaLight">Chưa có đơn hàng phù hợp.</div>` : filtered.map((o) => `
          <div class="bg-white p-4 rounded-2xl border border-sand space-y-3">
            <div class="flex flex-wrap items-start justify-between gap-2">
              <div>
                <div class="flex items-center gap-2 flex-wrap">
                  <span class="font-bold text-base">${escapeHTML(o.id)}</span>
                  <span class="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-cream border border-sand">${escapeHTML(o.channel)}</span>
                  <span class="px-2 py-0.5 rounded-full text-[11px] font-semibold ${o.status === "Hoàn tất" ? "bg-emerald-100 text-emerald-700" : o.status === "Chờ hoàn cọc" ? "bg-blue-100 text-blue-700" : "bg-amber-100 text-amber-800"}">${escapeHTML(o.status)}</span>
                </div>
                <p class="text-sm font-semibold mt-1">${escapeHTML(o.customerName)} • <span class="font-normal text-cocoaLight">${escapeHTML(o.customerPhone)}</span></p>
                <p class="text-xs text-cocoaLight">Thuê: <b>${fmtDateVN(o.startDate)} → ${fmtDateVN(o.returnDate)} (${escapeHTML(o.returnTime || "20:00")})</b></p>
                ${o.channel === "Online" ? `<p class="text-xs text-blue-800 mt-1">📦 ${escapeHTML(o.shippingStatus || "Chờ gửi")} • ${Number(o.shippingDays ?? state.settings.shippingDaysOnline ?? 2)} ngày vận chuyển${o.shippingSentDate ? ` • Gửi ${fmtDateVN(o.shippingSentDate)}` : ""}${o.shippingReceivedDate ? ` • Nhận ${fmtDateVN(o.shippingReceivedDate)}` : ""}</p>` : ""}
              </div>
              <div class="text-right">
                <p class="text-base font-bold text-blushDark">${fmtMoney(Number(o.totalRental || 0) + Number(o.damageFee || 0) + Number(o.lateFee || 0))}</p>
                <p class="text-[11px] text-cocoaLight">Cọc lịch: ${fmtMoney(o.bookingDeposit)} • Thế chân: ${o.securityMode === "CCCD" ? "Giữ CCCD gốc" : `Tiền mặt ${fmtMoney(getOrderSecurityDeposit(o))}`}</p>
              </div>
            </div>
            <div class="bg-cream/60 rounded-xl p-2.5 text-xs space-y-1">
              ${(o.items || []).map((i) => `<div class="flex justify-between"><span>• <b>${escapeHTML(i.code)}</b> — ${escapeHTML(i.name)} (${escapeHTML(i.size)})</span><span>${fmtMoney(i.price)}</span></div>`).join("")}
            </div>
            <div class="flex flex-wrap gap-2">
              <button onclick="openOrderDetail(${inlineArg(o.id)})" class="px-3 py-1.5 rounded-lg bg-cocoa text-white text-xs font-semibold">🔎 Chi tiết</button>
              <button onclick="openReceiptModal(${inlineArg(o.id)})" class="px-3 py-1.5 rounded-lg bg-cream border border-sand text-xs font-semibold">🧾 Phiếu A5 / Zalo</button>
              <button onclick="editOrder(${inlineArg(o.id)})" class="px-3 py-1.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-xs font-semibold">✏️ Sửa đơn</button>
              ${o.status === "Đã cọc giữ lịch" ? `<button onclick="markHandedOver(${inlineArg(o.id)})" class="px-3 py-1.5 rounded-lg bg-blush text-white text-xs font-semibold">Giao váy</button>` : ""}
              ${o.status === "Đang giữ váy" ? `<button onclick="openSettleModal(${inlineArg(o.id)})" class="px-3 py-1.5 rounded-lg bg-cocoa text-white text-xs font-semibold">Tất toán</button>` : ""}
              ${o.status === "Chờ hoàn cọc" ? `<button onclick="markRefundDone(${inlineArg(o.id)})" class="px-3 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-semibold">Đã hoàn cọc</button>` : ""}
              ${o.status === "Đã cọc giữ lịch" ? `<button onclick="confirmDelete(${inlineArg(`Hủy đơn hàng ${o.id}?`)}, () => cancelOrder(${inlineArg(o.id)}))" class="px-3 py-1.5 rounded-lg bg-red-50 text-red-600 text-xs font-semibold ml-auto">Hủy đơn</button>` : o.status === "Đã hủy" ? `<span class="ml-auto text-xs">Đơn đã hủy</span>` : ""}
            </div>
          </div>
        `).join("")}
      </div>
    </div>
  `;
}

/** Màn hình tạo/sửa đơn: nhập khách, lịch thuê, chọn váy có ảnh và xem tóm tắt giá trực tiếp. */
function renderCreateOrder() {
  const p = calcDraftPricing();
  const dq = orderDraft.dressSearch.trim().toLowerCase();
  const availDresses = state.dresses.filter((d) => !dq || String(d.name || "").toLowerCase().includes(dq) || String(d.code || "").toLowerCase().includes(dq)).slice(0, 40);

  return `
    <div class="space-y-4">
      <div class="flex items-center justify-between">
        <h2 class="text-xl sm:text-2xl font-bold text-cocoa">${orderDraft.editOrderId ? "Sửa đơn " + escapeHTML(orderDraft.editOrderId) : "Tạo đơn thuê mới"}</h2>
        ${orderDraft.editOrderId ? `<button onclick="startNewOrder()" class="px-3 py-1.5 rounded-xl border border-sand text-xs bg-white">Hủy sửa</button>` : ""}
      </div>
      <div class="grid grid-cols-1 lg:grid-cols-3 gap-4 items-start">
        <div class="lg:col-span-2 space-y-4">
          <div class="bg-white p-4 rounded-2xl border border-sand space-y-3 text-sm">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h3 class="font-bold">1. Khách hàng</h3>
              <select onchange="applyCustomerPreset(this.value)" class="text-xs px-2.5 py-1.5 rounded-lg border border-sand bg-cream/60">
                <option value="">-- Chọn khách quen --</option>
                ${state.customers.map((c) => `<option value="${escapeHTML(c.id)}">${escapeHTML(c.name)} (${escapeHTML(c.phone)})</option>`).join("")}
              </select>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <input id="orderCustomerName" placeholder="Họ tên *" value="${escapeHTML(orderDraft.customerName)}" oninput="orderDraft.customerName=this.value" class="px-3 py-2 rounded-xl border border-sand bg-cream/40" />
              <input id="orderCustomerPhone" placeholder="SĐT *" value="${escapeHTML(orderDraft.customerPhone)}" oninput="orderDraft.customerPhone=this.value" class="px-3 py-2 rounded-xl border border-sand bg-cream/40" />
              <input id="orderCustomerAddress" placeholder="Địa chỉ khách (hồ sơ)" value="${escapeHTML(orderDraft.customerAddress)}" oninput="orderDraft.customerAddress=this.value" class="px-3 py-2 rounded-xl border border-sand bg-cream/40" />
              <select onchange="changeOrderChannel(this.value)" class="px-3 py-2 rounded-xl border-sand bg-cream/40">
                <option value="Offline" ${orderDraft.channel === "Offline" ? "selected" : ""}>Offline (Tại tiệm)</option>
                <option value="Online" ${orderDraft.channel === "Online" ? "selected" : ""}>Online (Gửi hàng)</option>
              </select>
            </div>
            ${orderDraft.channel === "Online" ? `
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 rounded-xl bg-blue-50/70 border border-blue-100 p-3">
                <div class="sm:col-span-2">
                  <label for="orderDeliveryAddress" class="block text-xs font-semibold mb-1">Địa chỉ giao nhận thực tế *</label>
                  <textarea id="orderDeliveryAddress" required rows="2" placeholder="Số nhà, đường, phường/xã, quận/huyện, tỉnh/thành phố" oninput="orderDraft.deliveryAddress=this.value" class="w-full px-3 py-2 rounded-xl border border-sand bg-white">${escapeHTML(orderDraft.deliveryAddress)}</textarea>
                </div>
                <div>
                  <label for="orderShippingDays" class="block text-xs font-semibold mb-1">Số ngày vận chuyển thực tế (ngày)</label>
                  <input id="orderShippingDays" type="number" min="0" step="1" required value="${p.shippingDays}" onchange="changeOrderShippingDays(this.value)" class="w-full px-3 py-2 rounded-xl border border-sand bg-white" />
                  <p class="text-[11px] text-cocoaLight mt-1">Có thể nhập số ngày vận chuyển; ngày khách nhận sẽ cập nhật theo ngày gửi.</p>
                </div>
                <label class="sm:col-span-2 flex items-start gap-2 rounded-lg bg-white p-2.5 text-xs">
                  <input type="checkbox" ${orderDraft.chargeShippingDays !== false ? "checked" : ""} onchange="orderDraft.chargeShippingDays=this.checked;render()" class="mt-0.5" />
                  <span><b>Cộng ngày vận chuyển vào giá thuê</b><span class="block text-cocoaLight mt-0.5">Bỏ chọn nếu không tính phụ thu ngày vận chuyển. Ngày vận chuyển vẫn được giữ trong lịch tránh trùng váy.</span></span>
                </label>
                <div>
                  <label for="orderShippingSentDate" class="block text-xs font-semibold mb-1">Ngày gửi hàng đi</label>
                  <input id="orderShippingSentDate" type="date" value="${escapeHTML(orderDraft.shippingSentDate)}" onchange="updateOrderShippingDates('sent', this.value)" class="w-full px-3 py-2 rounded-xl border border-sand bg-white" />
                </div>
                <div>
                  <label for="orderShippingReceivedDate" class="block text-xs font-semibold mb-1">Ngày khách nhận hàng</label>
                  <input id="orderShippingReceivedDate" type="date" value="${escapeHTML(orderDraft.shippingReceivedDate)}" min="${escapeHTML(orderDraft.shippingSentDate)}" onchange="updateOrderShippingDates('received', this.value)" class="w-full px-3 py-2 rounded-xl border border-sand bg-white" />
                </div>
                <div class="sm:col-span-2">
                  <label for="orderShippingNote" class="block text-xs font-semibold mb-1">Ghi chú đi đơn / giao nhận</label>
                  <textarea id="orderShippingNote" rows="2" placeholder="Đơn vị vận chuyển, mã vận đơn, lưu ý giao hàng..." oninput="orderDraft.shippingNote=this.value" class="w-full px-3 py-2 rounded-xl border border-sand bg-white">${escapeHTML(orderDraft.shippingNote)}</textarea>
                </div>
              </div>
            ` : ""}
          </div>

          <div class="bg-white p-4 rounded-2xl border border-sand space-y-3 text-sm">
            <h3 class="font-bold">2. Thời gian thuê</h3>
            <div class="flex flex-wrap gap-2">
              ${[1,2,3,5].map((n) => `<button type="button" onclick="setOrderPresetDays(${n})" class="px-3 py-1 rounded-full text-xs font-semibold border border-sand bg-cream hover:bg-blush hover:text-white">Gói ${n} ngày</button>`).join("")}
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <input id="orderStartDate" type="date" value="${escapeHTML(orderDraft.startDate)}" onchange="changeOrderStartDate(this.value)" class="px-3 py-2 rounded-xl border border-sand bg-cream/40" />
              <input id="orderReturnDate" type="date" value="${escapeHTML(orderDraft.returnDate)}" min="${escapeHTML(orderDraft.startDate)}" onchange="orderDraft.returnDate=this.value;orderDraft.extraFeeOverride=null;orderDraft.bookingDepositOverride=null;render()" class="px-3 py-2 rounded-xl border border-sand bg-cream/40" />
              <input id="orderReturnTime" type="time" value="${escapeHTML(orderDraft.returnTime)}" onchange="orderDraft.returnTime=this.value" class="px-3 py-2 rounded-xl border border-sand bg-cream/40" />
            </div>
            <p id="draftDaysSummary" class="text-xs text-cocoaLight">Tính giá: ${p.calendarDays} ngày thuê${p.chargedShippingDays > 0 ? ` + ${p.chargedShippingDays} ngày vận chuyển tính phí` : ""} = ${p.days} ngày${p.extraDays > 0 ? ` (vượt gói ${p.extraDays} ngày)` : ""}. Ngày giặt/giao nhận ${p.laundryDays} ngày chỉ dùng làm đệm lịch; vận chuyển thực tế ${p.shippingDays} ngày.</p>
          </div>

          <div class="bg-white p-4 rounded-2xl border border-sand space-y-3 text-sm">
            <h3 class="font-bold">3. Giỏ hàng (${orderDraft.cart.length} váy)</h3>
            ${orderDraft.cart.map((item) => {
              const cf = getDressConflict(item.id, orderDraft.startDate, orderDraft.returnDate, orderDraft.channel, orderDraft.editOrderId);
              const dress = state.dresses.find((d) => d.id === item.id);
              return `<div class="p-2.5 rounded-xl flex items-center gap-3 ${cf ? "bg-red-50 border border-red-200" : "bg-cream border border-sand"}">
                ${dress?.image ? `<img src="${escapeHTML(dress.image)}" alt="Ảnh ${escapeHTML(item.code)}" class="w-14 h-16 object-cover rounded-lg border border-sand shrink-0" />` : `<div class="w-14 h-16 rounded-lg bg-sand/70 flex items-center justify-center text-2xl shrink-0" aria-label="Chưa có ảnh">👗</div>`}
                <div class="flex-1 min-w-0"><p class="font-bold">${escapeHTML(item.code)} — ${escapeHTML(item.name)}</p><p class="text-xs text-cocoaLight">Size ${escapeHTML(item.size)}</p><p class="font-semibold mt-1">${fmtMoney(item.price)}</p>${cf ? `<span class="text-red-600 font-bold">• TRÙNG ${escapeHTML(cf.id)}</span>` : ""}</div>
                <button onclick="removeDressFromCart(${inlineArg(item.id)})" class="text-xs text-red-600 font-bold px-2">✕</button>
              </div>`;
            }).join("")}
              <input id="orderDressSearch" placeholder="Tìm mã hoặc tên váy để thêm..." value="${escapeHTML(orderDraft.dressSearch)}" oninput="orderDraft.dressSearch=this.value;render()" class="w-full px-3 py-2 rounded-xl border border-sand bg-cream/40" />
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-60 overflow-y-auto">
              ${availDresses.map((d) => {
                const inCart = orderDraft.cart.some((i) => i.id === d.id);
                const cf = getDressConflict(d.id, orderDraft.startDate, orderDraft.returnDate, orderDraft.channel, orderDraft.editOrderId);
                const availableForDate = isDressAvailableForDate(d, orderDraft.startDate);
                return `<div class="p-2 rounded-xl border border-sand flex items-center gap-2 text-xs">
                  ${d.image ? `<img loading="lazy" src="${escapeHTML(d.image)}" alt="Ảnh ${escapeHTML(d.code)}" class="w-14 h-16 object-cover rounded-lg bg-sand/50 shrink-0" />` : `<div class="w-14 h-16 rounded-lg bg-sand/70 flex items-center justify-center text-2xl shrink-0" aria-label="Chưa có ảnh">👗</div>`}
                  <div class="min-w-0"><p class="font-bold truncate">${escapeHTML(d.code)} (${escapeHTML(d.size)})</p><p class="truncate text-cocoaLight">${escapeHTML(d.name)}</p></div>
                  <div class="ml-auto text-right shrink-0"><p class="font-bold">${fmtMoney(d.price)}</p>${inCart ? `<span class="text-emerald-700 font-semibold">Đã chọn</span>` : !availableForDate ? `<span class="text-amber-700 font-bold">${escapeHTML(d.status || "Không khả dụng")}</span>` : cf ? `<span class="text-red-600 font-bold">Bận</span>` : `<button onclick="addDressToCart(${inlineArg(d.id)})" class="mt-1 px-2.5 py-1 rounded-lg bg-blush text-white font-semibold shrink-0">+ Thêm</button>`}</div>
                </div>`;
              }).join("")}
            </div>
          </div>
        </div>

        <div class="bg-white p-4 rounded-2xl border border-sand space-y-3 text-sm lg:sticky lg:top-28">
          <h3 class="font-bold border-b border-sand pb-2">Tóm tắt thanh toán</h3>
          <div class="space-y-1.5 text-xs">
            <div class="flex justify-between"><span>Gói cơ bản:</span><b>${fmtMoney(p.baseTotal)}</b></div>
            <div class="flex justify-between items-center gap-2"><span>Phụ thu thêm ngày:</span><input id="orderExtraFee" type="text" inputmode="numeric" value="${p.extraFee.toLocaleString("vi-VN")}" onfocus="unformatNumericInput(this)" oninput="orderDraft.extraFeeOverride=this.value===''?null:parseNumericInput(this.value);updateDraftPricingDisplay()" onblur="if(orderDraft.extraFeeOverride===null)orderDraft.extraFeeOverride=0;formatNumericInput(this);updateDraftPricingDisplay()" class="w-32 text-right px-2 py-1 rounded-lg border border-sand bg-white tabular-nums" /></div>
            <div class="flex justify-between items-center gap-2"><span>Giảm giá:</span><input id="orderDiscount" type="text" inputmode="numeric" value="${p.discount.toLocaleString("vi-VN")}" onfocus="unformatNumericInput(this)" oninput="orderDraft.discount=this.value===''?0:parseNumericInput(this.value);updateDraftPricingDisplay()" onblur="formatNumericInput(this);updateDraftPricingDisplay()" class="w-32 text-right px-2 py-1 rounded-lg border border-sand bg-white tabular-nums" /></div>
            <div class="flex justify-between text-sm font-bold text-blushDark pt-2 border-t border-sand"><span>Tổng thuê:</span><span id="draftTotalRental">${fmtMoney(p.totalRental)}</span></div>
            <div class="flex justify-between items-center gap-2"><span>Cọc giữ lịch (50%):</span><input id="orderBookingDeposit" type="text" inputmode="numeric" value="${p.bookingDeposit.toLocaleString("vi-VN")}" onfocus="unformatNumericInput(this)" oninput="orderDraft.bookingDepositOverride=this.value===''?null:parseNumericInput(this.value);updateDraftPricingDisplay(true)" onblur="if(orderDraft.bookingDepositOverride===null)orderDraft.bookingDepositOverride=0;formatNumericInput(this);updateDraftPricingDisplay(true)" class="w-32 text-right px-2 py-1 rounded-lg border border-sand bg-white tabular-nums" /></div>
          </div>
          <div class="p-2 rounded-xl ${orderDraft.channel === "Online" ? "bg-blue-50 text-blue-800" : "bg-cream text-cocoa"}">
            <label for="orderSecurityMode" class="block text-xs font-semibold mb-1">Hình thức thế chân</label>
            <select id="orderSecurityMode" onchange="orderDraft.securityMode=this.value;render()" class="w-full px-3 py-2 rounded-lg border border-sand bg-white text-xs">
              <option value="CCCD" ${orderDraft.securityMode === "CCCD" ? "selected" : ""}>Giữ CCCD gốc — không thu cọc tiền</option>
              <option value="Tiền mặt" ${orderDraft.securityMode !== "CCCD" ? "selected" : ""}>Cọc tiền mặt — theo từng váy (${fmtMoney(p.securityDeposit)})</option>
            </select>
          </div>
          <textarea id="orderNote" rows="2" placeholder="Ghi chú đơn..." oninput="orderDraft.note=this.value" class="w-full px-3 py-2 rounded-xl border border-sand bg-cream/40 text-xs">${escapeHTML(orderDraft.note)}</textarea>
          <button onclick="submitOrder()" ${orderSaving ? "disabled" : ""} class="w-full py-3 rounded-xl bg-blush text-white font-bold text-sm disabled:opacity-60 disabled:cursor-wait">${orderSaving ? "Đang lưu..." : orderDraft.editOrderId ? "💾 Lưu thay đổi" : "✅ Xác nhận tạo đơn"}</button>
        </div>
      </div>
    </div>
  `;
}

/** Màn hình CRM: danh sách khách quen và các thao tác tạo đơn, sửa, xóa khách. */
function renderCustomers() {
  return `
    <div class="space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <h2 class="text-xl sm:text-2xl font-bold text-cocoa">Khách quen (CRM) — ${state.customers.length}</h2>
        <button onclick="openCustomerModal()" class="px-4 py-2 rounded-xl bg-blush text-white text-sm font-semibold">+ Thêm khách quen</button>
      </div>
      <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
        ${state.customers.map((c) => `
          <div class="bg-white p-4 rounded-2xl border border-sand space-y-2">
            <h3 class="font-bold text-sm">${escapeHTML(c.name)} ${c.vip ? "⭐" : ""}</h3>
            <p class="text-xs text-cocoaLight">${escapeHTML(c.phone)} • ${escapeHTML(c.channel)}</p>
            <p class="text-xs bg-cream/70 p-2 rounded-lg">${escapeHTML(c.address || "")}${c.note ? " — " + escapeHTML(c.note) : ""}</p>
            <div class="flex gap-2">
              <button onclick="quickOrderForCustomer(${inlineArg(c.id)})" class="flex-1 py-1.5 rounded-lg bg-blush text-white text-xs font-semibold">➕ Tạo đơn</button>
              <button onclick="openCustomerModal(${inlineArg(c.id)})" class="px-3 py-1.5 rounded-lg bg-cream border border-sand text-xs font-semibold">Sửa</button>
              <button onclick="confirmDelete(${inlineArg(`Xóa khách ${c.name}?`)}, () => deleteCustomer(${inlineArg(c.id)}))" class="px-3 py-1.5 rounded-lg bg-red-50 text-red-600 text-xs font-semibold">Xóa</button>
            </div>
          </div>
        `).join("")}
      </div>
    </div>
  `;
}

/** Màn hình lịch thử đồ: xem lịch, đánh dấu đã thử hoặc xóa lịch hẹn. */
function renderFittings() {
  const fittings = [...state.fittings].sort((a, b) => `${a.date || ""} ${a.time || ""}`.localeCompare(`${b.date || ""} ${b.time || ""}`));
  return `
    <div class="space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <h2 class="text-xl sm:text-2xl font-bold text-cocoa">Lịch hẹn thử đồ (${state.fittings.length})</h2>
        <button onclick="openFittingModal()" class="px-4 py-2 rounded-xl bg-blush text-white text-sm font-semibold">+ Thêm lịch thử</button>
      </div>
      <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
        ${fittings.length ? fittings.map((f) => `
          <div class="bg-white p-4 rounded-2xl border border-sand space-y-2">
            <div class="flex justify-between"><b class="text-sm">${fmtDateVN(f.date)} • ${escapeHTML(f.time)}</b><span class="text-[11px] px-2 py-0.5 rounded-full ${f.status === "Đã thử" ? "bg-emerald-100 text-emerald-700" : "bg-amber-100 text-amber-800"}">${escapeHTML(f.status)}</span></div>
            <p class="text-sm font-semibold">${escapeHTML(f.name)} — ${escapeHTML(f.phone)}</p>
            <p class="text-xs text-cocoaLight">Váy: ${escapeHTML(f.dressCode || "Tự chọn")}${f.note ? " • " + escapeHTML(f.note) : ""}</p>
            ${f.status === "Đã thử" ? `
              <div class="rounded-xl bg-cream/70 border border-sand p-2.5 space-y-1">
                ${f.fittingResult ? `<p class="text-xs"><b>Kết quả:</b> ${escapeHTML(f.fittingResult)}</p>` : `<p class="text-xs text-cocoaLight">Chưa ghi nhận kết quả thử.</p>`}
                ${f.fittingRating ? `<p class="text-xs"><b>Mức độ hài lòng:</b> ${"⭐".repeat(Math.max(0, Math.min(5, Number(f.fittingRating))))}${Number(f.fittingRating) < 5 ? ` <span class="text-cocoaLight">(${escapeHTML(f.fittingRating)}/5)</span>` : ""}</p>` : `<p class="text-xs text-cocoaLight">Chưa ghi nhận mức độ hài lòng.</p>`}
                ${f.feedback ? `<p class="text-xs text-cocoaLight whitespace-pre-wrap"><b class="text-cocoa">Feedback:</b> ${escapeHTML(f.feedback)}</p>` : `<p class="text-xs text-cocoaLight italic">Chưa ghi nhận feedback trải nghiệm.</p>`}
              </div>
            ` : ""}
            <div class="flex gap-2">
              <button onclick="openFittingDetail(${inlineArg(f.id)})" class="px-3 py-1.5 rounded-lg bg-cream border border-emerald-200 text-emerald-800 text-xs font-semibold">Chi tiết</button>
              ${f.status !== "Đã thử"
                ? `<button onclick="openFittingFeedbackModal(${inlineArg(f.id)})" class="flex-1 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-semibold">Đã thử & ghi nhận</button>`
                : `<button onclick="openFittingFeedbackModal(${inlineArg(f.id)})" class="flex-1 py-1.5 rounded-lg bg-white border border-emerald-300 text-emerald-700 text-xs font-semibold">Sửa feedback</button>`}
              <button onclick="confirmDelete(${inlineArg(`Xóa lịch thử?`)}, () => deleteFitting(${inlineArg(f.id)}))" class="px-3 py-1.5 rounded-lg bg-red-50 text-red-600 text-xs font-semibold">Xóa</button>
            </div>
          </div>
        `).join("") : `<div class="md:col-span-2 lg:col-span-3 bg-white p-8 rounded-2xl border border-sand text-center text-sm text-cocoaLight">Chưa có lịch hẹn thử nào. Bấm “+ Thêm lịch thử” để tạo lịch.</div>`}
      </div>
    </div>
  `;
}

/** Màn hình chủ tiệm: khóa PIN giao diện, báo cáo, cấu hình giá, nhật ký và xuất CSV. */
function renderOwner() {
  if (!ownerUnlocked) {
    return `
      <div class="max-w-sm mx-auto bg-white rounded-3xl p-6 border border-sand text-center space-y-4 mt-8">
        <div class="w-14 h-14 rounded-full bg-blush/15 text-blush mx-auto flex items-center justify-center text-2xl">🔒</div>
        <h2 class="text-xl font-bold text-cocoa">Khu vực Chủ tiệm</h2>
        <p class="text-xs text-cocoaLight">Nhập PIN để mở giao diện quản trị trên thiết bị này.</p>
        <input id="pinInput" type="password" inputmode="numeric" onkeydown="if(event.key==='Enter')unlockOwner()" class="w-full text-center tracking-widest text-lg px-4 py-2.5 rounded-xl border border-sand bg-cream/40" />
        <button onclick="unlockOwner()" class="w-full py-2.5 rounded-xl bg-cocoa text-white font-semibold text-sm">Mở khóa</button>
        <p class="text-left text-[11px] leading-relaxed text-amber-800 bg-amber-50 border border-amber-200 p-3 rounded-xl">Lưu ý: PIN này chỉ ẩn giao diện phía trình duyệt, không bảo vệ dữ liệu Firebase. Trước khi dùng thật, cần bật Firebase Authentication và giới hạn Firestore Rules theo tài khoản được phép.</p>
      </div>
    `;
  }
  const valid = state.orders.filter((o) => o.status !== "Đã hủy");
  const totalRev = state.orders.reduce((sum, order) => sum + (order.status === "Đã hủy"
    ? Number(order.cancelKept || 0)
    : Number(order.totalRental || 0) + Number(order.damageFee || 0) + Number(order.lateFee || 0)), 0);
  const holding = state.orders.filter((o) => !["Hoàn tất", "Đã hủy"].includes(o.status)).reduce((s, o) => s + getOrderSecurityDeposit(o), 0);
  const logs = state.logs.filter((l) => !logSearch || String(l.detail || "").toLowerCase().includes(logSearch.toLowerCase()));

  return `
    <div class="space-y-4">
      <div class="flex justify-between items-center"><h2 class="text-xl font-bold">Báo cáo, Cài đặt & Log</h2><button onclick="ownerUnlocked=false;render()" class="px-3 py-1.5 rounded-xl bg-white border border-sand text-xs font-semibold">🔒 Khóa lại</button></div>
      <div class="flex gap-2 overflow-x-auto">
        <button onclick="ownerSubTab='reports';render()" class="px-4 py-2 rounded-xl text-sm font-semibold ${ownerSubTab === "reports" ? "bg-cocoa text-white" : "bg-white border border-sand"}">💰 Doanh thu & Giá</button>
        <button onclick="ownerSubTab='logs';render()" class="px-4 py-2 rounded-xl text-sm font-semibold ${ownerSubTab === "logs" ? "bg-cocoa text-white" : "bg-white border border-sand"}">🕒 Nhật ký (Log)</button>
        <button onclick="ownerSubTab='backup';render()" class="px-4 py-2 rounded-xl text-sm font-semibold ${ownerSubTab === "backup" ? "bg-cocoa text-white" : "bg-white border border-sand"}">💾 Xuất file & PIN</button>
      </div>
      ${ownerSubTab === "reports" ? `
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div class="bg-white p-4 rounded-2xl border border-sand"><p class="text-xs text-cocoaLight">Tổng doanh thu</p><p class="text-2xl font-bold text-emerald-700">${fmtMoney(totalRev)}</p></div>
          <div class="bg-white p-4 rounded-2xl border border-sand"><p class="text-xs text-cocoaLight">Cọc đang giữ hộ</p><p class="text-2xl font-bold text-blue-700">${fmtMoney(holding)}</p></div>
          <div class="bg-white p-4 rounded-2xl border border-sand"><p class="text-xs text-cocoaLight">Số đơn hợp lệ</p><p class="text-2xl font-bold">${valid.length}</p></div>
        </div>
        <form onsubmit="savePricingSettings(event)" class="bg-white p-5 rounded-2xl border border-sand space-y-3 text-sm">
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div><label class="text-xs font-semibold">Ngày gói cơ bản</label><input id="sBaseDays" type="number" min="1" step="1" value="${state.settings.baseDays}" class="w-full px-3 py-2 rounded-xl border border-sand" /></div>
            <div><label class="text-xs font-semibold">Kiểu phụ thu ngày thêm</label><select id="sExtraMode" class="w-full px-3 py-2 rounded-xl border border-sand"><option value="fixed" ${state.settings.extraDayMode === "fixed" ? "selected" : ""}>Số tiền / váy / ngày</option><option value="percent" ${state.settings.extraDayMode === "percent" ? "selected" : ""}>Phần trăm giá thuê / ngày</option></select></div>
            <div><label class="text-xs font-semibold">Mức phụ thu (VNĐ hoặc %)</label><input id="sExtraVal" type="text" inputmode="decimal" value="${Number(state.settings.extraDayValue).toLocaleString("vi-VN", { maximumFractionDigits: 2 })}" onfocus="unformatNumericInput(this)" onblur="formatNumericInput(this)" class="w-full px-3 py-2 rounded-xl border border-sand text-right tabular-nums" /></div>
            <div><label class="text-xs font-semibold">Giờ trả mặc định</label><input id="sReturnTime" type="time" value="${state.settings.defaultReturnTime}" class="w-full px-3 py-2 rounded-xl border border-sand" /></div>
            <div><label class="text-xs font-semibold">Ân hạn (phút)</label><input id="sGrace" type="number" value="${state.settings.graceMinutes}" class="w-full px-3 py-2 rounded-xl border border-sand" /></div>
            <div><label class="text-xs font-semibold">Phạt trễ / giờ / váy</label><input id="sLateFee" type="text" inputmode="numeric" value="${Number(state.settings.lateHourFee).toLocaleString("vi-VN")}" onfocus="unformatNumericInput(this)" onblur="formatNumericInput(this)" class="w-full px-3 py-2 rounded-xl border border-sand text-right tabular-nums" /></div>
            <div><label class="text-xs font-semibold">Ngày vận chuyển (đơn Online)</label><input id="sShippingDays" type="number" min="0" step="1" required value="${state.settings.shippingDaysOnline ?? state.settings.bufferOnline ?? 2}" class="w-full px-3 py-2 rounded-xl border border-sand" /></div>
            <div><label class="text-xs font-semibold">Ngày giặt + giao nhận sau trả</label><input id="sLaundryDays" type="number" min="0" step="1" required value="${state.settings.laundryDays ?? state.settings.bufferOffline ?? 1}" class="w-full px-3 py-2 rounded-xl border border-sand" /></div>
          </div>
          <button type="submit" class="px-5 py-2 rounded-xl bg-blush text-white font-semibold">Lưu cấu hình</button>
        </form>
      ` : ownerSubTab === "logs" ? `
        <div class="bg-white p-4 rounded-2xl border border-sand space-y-3">
          <input id="logSearchInput" placeholder="Tìm trong log..." value="${escapeHTML(logSearch)}" oninput="logSearch=this.value;render()" class="w-full px-3 py-2 rounded-xl border border-sand text-sm" />
          <div class="max-h-[60vh] overflow-y-auto divide-y divide-sand/60 text-xs">
            ${logs.map((l) => `<div class="py-2 flex justify-between gap-2"><div><b class="mr-2">[${escapeHTML(l.type)}]</b>${escapeHTML(l.detail)}</div><span class="text-cocoaLight shrink-0">${escapeHTML(l.time)}</span></div>`).join("")}
          </div>
        </div>
      ` : `
        <div class="bg-white p-5 rounded-2xl border border-sand space-y-4 text-sm">
          <button onclick="exportCSV()" class="px-4 py-2 rounded-xl bg-emerald-600 text-white font-semibold">📊 Xuất danh sách đơn CSV</button>
          <form onsubmit="changePin(event)" class="flex gap-2 items-end pt-3 border-t border-sand">
            <div><label class="block text-xs font-semibold mb-1">Đổi mã PIN mới</label><input id="newPinInput" type="password" minlength="4" required class="px-3 py-2 rounded-xl border border-sand" /></div>
            <button type="submit" class="px-4 py-2 rounded-xl bg-blush text-white font-semibold">Lưu PIN</button>
          </form>
        </div>
      `}
    </div>
  `;
}

/** Chuyển màn hình, đóng menu mobile, dựng lại nội dung và đưa trang lên đầu. */
window.switchTab = (id) => { activeTab = id; window.closeMobileMore(); render(); window.scrollTo(0, 0); };
/** Mở bảng chọn các mục ít dùng trên thanh điều hướng mobile. */
window.openMobileMore = () => document.getElementById("mobileMoreModal")?.classList.remove("hidden");
/** Đóng bảng chọn mục mở rộng trên mobile. */
window.closeMobileMore = () => document.getElementById("mobileMoreModal")?.classList.add("hidden");
/** Mở ảnh váy ở kích thước lớn trong lightbox. */
window.openLightbox = (src) => { document.getElementById("lightboxImg").src = src; document.getElementById("lightboxModal").classList.remove("hidden"); };
/** Đóng lightbox ảnh sản phẩm. */
window.closeLightbox = () => document.getElementById("lightboxModal").classList.add("hidden");
/** Hiện hộp thoại xác nhận; chỉ chạy callback khi người dùng xác nhận xóa. */
window.confirmDelete = (msg, cb) => {
  document.getElementById("deleteModalMsg").textContent = msg;
  deleteCallback = cb;
  document.getElementById("deleteConfirmBtn").onclick = () => { if (deleteCallback) deleteCallback(); window.closeDeleteModal(); };
  document.getElementById("deleteModal").classList.remove("hidden");
};
/** Đóng hộp thoại xác nhận xóa. */
window.closeDeleteModal = () => document.getElementById("deleteModal").classList.add("hidden");

/** Mở khu vực chủ tiệm nếu PIN nhập vào khớp cấu hình đang lưu. Đây chỉ là khóa giao diện phía client. */
window.unlockOwner = () => {
  if (document.getElementById("pinInput").value.trim() === String(state.settings.pin)) { ownerUnlocked = true; render(); }
  else showToast("Sai mã PIN!");
};
/** Đọc, kiểm tra và lưu các quy tắc tính giá/phạt lên settings/general trong Firestore. */
window.savePricingSettings = async (e) => {
  e.preventDefault();
  const next = {
    ...state.settings,
    baseDays: Number(document.getElementById("sBaseDays").value),
    extraDayMode: document.getElementById("sExtraMode").value,
    extraDayValue: parseNumericInput(document.getElementById("sExtraVal").value),
    defaultReturnTime: document.getElementById("sReturnTime").value,
    graceMinutes: Number(document.getElementById("sGrace").value),
    lateHourFee: parseNumericInput(document.getElementById("sLateFee").value),
    shippingDaysOnline: Number(document.getElementById("sShippingDays").value),
    laundryDays: Number(document.getElementById("sLaundryDays").value),
  };
  if (!Number.isInteger(next.baseDays) || next.baseDays < 1 || next.extraDayValue < 0 || next.graceMinutes < 0 || next.lateHourFee < 0 ||
      !Number.isInteger(next.shippingDaysOnline) || next.shippingDaysOnline < 0 ||
      !Number.isInteger(next.laundryDays) || next.laundryDays < 0) {
    return showToast("Ngày phải là số nguyên hợp lệ; gói cơ bản tối thiểu 1 ngày, các ngày vận chuyển/giặt và khoản phí không được âm.");
  }
  try {
    await saveDoc(COLLECTIONS.settings, "general", next);
    await addLog("Cấu hình", "Cập nhật bảng giá & phạt trễ giờ");
    showToast("Đã lưu cấu hình lên Cloud!");
  } catch (err) {
    console.error("Settings save failed:", err);
    showToast("Không lưu được cấu hình. Kiểm tra kết nối và quyền Firestore.");
  }
};
/** Lưu PIN khóa giao diện mới; không thay thế Firebase Authentication/Firestore Rules. */
window.changePin = async (e) => {
  e.preventDefault();
  try {
    await saveDoc(COLLECTIONS.settings, "general", { ...state.settings, pin: document.getElementById("newPinInput").value.trim() });
    await addLog("Bảo mật", "Đổi PIN khóa giao diện");
    showToast("Đã đổi PIN khóa giao diện!");
  } catch (err) {
    console.error("PIN save failed:", err);
    showToast("Không lưu được PIN. Kiểm tra kết nối Firestore.");
  }
};

// Dress modal + Cloudinary upload
/** Mở form thêm váy hoặc điền dữ liệu hiện có để chỉnh sửa váy. */
window.openDressModal = (id = null) => {
  const d = id ? state.dresses.find((x) => x.id === id) : null;
  document.getElementById("dressModalTitle").textContent = d ? "Sửa váy " + d.code : "Thêm váy mới";
  document.getElementById("dressEditId").value = d ? d.id : "";
  document.getElementById("dCode").value = d ? d.code : "";
  document.getElementById("dName").value = d ? d.name : "";
  document.getElementById("dSize").value = d ? d.size : "S";
  document.getElementById("dCategory").value = d ? d.category : "Váy dự tiệc";
  document.getElementById("dStatus").value = d ? d.status : "Sẵn sàng";
  document.getElementById("dPrice").value = Number(d ? d.price : 200000).toLocaleString("vi-VN");
  document.getElementById("dDeposit").value = Number(d ? d.deposit : 300000).toLocaleString("vi-VN");
  document.getElementById("dNote").value = d ? (d.note || "") : "";
  document.getElementById("dImageUrl").value = d ? (d.image || "") : "";
  document.getElementById("dImageFile").value = "";
  const prev = document.getElementById("dImagePreview");
  if (d && d.image) { prev.src = d.image; prev.classList.remove("hidden"); } else { prev.src = ""; prev.classList.add("hidden"); }
  formatNumericInput(document.getElementById("dPrice"));
  formatNumericInput(document.getElementById("dDeposit"));
  document.getElementById("dressModal").classList.remove("hidden");
};
/** Đóng form thêm/sửa váy. */
window.closeDressModal = () => document.getElementById("dressModal").classList.add("hidden");
/** Tạo URL xem trước cục bộ khi người dùng chọn ảnh trước khi tải lên Cloudinary. */
window.previewLocalFile = (e) => {
  const f = e.target.files[0]; if (!f) return;
  const prev = document.getElementById("dImagePreview");
  prev.src = URL.createObjectURL(f); prev.classList.remove("hidden");
};
/** Xóa URL và file ảnh đã chọn khỏi form váy. */
window.clearDressImg = () => {
  document.getElementById("dImageUrl").value = "";
  document.getElementById("dImageFile").value = "";
  document.getElementById("dImagePreview").classList.add("hidden");
};
/** Kiểm tra trùng mã, tải ảnh nếu có, rồi tạo/cập nhật bản ghi váy trên Firestore. */
window.saveDress = async (e) => {
  e.preventDefault();
  const btn = document.getElementById("saveDressBtn");
  btn.disabled = true; btn.textContent = "Đang lưu...";
  try {
    if (parseNumericInput(document.getElementById("dPrice").value) <= 0) {
      showToast("Giá thuê chưa hợp lệ, ví dụ đúng: 200.000");
      return;
    }
    const editId = document.getElementById("dressEditId").value;
    const code = document.getElementById("dCode").value.trim();
    if (state.dresses.some((dress) => dress.id !== editId && String(dress.code || "").trim().toLowerCase() === code.toLowerCase())) {
      showToast("Mã chiếc váy đã tồn tại. Vui lòng dùng mã khác.");
      return;
    }
    let image = document.getElementById("dImageUrl").value.trim();
    const fileInput = document.getElementById("dImageFile");
    if (fileInput.files && fileInput.files[0]) {
      setBadge("sync", "Đang tải ảnh...");
      image = await uploadToCloudinary(fileInput.files[0]);
    }
    const id = editId || "d_" + Date.now();
    const existing = editId ? state.dresses.find((x) => x.id === editId) : null;
    const payload = {
      code,
      name: document.getElementById("dName").value.trim(),
      size: document.getElementById("dSize").value,
      category: document.getElementById("dCategory").value,
      status: document.getElementById("dStatus").value,
      price: parseNumericInput(document.getElementById("dPrice").value),
      deposit: parseNumericInput(document.getElementById("dDeposit").value),
      note: document.getElementById("dNote").value.trim(),
      rentals: existing ? (existing.rentals || 0) : 0,
      image,
    };
    await saveDoc(COLLECTIONS.dresses, id, payload);
    await addLog("Kho váy", `${editId ? "Cập nhật" : "Thêm mới"} váy ${payload.code}`);
    window.closeDressModal();
    setBadge("ok", "Đã đồng bộ Cloud");
    showToast("Đã lưu váy lên Cloud!");
  } catch (err) {
    console.error(err);
    setBadge("err", "Lỗi đồng bộ");
    showToast("Lỗi: " + err.message);
  } finally {
    btn.disabled = false; btn.textContent = "Lưu váy";
  }
};
/** Xóa váy khỏi Firestore và ghi lại sự kiện vào nhật ký. */
window.deleteDress = (id) => withCloudError("xóa váy", async () => {
  const used = state.orders.find((o) => ["Đã cọc giữ lịch", "Đang giữ váy"].includes(o.status) && (o.items || []).some((i) => i.id === id));
  if (used) return showToast(`Váy đang nằm trong đơn ${used.id}, không xóa được.`);
  await removeDoc(COLLECTIONS.dresses, id);
  await addLog("Kho váy", `Xóa váy ${id}`);
  showToast("Đã xóa váy");
});

// Order actions
/** Khởi tạo bản nháp đơn trống với ngày thuê và giờ trả mặc định, rồi mở màn tạo đơn. */
window.startNewOrder = () => {
  orderDraft = {
    editOrderId: null, customerName: "", customerPhone: "", customerAddress: "", deliveryAddress: "",
    channel: "Offline", startDate: todayISO(), returnDate: addDaysISO(todayISO(), Math.max(0, Number(state.settings.baseDays || 3) - 1)),
    shippingDaysOverride: null, chargeShippingDays: true, shippingSentDate: "", shippingReceivedDate: "", shippingNote: "",
    returnTime: state.settings.defaultReturnTime || "20:00", securityMode: "Tiền mặt",
    discount: 0, extraFeeOverride: null, bookingDepositOverride: null, note: "", cart: [], dressSearch: "",
  };
  window.switchTab("create");
};
/** Tạo đơn nhanh từ một váy sẵn sàng, tự thêm váy đó vào giỏ. */
window.quickRentDress = (id) => {
  const d = state.dresses.find((x) => x.id === id); if (!d) return;
  if (!isDressAvailableForDate(d, todayISO())) return showToast("Váy này hiện chưa sẵn sàng cho thuê.");
  window.startNewOrder();
  orderDraft.cart = [{ id: d.id, code: d.code, name: d.name, size: d.size, price: d.price, deposit: d.deposit }];
  render();
};
/** Tạo đơn mới và điền trước thông tin khách được chọn từ CRM. */
window.quickOrderForCustomer = (id) => {
  const c = state.customers.find((x) => x.id === id); if (!c) return;
  window.startNewOrder();
  orderDraft.customerName = c.name; orderDraft.customerPhone = c.phone; orderDraft.customerAddress = c.address || ""; orderDraft.deliveryAddress = c.address || ""; window.changeOrderChannel(c.channel || "Offline");
};
/** Điền thông tin khách quen vào bản nháp đơn đang mở. */
window.applyCustomerPreset = (id) => {
  const c = state.customers.find((x) => x.id === id); if (!c) return;
  orderDraft.customerName = c.name; orderDraft.customerPhone = c.phone; orderDraft.customerAddress = c.address || ""; orderDraft.deliveryAddress = c.address || ""; window.changeOrderChannel(c.channel || "Offline");
};
/** Cập nhật kênh đơn và khởi tạo số ngày giao theo cấu hình khi chọn Online. */
window.changeOrderChannel = (channel) => {
  const rentalLength = Math.max(0, daysBetweenISO(orderDraft.startDate, orderDraft.returnDate));
  orderDraft.channel = channel;
  orderDraft.extraFeeOverride = null;
  orderDraft.bookingDepositOverride = null;
  if (channel === "Online") {
    if (!orderDraft.deliveryAddress.trim()) orderDraft.deliveryAddress = orderDraft.customerAddress || "";
    const shippingDays = getOrderServiceDays("Online", orderDraft.shippingDaysOverride).shippingDays;
    const earliest = addDaysISO(todayISO(), shippingDays);
    if (orderDraft.startDate < earliest) {
      orderDraft.startDate = earliest;
      orderDraft.returnDate = addDaysISO(earliest, rentalLength);
    }
    orderDraft.shippingReceivedDate = orderDraft.startDate;
    orderDraft.shippingSentDate = addDaysISO(orderDraft.startDate, -shippingDays);
  } else {
    orderDraft.shippingSentDate = "";
    orderDraft.shippingReceivedDate = "";
  }
  render();
};
/** Đổi ngày nhận, giữ nguyên thời lượng thuê và đồng bộ ngày gửi/nhận khi dùng Online. */
window.changeOrderStartDate = (value) => {
  if (!isValidISODate(value)) return render();
  const length = Math.max(0, daysBetweenISO(orderDraft.startDate, orderDraft.returnDate));
  orderDraft.startDate = value;
  orderDraft.returnDate = addDaysISO(value, length);
  if (orderDraft.channel === "Online") {
    const { shippingDays } = getOrderServiceDays("Online", orderDraft.shippingDaysOverride);
    orderDraft.shippingReceivedDate = value;
    orderDraft.shippingSentDate = addDaysISO(value, -shippingDays);
  }
  orderDraft.extraFeeOverride = null;
  orderDraft.bookingDepositOverride = null;
  render();
};
/** Áp dụng số ngày vận chuyển riêng và tính lại phụ thu theo tổng số ngày của đơn. */
window.changeOrderShippingDays = (value) => {
  orderDraft.shippingDaysOverride = value === "" ? null : Number(value);
  orderDraft.extraFeeOverride = null;
  orderDraft.bookingDepositOverride = null;
  if (orderDraft.channel === "Online") {
    const shippingDays = getOrderServiceDays("Online", orderDraft.shippingDaysOverride).shippingDays;
    orderDraft.shippingReceivedDate = orderDraft.startDate;
    orderDraft.shippingSentDate = addDaysISO(orderDraft.shippingReceivedDate, -shippingDays);
  }
  render();
};
/** Đồng bộ ngày gửi/nhận với số ngày vận chuyển thực tế, rồi cập nhật đơn giá và kiểm tra lịch. */
window.updateOrderShippingDates = (dateType, value) => {
  const rentalLength = Math.max(0, daysBetweenISO(orderDraft.startDate, orderDraft.returnDate));
  const sentDate = dateType === "sent" ? value : orderDraft.shippingSentDate;
  const receivedDate = dateType === "received" ? value : orderDraft.shippingReceivedDate;
  if (sentDate && !isValidISODate(sentDate)) return showToast("Ngày gửi hàng không hợp lệ.");
  if (receivedDate && !isValidISODate(receivedDate)) return showToast("Ngày khách nhận hàng không hợp lệ.");
  if (sentDate && receivedDate && receivedDate < sentDate) {
    showToast("Ngày khách nhận hàng không thể trước ngày gửi.");
    render();
    return;
  }
  orderDraft.shippingSentDate = sentDate;
  orderDraft.shippingReceivedDate = receivedDate;
  if (receivedDate) {
    orderDraft.startDate = receivedDate;
    orderDraft.returnDate = addDaysISO(receivedDate, rentalLength);
  }
  if (sentDate && receivedDate) {
    orderDraft.shippingDaysOverride = daysBetweenISO(sentDate, receivedDate);
  } else if (receivedDate) {
    const shippingDays = getOrderServiceDays("Online", orderDraft.shippingDaysOverride).shippingDays;
    orderDraft.shippingSentDate = addDaysISO(receivedDate, -shippingDays);
  }
  orderDraft.extraFeeOverride = null;
  orderDraft.bookingDepositOverride = null;
  render();
};
/** Chọn nhanh thời hạn thuê; đặt lại phụ thu tự tính theo số ngày mới. */
window.setOrderPresetDays = (n) => {
  orderDraft.returnDate = addDaysISO(orderDraft.startDate, n - 1);
  orderDraft.extraFeeOverride = null;
  orderDraft.bookingDepositOverride = null;
  render();
};
/** Thêm váy đang sẵn sàng vào giỏ và cập nhật lại các khoản giá tự động. */
window.addDressToCart = (id) => {
  const d = state.dresses.find((x) => x.id === id); if (!d || !isDressAvailableForDate(d, orderDraft.startDate) || orderDraft.cart.some((i) => i.id === d.id)) return;
  orderDraft.cart.push({ id: d.id, code: d.code, name: d.name, size: d.size, price: d.price, deposit: d.deposit });
  orderDraft.extraFeeOverride = null; orderDraft.bookingDepositOverride = null; render();
};
/** Gỡ một váy khỏi giỏ đơn và dựng lại tóm tắt thanh toán. */
window.removeDressFromCart = (id) => { orderDraft.cart = orderDraft.cart.filter((i) => i.id !== id); render(); };
/** Nạp thông tin đơn cũ vào bản nháp để chỉnh sửa, đồng thời loại đơn đó khỏi kiểm tra trùng lịch. */
window.editOrder = (id) => {
  const o = state.orders.find((x) => x.id === id); if (!o) return;
  orderDraft = { editOrderId: o.id, customerName: o.customerName, customerPhone: o.customerPhone, customerAddress: o.customerAddress || "", deliveryAddress: o.deliveryAddress || (o.channel === "Online" ? o.customerAddress || "" : ""), channel: o.channel, shippingDaysOverride: o.channel === "Online" ? Number(o.shippingDays ?? state.settings.shippingDaysOnline ?? 2) : null, chargeShippingDays: o.channel !== "Online" || o.chargeShippingDays !== false, shippingSentDate: o.shippingSentDate || "", shippingReceivedDate: o.shippingReceivedDate || "", shippingNote: o.shippingNote || "", startDate: o.startDate, returnDate: o.returnDate, returnTime: o.returnTime || "20:00", securityMode: o.securityMode === "CCCD" ? "CCCD" : "Tiền mặt", discount: o.discount || 0, extraFeeOverride: o.extraFee ?? null, bookingDepositOverride: o.bookingDeposit ?? null, note: o.note || "", cart: JSON.parse(JSON.stringify(o.items || [])), dressSearch: "" };
  window.switchTab("create");
};
/** Kiểm tra khách, ngày, giá, tình trạng/trùng lịch của váy rồi tạo hoặc cập nhật đơn trong Firestore. */
window.submitOrder = async () => {
  if (orderSaving) return;
  if (!orderDraft.customerName.trim() || !orderDraft.customerPhone.trim()) return showToast("Nhập tên và SĐT khách!");
  if (orderDraft.cart.length === 0) return showToast("Chọn ít nhất 1 váy!");
  if (!isValidISODate(orderDraft.startDate) || !isValidISODate(orderDraft.returnDate) || orderDraft.returnDate < orderDraft.startDate) {
    return showToast("Ngày thuê không hợp lệ. Vui lòng kiểm tra ngày nhận và ngày trả.");
  }
  if (![orderDraft.extraFeeOverride, orderDraft.discount, orderDraft.bookingDepositOverride].every((value) => value === null || (Number.isFinite(Number(value)) && Number(value) >= 0))) {
    return showToast("Các khoản tiền không được âm hoặc để sai định dạng.");
  }
  if (orderDraft.channel === "Online" && !orderDraft.deliveryAddress.trim()) return showToast("Nhập địa chỉ giao nhận thực tế của đơn Online.");
  const shippingDaysInput = document.getElementById("orderShippingDays")?.value;
  if (orderDraft.channel === "Online" && (shippingDaysInput === "" || !Number.isInteger(Number(shippingDaysInput)) || Number(shippingDaysInput) < 0)) {
    return showToast("Số ngày vận chuyển phải là số nguyên không âm.");
  }
  if (orderDraft.channel === "Online" && orderDraft.shippingSentDate && !isValidISODate(orderDraft.shippingSentDate)) return showToast("Ngày gửi hàng không hợp lệ.");
  if (orderDraft.channel === "Online" && orderDraft.shippingReceivedDate && !isValidISODate(orderDraft.shippingReceivedDate)) return showToast("Ngày khách nhận hàng không hợp lệ.");
  if (orderDraft.channel === "Online" && orderDraft.shippingSentDate && orderDraft.shippingReceivedDate && orderDraft.shippingReceivedDate < orderDraft.shippingSentDate) {
    return showToast("Ngày khách nhận hàng không thể trước ngày gửi.");
  }
  if (orderDraft.channel === "Online" && orderDraft.shippingReceivedDate && !orderDraft.shippingSentDate) return showToast("Chọn ngày gửi trước khi nhập ngày khách nhận.");
  if (orderDraft.channel === "Online" && !orderDraft.editOrderId && orderDraft.shippingSentDate && orderDraft.shippingSentDate < todayISO()) {
    return showToast("Ngày gửi đã qua, hãy chọn ngày nhận muộn hơn.");
  }
  for (const item of orderDraft.cart) {
    const dress = state.dresses.find((d) => d.id === item.id);
    if (!dress) return showToast(`Không tìm thấy váy ${item.code}.`);
    if (!isDressAvailableForDate(dress, orderDraft.startDate)) {
      return showToast(`Váy ${item.code} hiện không khả dụng${dress.status ? ` (${dress.status})` : ""}.`);
    }
    const cf = getDressConflict(item.id, orderDraft.startDate, orderDraft.returnDate, orderDraft.channel, orderDraft.editOrderId);
    if (cf) return showToast(`Váy ${item.code} trùng lịch đơn ${cf.id}!`);
  }
  orderSaving = true;
  render();
  try {
  const p = calcDraftPricing();
  if (orderDraft.channel === "Online") {
    orderDraft.shippingReceivedDate = orderDraft.shippingReceivedDate || orderDraft.startDate;
    orderDraft.shippingSentDate = orderDraft.shippingSentDate || addDaysISO(orderDraft.shippingReceivedDate, -p.shippingDays);
  }
  if (p.bookingDeposit > p.totalRental) return showToast("Cọc giữ lịch không thể lớn hơn tổng tiền thuê.");
  const id = orderDraft.editOrderId || `DH${Date.now().toString().slice(-6)}${Math.random().toString(36).slice(2, 4).toUpperCase()}`;
  const existing = orderDraft.editOrderId ? state.orders.find((x) => x.id === orderDraft.editOrderId) : null;
  const payload = {
    ...(existing || {}),
    customerName: orderDraft.customerName.trim(),
    customerPhone: orderDraft.customerPhone.trim(),
    customerAddress: orderDraft.customerAddress.trim(),
    deliveryAddress: orderDraft.channel === "Online" ? orderDraft.deliveryAddress.trim() : "",
    channel: orderDraft.channel,
    securityMode: orderDraft.securityMode === "CCCD" ? "CCCD" : "Tiền mặt",
    items: orderDraft.cart,
    startDate: orderDraft.startDate,
    returnDate: orderDraft.returnDate,
    returnTime: orderDraft.returnTime,
    days: p.days, calendarDays: p.calendarDays, shippingDays: p.shippingDays, laundryDays: p.laundryDays,
    baseTotal: p.baseTotal, extraFee: p.extraFee, discount: p.discount,
    totalRental: p.totalRental, bookingDeposit: p.bookingDeposit,
    securityDeposit: p.securityDeposit,
    damageFee: existing ? (existing.damageFee || 0) : 0,
    lateFee: existing ? (existing.lateFee || 0) : 0,
    status: existing ? existing.status : "Đã cọc giữ lịch",
    shippingStatus: orderDraft.channel === "Online" ? (existing?.shippingStatus || "Chờ gửi") : "",
    shippingStatusUpdatedAt: existing?.shippingStatusUpdatedAt || "",
    chargeShippingDays: orderDraft.channel === "Online" ? orderDraft.chargeShippingDays !== false : false,
    shippingSentDate: orderDraft.channel === "Online" ? orderDraft.shippingSentDate : "",
    shippingReceivedDate: orderDraft.channel === "Online" ? orderDraft.shippingReceivedDate : "",
    shippingNote: orderDraft.channel === "Online" ? orderDraft.shippingNote.trim() : "",
    note: orderDraft.note.trim(),
    createdAt: existing ? existing.createdAt : nowLogStamp(),
  };
  await saveDoc(COLLECTIONS.orders, id, payload);
  await addLog(orderDraft.editOrderId ? "Sửa đơn" : "Tạo đơn", `Đơn ${id} — ${payload.customerName} (${payload.items.length} váy)`);
  showToast("Đã lưu đơn hàng!");
  window.switchTab("orders");
  } catch (err) {
    console.error("Order save failed:", err);
    showToast("Không lưu được đơn. Kiểm tra kết nối hoặc quyền Firestore rồi thử lại.");
  } finally {
    orderSaving = false;
    if (activeTab === "create") render();
  }
};
/** Chuyển đơn đã đặt cọc sang trạng thái khách đang giữ váy. */
window.markHandedOver = (id) => withCloudError("cập nhật trạng thái giao váy", async () => {
  const o = state.orders.find((x) => x.id === id); if (!o) return;
  const busy = state.orders.find((x) => x.id !== id && x.status === "Đang giữ váy" && (x.items || []).some((i) => (o.items || []).some((j) => j.id === i.id)));
  if (busy) return showToast(`Váy còn ở đơn ${busy.id}, chưa giao được.`);
  await saveDoc(COLLECTIONS.orders, id, { ...o, status: "Đang giữ váy" });
  await addLog("Giao váy", `Giao váy đơn ${id}`);
  showToast("Đã giao váy!");
});
/** Cập nhật riêng tiến trình gửi/nhận của đơn Online mà không đổi trạng thái thuê. */
window.saveShippingStatus = (id) => withCloudError("cập nhật tình hình vận chuyển", async () => {
  const order = state.orders.find((item) => item.id === id);
  const select = document.getElementById("orderShippingStatus");
  if (!order || order.channel !== "Online" || !select) return;
  const shippingStatus = select.value;
  if (!SHIPPING_STATUSES.includes(shippingStatus)) return showToast("Tình hình vận chuyển không hợp lệ.");
  const updatedOrder = { ...order, shippingStatus, shippingStatusUpdatedAt: nowLogStamp() };
  await saveDoc(COLLECTIONS.orders, id, updatedOrder);
  state.orders = state.orders.map((item) => item.id === id ? updatedOrder : item);
  await addLog("Vận chuyển", `Đơn ${id} — ${shippingStatus}`);
  render();
  window.openOrderDetail(id);
  showToast("Đã cập nhật tình hình vận chuyển.");
});
/** Đánh dấu đã hoàn cọc thế chân và kết thúc đơn. */
window.markRefundDone = (id) => withCloudError("cập nhật hoàn cọc", async () => {
  const o = state.orders.find((x) => x.id === id); if (!o) return;
  await saveDoc(COLLECTIONS.orders, id, { ...o, securityMode: o.securityMode === "CCCD" ? "CCCD" : "Tiền mặt", securityDeposit: getOrderSecurityDeposit(o), depositRefunded: true, status: "Hoàn tất" });
  await addLog("Hoàn cọc", `Hoàn cọc đơn ${id}`);
  showToast("Đã hoàn cọc & tất toán!");
});
/** Hủy mềm đơn thuê để giải phóng lịch nhưng vẫn giữ lịch sử giao dịch. */
window.cancelOrder = (id) => withCloudError("hủy đơn hàng", async () => {
  const order = state.orders.find((item) => item.id === id);
  if (!order || order.status !== "Đã cọc giữ lịch") return;
  const input = window.prompt("Nhập số tiền giữ lại khi hủy đơn:", Number(order.bookingDeposit || 0).toLocaleString("vi-VN"));
  if (input === null) return;
  if (!/^[\d.,\s]+$/.test(input)) return showToast("Chỉ nhập số, ví dụ 100.000");
  if (parseNumericInput(input) > Number(order.bookingDeposit || 0))
    return showToast("Số giữ lại không được lớn hơn tiền cọc giữ lịch.");
  const cancelKept = parseNumericInput(input);
  if (!Number.isFinite(cancelKept) || cancelKept < 0) return showToast("Số tiền giữ lại phải là số không âm.");
  await saveDoc(COLLECTIONS.orders, id, { ...order, cancelKept, status: "Đã hủy", canceledAt: nowLogStamp() });
  await addLog("Hủy đơn", `Hủy đơn ${id} — Giữ lại: ${fmtMoney(cancelKept)}`);
  showToast("Đã hủy đơn; lịch sử vẫn được lưu.");
});

// Settlement
/** Mở form tất toán với mức phạt hiện tại để nhập phí trễ/hư hỏng và tình trạng hoàn cọc. */
window.openSettleModal = (id) => {
  activeSettleId = id;
  const o = state.orders.find((x) => x.id === id); if (!o) return;
  const deadline = new Date(`${o.returnDate}T${o.returnTime || state.settings.defaultReturnTime || "20:00"}:00`);
  const graceMs = Math.max(0, Number(state.settings.graceMinutes || 0)) * 60000;
  const elapsedAfterGraceMs = Number.isFinite(deadline.getTime()) ? Date.now() - deadline.getTime() - graceMs : 0;
  const lateHours = elapsedAfterGraceMs > 0 ? Math.ceil(elapsedAfterGraceMs / 3600000) : 0;
  const dressCount = (o.items || []).length;
  const lateFeeCap = Math.max(0, Number(o.totalRental || 0));
  const autoLateFee = Math.min(lateFeeCap, lateHours * Math.max(0, Number(state.settings.lateHourFee || 0)) * dressCount);
  const displayedLateFee = Math.min(lateFeeCap, Number(o.lateFee || 0) > 0 ? Number(o.lateFee) : autoLateFee);
  document.getElementById("settleContent").innerHTML = `
    <p class="text-xs bg-cream p-3 rounded-xl">Đơn <b>${escapeHTML(o.id)}</b> — ${escapeHTML(o.customerName)} (Hạn: ${fmtDateVN(o.returnDate)} ${escapeHTML(o.returnTime || "20:00")})</p>
    <div class="grid grid-cols-2 gap-3">
      <div><label class="text-xs font-semibold">Phạt trễ giờ</label><input id="stLate" type="text" inputmode="numeric" value="${displayedLateFee.toLocaleString("vi-VN")}" onfocus="unformatNumericInput(this)" onblur="formatNumericInput(this)" class="w-full px-3 py-2 rounded-xl border border-sand text-right tabular-nums" /><p class="text-[10px] text-cocoaLight mt-1">Tự tính: ${lateHours} giờ × ${fmtMoney(state.settings.lateHourFee)} × ${dressCount} váy; tối đa ${fmtMoney(lateFeeCap)}.</p></div>
      <div><label class="text-xs font-semibold">Phụ thu hư hỏng</label><input id="stDamage" type="text" inputmode="numeric" value="${Number(o.damageFee || 0).toLocaleString("vi-VN")}" onfocus="unformatNumericInput(this)" onblur="formatNumericInput(this)" class="w-full px-3 py-2 rounded-xl border border-sand text-right tabular-nums" /></div>
    </div>
    <label class="flex items-center gap-2 text-xs font-semibold"><input id="stRefundNow" type="checkbox" ${o.channel === "Offline" ? "checked" : ""} /> Đã hoàn cọc thế chân ngay</label>
    <div class="flex justify-end gap-2 pt-2">
      <button onclick="closeSettleModal()" class="px-4 py-2 rounded-xl border border-sand">Hủy</button>
      <button onclick="confirmSettle()" class="px-5 py-2 rounded-xl bg-blush text-white font-semibold">Xác nhận</button>
    </div>`;
  document.getElementById("settleModal").classList.remove("hidden");
};
/** Đóng form tất toán. */
window.closeSettleModal = () => document.getElementById("settleModal").classList.add("hidden");
/** Lưu phí trễ, phí hư hỏng và cập nhật đơn thành hoàn tất hoặc chờ hoàn cọc. */
window.confirmSettle = async () => {
  const o = state.orders.find((x) => x.id === activeSettleId); if (!o) return;
  const lateFee = parseNumericInput(document.getElementById("stLate").value);
  const damageFee = parseNumericInput(document.getElementById("stDamage").value);
  if (![lateFee, damageFee].every((amount) => Number.isFinite(amount) && amount >= 0)) return showToast("Phí trễ và phí hư hỏng phải là số không âm.");
  if (lateFee > Math.max(0, Number(o.totalRental || 0))) return showToast("Phí trễ không thể vượt quá tổng tiền thuê.");
  const refundNow = document.getElementById("stRefundNow").checked;
  const securityDeposit = getOrderSecurityDeposit(o);
  const status = securityDeposit > 0 && !refundNow ? "Chờ hoàn cọc" : "Hoàn tất";
  await saveDoc(COLLECTIONS.orders, o.id, { ...o, securityMode: o.securityMode === "CCCD" ? "CCCD" : "Tiền mặt", securityDeposit, lateFee, damageFee, depositRefunded: refundNow, status });
  await addLog("Tất toán", `Tất toán ${o.id} — Trễ: ${fmtMoney(lateFee)}, Hỏng: ${fmtMoney(damageFee)}`);
  window.closeSettleModal(); showToast("Đã tất toán!");
};

// Order details
/** Dựng và mở bảng chi tiết: khách, lịch, ảnh váy, khoản tiền, ghi chú; có lối tắt sửa/in phiếu. */
window.openOrderDetail = (id) => {
  const order = state.orders.find((item) => item.id === id);
  if (!order) return;
  const items = order.items || [];
  const orderTotal = Number(order.totalRental || 0) + Number(order.lateFee || 0) + Number(order.damageFee || 0);
  document.getElementById("orderDetailContent").innerHTML = `
    <div class="rounded-2xl bg-cream/70 border border-sand p-4 grid grid-cols-2 gap-3">
      <div><p class="text-[11px] text-cocoaLight">Mã đơn</p><p class="font-bold">${escapeHTML(order.id)}</p></div>
      <div><p class="text-[11px] text-cocoaLight">Trạng thái</p><p class="font-semibold">${escapeHTML(order.status)}</p></div>
      <div><p class="text-[11px] text-cocoaLight">Khách hàng</p><p class="font-semibold">${escapeHTML(order.customerName)}</p><p>${escapeHTML(order.customerPhone)}</p></div>
      <div><p class="text-[11px] text-cocoaLight">Kênh thuê</p><p class="font-semibold">${escapeHTML(order.channel)}</p><p>${escapeHTML(order.customerAddress || "Chưa có địa chỉ")}</p></div>
      <div class="col-span-2"><p class="text-[11px] text-cocoaLight">Thời gian thuê</p><p class="font-semibold">${fmtDateVN(order.startDate)} → ${fmtDateVN(order.returnDate)} (${escapeHTML(order.returnTime || "20:00")})</p><p class="text-xs text-cocoaLight mt-1">${Number(order.calendarDays ?? order.days ?? 0)} ngày thuê + ${Number(order.chargeShippingDays === false ? 0 : order.shippingDays || 0)} ngày vận chuyển tính giá = ${Number(order.days || 0)} ngày tính giá. Vận chuyển thực tế: ${Number(order.shippingDays || 0)} ngày${order.chargeShippingDays === false && order.channel === "Online" ? " (không cộng phụ thu)" : ""}.</p></div>
    </div>
    ${order.channel === "Online" ? `
      <section class="rounded-xl bg-blue-50/70 border border-blue-200 p-4 space-y-3">
        <h4 class="font-bold text-blue-900">Thông tin giao nhận</h4>
        <div><p class="text-[11px] text-blue-800">Địa chỉ giao nhận thực tế</p><p class="whitespace-pre-wrap font-medium">${escapeHTML(order.deliveryAddress || order.customerAddress || "Chưa ghi")}</p></div>
        <p><b>Số ngày vận chuyển:</b> ${Number(order.shippingDays ?? state.settings.shippingDaysOnline ?? 2)} ngày</p>
        <p><b>Tính phụ thu ngày vận chuyển:</b> ${order.chargeShippingDays === false ? "Không" : "Có"}</p>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
          <p><b>Ngày gửi:</b> ${order.shippingSentDate ? fmtDateVN(order.shippingSentDate) : "Chưa cập nhật"}</p>
          <p><b>Ngày khách nhận:</b> ${order.shippingReceivedDate ? fmtDateVN(order.shippingReceivedDate) : "Chưa cập nhật"}</p>
        </div>
        <div><p class="text-[11px] text-blue-800">Ghi chú đi đơn</p><p class="whitespace-pre-wrap">${escapeHTML(order.shippingNote || "Chưa có ghi chú đi đơn.")}</p></div>
        <div class="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-2 items-end">
          <label class="text-xs font-semibold">Cập nhật tình hình đơn
            <select id="orderShippingStatus" class="mt-1 w-full px-3 py-2 rounded-xl border border-blue-200 bg-white text-sm">
              ${SHIPPING_STATUSES.map((status) => `<option value="${escapeHTML(status)}" ${(order.shippingStatus || "Chờ gửi") === status ? "selected" : ""}>${escapeHTML(status)}</option>`).join("")}
            </select>
          </label>
          <button onclick="saveShippingStatus(${inlineArg(order.id)})" class="px-4 py-2 rounded-xl bg-blue-700 text-white font-semibold">Lưu tình hình</button>
        </div>
        ${order.shippingStatusUpdatedAt ? `<p class="text-[11px] text-cocoaLight">Cập nhật gần nhất: ${escapeHTML(order.shippingStatusUpdatedAt)}</p>` : ""}
      </section>
    ` : ""}
    <section><h4 class="font-bold mb-2">Váy trong đơn (${items.length})</h4><div class="space-y-2">${items.map((item) => {
      const dress = state.dresses.find((entry) => entry.id === item.id);
      return `<div class="flex items-center gap-3 p-2 rounded-xl border border-sand">
        ${dress?.image ? `<img src="${escapeHTML(dress.image)}" alt="Ảnh ${escapeHTML(item.code)}" class="w-16 h-20 object-cover rounded-lg border border-sand" />` : `<div class="w-16 h-20 rounded-lg bg-sand/70 flex items-center justify-center text-2xl">👗</div>`}
        <div class="flex-1 min-w-0"><p class="font-bold">${escapeHTML(item.code)} — ${escapeHTML(item.name)}</p><p class="text-xs text-cocoaLight">Size ${escapeHTML(item.size)}</p></div>
        <p class="font-semibold">${fmtMoney(item.price)}</p>
      </div>`;
    }).join("")}</div></section>
    <section class="rounded-xl border border-sand p-4 space-y-2">
      <h4 class="font-bold">Thanh toán</h4>
      <div class="flex justify-between"><span>Tiền thuê</span><b>${fmtMoney(order.totalRental)}</b></div>
      ${Number(order.extraFee || 0) ? `<div class="flex justify-between"><span>Phụ thu ngày thêm</span><b>${fmtMoney(order.extraFee)}</b></div>` : ""}
      ${Number(order.discount || 0) ? `<div class="flex justify-between"><span>Giảm giá</span><b>− ${fmtMoney(order.discount)}</b></div>` : ""}
      ${Number(order.lateFee || 0) ? `<div class="flex justify-between"><span>Phạt trả trễ</span><b>${fmtMoney(order.lateFee)}</b></div>` : ""}
      ${Number(order.damageFee || 0) ? `<div class="flex justify-between"><span>Phí hư hỏng</span><b>${fmtMoney(order.damageFee)}</b></div>` : ""}
      <div class="flex justify-between border-t border-sand pt-2 font-bold"><span>Tổng</span><span>${fmtMoney(orderTotal)}</span></div>
      <div class="flex justify-between text-xs"><span>Cọc giữ lịch</span><span>${fmtMoney(order.bookingDeposit)}</span></div>
      <div class="flex justify-between text-xs"><span>${order.securityMode === "CCCD" ? "Thế chân (CCCD gốc)" : "Cọc tiền thế chân"}</span><span>${order.securityMode === "CCCD" ? "Giữ CCCD gốc" : fmtMoney(getOrderSecurityDeposit(order))}</span></div>
    </section>
    ${order.note ? `<section class="rounded-xl bg-amber-50 border border-amber-200 p-3"><h4 class="font-bold text-xs mb-1">Ghi chú</h4><p class="whitespace-pre-wrap">${escapeHTML(order.note)}</p></section>` : ""}
    <div class="flex flex-wrap justify-end gap-2 pt-1">
      <button onclick="closeOrderDetail();openReceiptModal(${inlineArg(order.id)})" class="px-4 py-2 rounded-xl bg-cream border border-sand font-semibold">🧾 Xem / In A5</button>
      <button onclick="closeOrderDetail();editOrder(${inlineArg(order.id)})" class="px-4 py-2 rounded-xl bg-blush text-white font-semibold">Sửa đơn</button>
    </div>`;
  document.getElementById("orderDetailModal").classList.remove("hidden");
};
/** Đóng bảng chi tiết đơn hàng. */
window.closeOrderDetail = () => document.getElementById("orderDetailModal").classList.add("hidden");

// Receipt & Zalo
/** Dựng biên nhận thuê, bảng kê, tổng tiền và khu vực ký tên để xem/in khổ A5. */
window.openReceiptModal = (id) => {
  activeReceiptOrderId = id;
  const o = state.orders.find((x) => x.id === id); if (!o) return;
  const items = o.items || [];
  const totalRental = Number(o.totalRental || 0);
  const amountDue = Math.max(0, totalRental - Number(o.bookingDeposit || 0));
  document.getElementById("receiptPrintArea").innerHTML = `
    <div class="receipt-heading">
      <div><h2 class="font-brand text-3xl font-bold">BÔNG</h2><p class="font-semibold">TIỆM CHO THUÊ VÁY</p><p class="text-xs">Vị Thanh</p></div>
      <div class="text-right"><h3 class="text-xl font-bold">PHIẾU THUÊ & BIÊN NHẬN</h3><p class="text-sm">Mã đơn: <b>${escapeHTML(o.id)}</b></p><p class="text-xs">Ngày lập: ${escapeHTML(o.createdAt || nowLogStamp())}</p></div>
    </div>
    <div class="receipt-section">
      <h4>THÔNG TIN KHÁCH HÀNG</h4>
      <div class="receipt-info-grid"><p><b>Họ tên:</b> ${escapeHTML(o.customerName)}</p><p><b>Điện thoại:</b> ${escapeHTML(o.customerPhone)}</p><p class="receipt-wide"><b>Địa chỉ khách:</b> ${escapeHTML(o.customerAddress || "................................................................")}</p>${o.channel === "Online" ? `<p class="receipt-wide"><b>Địa chỉ giao nhận:</b> ${escapeHTML(o.deliveryAddress || o.customerAddress || "Chưa ghi")}</p>` : ""}</div>
    </div>
    <div class="receipt-section">
      <h4>THỜI GIAN & HÌNH THỨC THUÊ</h4>
      <div class="receipt-info-grid"><p><b>Nhận váy:</b> ${fmtDateVN(o.startDate)}</p><p><b>Trả váy:</b> ${fmtDateVN(o.returnDate)} trước ${escapeHTML(o.returnTime || "20:00")}</p><p><b>Ngày tính giá:</b> ${Number(o.days || 0)} (gồm ${Number(o.calendarDays ?? o.days ?? 0)} ngày thuê + ${Number(o.chargeShippingDays === false ? 0 : o.shippingDays || 0)} ngày vận chuyển tính giá)</p><p><b>Kênh:</b> ${escapeHTML(o.channel)}</p><p class="receipt-wide"><b>Trạng thái đơn:</b> ${escapeHTML(o.status)}</p>${o.channel === "Online" ? `<p class="receipt-wide"><b>Tình hình vận chuyển:</b> ${escapeHTML(o.shippingStatus || "Chờ gửi")} • ${Number(o.shippingDays || 0)} ngày thực tế${o.chargeShippingDays === false ? " (không tính phụ thu)" : " (có tính phụ thu)"}</p><p><b>Ngày gửi hàng:</b> ${o.shippingSentDate ? fmtDateVN(o.shippingSentDate) : "Chưa cập nhật"}</p><p><b>Ngày khách nhận:</b> ${o.shippingReceivedDate ? fmtDateVN(o.shippingReceivedDate) : "Chưa cập nhật"}</p><p class="receipt-wide"><b>Ghi chú đi đơn:</b> ${escapeHTML(o.shippingNote || "Không có")}</p>` : ""}</div>
    </div>
    <div class="receipt-section">
      <h4>DANH SÁCH VÁY THUÊ (${items.length})</h4>
      <table class="receipt-table"><thead><tr><th>STT</th><th>Mã váy</th><th>Tên váy</th><th>Size</th><th>Giá thuê</th></tr></thead><tbody>
        ${items.map((item, index) => `<tr><td>${index + 1}</td><td>${escapeHTML(item.code)}</td><td>${escapeHTML(item.name)}</td><td>${escapeHTML(item.size)}</td><td>${fmtMoney(item.price)}</td></tr>`).join("")}
      </tbody></table>
    </div>
    <div class="receipt-totals">
      <p><span>Tiền thuê cơ bản</span><b>${fmtMoney(o.baseTotal ?? totalRental)}</b></p>
      ${Number(o.extraFee || 0) ? `<p><span>Phụ thu ngày thêm</span><b>${fmtMoney(o.extraFee)}</b></p>` : ""}
      ${Number(o.discount || 0) ? `<p><span>Giảm giá</span><b>− ${fmtMoney(o.discount)}</b></p>` : ""}
      ${Number(o.lateFee || 0) ? `<p><span>Phạt trả trễ</span><b>${fmtMoney(o.lateFee)}</b></p>` : ""}
      ${Number(o.damageFee || 0) ? `<p><span>Phí hư hỏng</span><b>${fmtMoney(o.damageFee)}</b></p>` : ""}
      <p class="receipt-grand-total"><span>TỔNG THANH TOÁN</span><b>${fmtMoney(Number(o.totalRental || 0) + Number(o.lateFee || 0) + Number(o.damageFee || 0))}</b></p>
      <div class="flex justify-between text-xs"><span>Cọc giữ lịch</span><span>${fmtMoney(o.bookingDeposit)}</span></div>
      <div class="flex justify-between text-xs"><span>Còn lại dự kiến</span><span>${fmtMoney(amountDue)}</span></div>
      <div class="flex justify-between text-xs"><span>${o.securityMode === "CCCD" ? "Thế chân (CCCD gốc)" : "Cọc tiền thế chân"}</span><span>${o.securityMode === "CCCD" ? "Giữ CCCD gốc" : fmtMoney(getOrderSecurityDeposit(o))}</span></div>
    </div>
    <div class="receipt-notes"><b>Ghi chú / tình trạng bàn giao:</b><p>${escapeHTML(o.note || "................................................................................................................")}</p></div>
    <div class="receipt-signatures"><div><b>KHÁCH HÀNG</b><span>(Ký, ghi rõ họ tên)</span></div><div><b>ĐẠI DIỆN TIỆM</b><span>(Ký, ghi rõ họ tên)</span></div></div>
    <p class="receipt-thanks">Vui lòng trả váy đúng hẹn và giữ gìn sản phẩm. Cảm ơn nàng đã tin chọn Bông! 🌸</p>`;
  document.getElementById("receiptModal").classList.remove("hidden");
};
/** Đóng màn hình xem biên nhận. */
window.closeReceiptModal = () => document.getElementById("receiptModal").classList.add("hidden");
/** Tạo nội dung tin nhắn tóm tắt đơn và sao chép vào clipboard để gửi qua Zalo. */
window.copyZaloMsg = async () => {
  const o = state.orders.find((x) => x.id === activeReceiptOrderId); if (!o) return;
  const onlineInfo = o.channel === "Online" ? `
Địa chỉ giao nhận: ${o.deliveryAddress || o.customerAddress || "Chưa ghi"}
Tình hình: ${o.shippingStatus || "Chờ gửi"}
Ngày gửi: ${o.shippingSentDate ? fmtDateVN(o.shippingSentDate) : "Chưa cập nhật"}
Ngày khách nhận: ${o.shippingReceivedDate ? fmtDateVN(o.shippingReceivedDate) : "Chưa cập nhật"}
Vận chuyển thực tế: ${Number(o.shippingDays || 0)} ngày
Cộng phụ thu vận chuyển: ${o.chargeShippingDays === false ? "Không" : "Có"}
Ghi chú đi đơn: ${o.shippingNote || "Không có"}` : "";
  const message = `🌸 BÔNG - ĐƠN THUÊ ${o.id}\nKhách: ${o.customerName} (${o.customerPhone})\nThuê: ${fmtDateVN(o.startDate)} → ${fmtDateVN(o.returnDate)}\nKênh: ${o.channel}${onlineInfo}\nTổng tiền thuê: ${fmtMoney(o.totalRental)}\nCọc giữ lịch: ${fmtMoney(o.bookingDeposit)}\nCảm ơn nàng ạ 💕`;
  try {
    if (!navigator.clipboard?.writeText) throw new Error("Clipboard API không khả dụng");
    await navigator.clipboard.writeText(message);
  } catch (error) {
    const textarea = document.createElement("textarea");
    textarea.value = message;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    const copied = document.execCommand("copy");
    textarea.remove();
    if (!copied) return showToast("Trình duyệt không cho phép sao chép nội dung.");
  }
  showToast("Đã copy tin nhắn Zalo!");
};

// Customers & Fittings
/** Mở form tạo/sửa khách quen và nạp dữ liệu khách khi đang chỉnh sửa. */
window.openCustomerModal = (id = null) => {
  const c = id ? state.customers.find((x) => x.id === id) : null;
  document.getElementById("custModalTitle").textContent = c ? "Sửa khách quen" : "Thêm khách quen";
  document.getElementById("cEditId").value = c ? c.id : "";
  document.getElementById("cName").value = c ? c.name : "";
  document.getElementById("cPhone").value = c ? c.phone : "";
  document.getElementById("cChannel").value = c ? c.channel : "Offline";
  document.getElementById("cAddress").value = c ? (c.address || "") : "";
  document.getElementById("cNote").value = c ? (c.note || "") : "";
  document.getElementById("cVip").checked = c ? !!c.vip : false;
  document.getElementById("customerModal").classList.remove("hidden");
};
/** Đóng form khách quen. */
window.closeCustomerModal = () => document.getElementById("customerModal").classList.add("hidden");
/** Lưu mới/cập nhật hồ sơ khách quen cùng kênh, liên hệ, ghi chú và trạng thái VIP. */
window.saveCustomer = (e) => withCloudError("lưu khách hàng", async () => {
  e.preventDefault();
  const id = document.getElementById("cEditId").value || "c_" + Date.now();
  await saveDoc(COLLECTIONS.customers, id, { name: document.getElementById("cName").value.trim(), phone: document.getElementById("cPhone").value.trim(), channel: document.getElementById("cChannel").value, address: document.getElementById("cAddress").value.trim(), note: document.getElementById("cNote").value.trim(), vip: document.getElementById("cVip").checked });
  await addLog("Khách quen", `Lưu khách ${document.getElementById("cName").value.trim()}`);
  window.closeCustomerModal(); showToast("Đã lưu khách quen!");
});
/** Xóa hồ sơ khách quen khỏi Firestore. */
window.deleteCustomer = (id) => withCloudError("xóa khách hàng", async () => { await removeDoc(COLLECTIONS.customers, id); await addLog("Khách quen", `Xóa khách ${id}`); showToast("Đã xóa khách"); });

/** Mở lịch hẹn thử và nạp danh sách váy để gắn vào cuộc hẹn. */
window.openFittingModal = () => {
  document.getElementById("fName").value = "";
  document.getElementById("fPhone").value = "";
  document.getElementById("fDate").value = todayISO();
  document.getElementById("fTime").value = "15:00";
  document.getElementById("fNote").value = "";
  document.getElementById("fDressId").innerHTML = `<option value="">-- Tự chọn --</option>` + state.dresses.map((d) => `<option value="${escapeHTML(d.id)}">${escapeHTML(d.code)} — ${escapeHTML(d.name)}</option>`).join("");
  document.getElementById("fittingModal").classList.remove("hidden");
};
window.closeFittingModal = () => document.getElementById("fittingModal").classList.add("hidden");
window.saveFitting = (e) => withCloudError("lưu lịch thử", async () => {
  e.preventDefault();
  const did = document.getElementById("fDressId").value;
  const d = state.dresses.find((x) => x.id === did);
  await saveDoc(COLLECTIONS.fittings, "f_" + Date.now(), { name: document.getElementById("fName").value.trim(), phone: document.getElementById("fPhone").value.trim(), date: document.getElementById("fDate").value, time: document.getElementById("fTime").value, dressId: did, dressCode: d ? d.code : "", note: document.getElementById("fNote").value.trim(), status: "Chờ đến" });
  window.closeFittingModal(); showToast("Đã lưu lịch hẹn thử!");
});
window.openFittingDetail = (id) => {
  const fitting = state.fittings.find((item) => item.id === id);
  if (!fitting) return showToast("Không tìm thấy lịch hẹn này.");
  const rating = Math.max(0, Math.min(5, Number(fitting.fittingRating) || 0));
  document.getElementById("fittingDetailContent").innerHTML = `
    <div class="rounded-2xl bg-cream/70 border border-sand p-4 grid grid-cols-2 gap-3">
      <div><p class="text-[11px] text-cocoaLight">Khách hàng</p><p class="font-semibold">${escapeHTML(fitting.name || "Chưa có tên")}</p></div>
      <div><p class="text-[11px] text-cocoaLight">Số điện thoại</p><p class="font-semibold">${escapeHTML(fitting.phone || "")}</p></div>
      <div><p class="text-[11px] text-cocoaLight">Ngày hẹn</p><p class="font-semibold">${fmtDateVN(fitting.date)}</p></div>
      <div><p class="text-[11px] text-cocoaLight">Giờ hẹn</p><p class="font-semibold">${escapeHTML(fitting.time || "")}</p></div>
      <div><p class="text-[11px] text-cocoaLight">Váy quan tâm</p><p class="font-semibold">${escapeHTML(fitting.dressCode || "Tự chọn")}</p></div>
      <div><p class="text-[11px] text-cocoaLight">Trạng thái</p><p class="font-semibold">${escapeHTML(fitting.status || "Chờ đến")}</p></div>
    </div>
    <section class="rounded-xl border border-sand p-3"><h4 class="font-bold text-xs mb-1">Ghi chú / yêu cầu trước buổi thử</h4><p class="whitespace-pre-wrap text-cocoaLight">${escapeHTML(fitting.note || "Chưa có ghi chú.")}</p></section>
    <section class="rounded-xl bg-emerald-50/70 border border-emerald-200 p-3 space-y-2">
      <h4 class="font-bold text-xs text-emerald-900">Phản hồi sau khi thử đồ</h4>
      ${fitting.fittingResult ? `<p><b>Kết quả:</b> ${escapeHTML(fitting.fittingResult)}</p>` : `<p class="text-cocoaLight">Chưa ghi nhận kết quả thử.</p>`}
      ${rating ? `<p><b>Mức độ hài lòng:</b> ${"⭐".repeat(rating)} <span class="text-cocoaLight">(${rating}/5)</span></p>` : `<p class="text-cocoaLight">Chưa ghi nhận mức độ hài lòng.</p>`}
      <div><b>Ý kiến / phản ánh:</b><p class="whitespace-pre-wrap mt-1">${escapeHTML(fitting.feedback || "Chưa có phản hồi.")}</p></div>
      ${fitting.feedbackAt ? `<p class="text-[11px] text-cocoaLight border-t border-emerald-200 pt-2">Cập nhật lúc ${escapeHTML(fitting.feedbackAt)}</p>` : ""}
    </section>
    <div class="flex flex-wrap justify-end gap-2"><button onclick="closeFittingDetail();openFittingFeedbackModal(${inlineArg(fitting.id)})" class="px-4 py-2 rounded-xl bg-emerald-600 text-white font-semibold">${fitting.status === "Đã thử" ? "Sửa phản hồi" : "Ghi nhận sau khi thử"}</button><button onclick="closeFittingDetail()" class="px-4 py-2 rounded-xl bg-cream border border-sand font-semibold">Đóng</button></div>`;
  document.getElementById("fittingDetailModal").classList.remove("hidden");
};
window.closeFittingDetail = () => document.getElementById("fittingDetailModal")?.classList.add("hidden");
window.openFittingFeedbackModal = (id) => {
  const fitting = state.fittings.find((item) => item.id === id);
  if (!fitting) return showToast("Không tìm thấy lịch hẹn này.");
  document.getElementById("fittingFeedbackId").value = fitting.id;
  document.getElementById("fittingFeedbackCustomer").textContent = `${fitting.name} • ${fmtDateVN(fitting.date)} lúc ${fitting.time} • ${fitting.dressCode || "Tự chọn"}`;
  document.getElementById("fittingRating").value = fitting.fittingRating ? String(fitting.fittingRating) : "";
  document.getElementById("fittingResult").value = fitting.fittingResult || "";
  document.getElementById("fittingFeedback").value = fitting.feedback || "";
  document.getElementById("fittingFeedbackModal").classList.remove("hidden");
};
window.closeFittingFeedbackModal = () => document.getElementById("fittingFeedbackModal")?.classList.add("hidden");
window.saveFittingFeedback = (e) => withCloudError("lưu phản hồi buổi thử", async () => {
  e.preventDefault();
  const id = document.getElementById("fittingFeedbackId").value;
  const fitting = state.fittings.find((item) => item.id === id);
  if (!fitting) return showToast("Không tìm thấy lịch hẹn để cập nhật.");
  const ratingValue = document.getElementById("fittingRating").value;
  const fittingRating = ratingValue ? Number(ratingValue) : null;
  if (fittingRating !== null && (!Number.isInteger(fittingRating) || fittingRating < 1 || fittingRating > 5)) return showToast("Mức độ hài lòng phải từ 1 đến 5 sao.");
  await saveDoc(COLLECTIONS.fittings, id, { ...fitting, status: "Đã thử", fittingRating, fittingResult: document.getElementById("fittingResult").value, feedback: document.getElementById("fittingFeedback").value.trim(), feedbackAt: nowLogStamp() });
  await addLog("Lịch thử", `Ghi nhận phản hồi sau buổi thử của ${fitting.name}`);
  window.closeFittingFeedbackModal(); showToast("Đã lưu phản hồi sau buổi thử!");
});
window.deleteFitting = (id) => withCloudError("xóa lịch thử", async () => { await removeDoc(COLLECTIONS.fittings, id); await addLog("Lịch thử", `Xóa lịch thử ${id}`); showToast("Đã xóa lịch thử."); });
window.exportCSV = () => {
  const rows = [["Mã đơn", "Khách hàng", "SĐT", "Kênh", "Ngày nhận", "Ngày trả", "Tổng thuê", "Trạng thái"]];
  state.orders.forEach((o) => rows.push([o.id, o.customerName, o.customerPhone, o.channel, o.startDate, o.returnDate, o.totalRental, o.status]));
  const csv = "\uFEFF" + rows.map((row) => row.map((value) => `"${String(value || "").replace(/"/g, '""')}"`).join(",")).join("\n");
  const link = document.createElement("a"); link.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8;" })); link.download = `bong-orders-${todayISO()}.csv`; link.click(); URL.revokeObjectURL(link.href);
};

injectModalsOnce();
setInterval(() => { const clock = document.getElementById("clockText"); if (clock) clock.textContent = nowLogStamp(); }, 1000);
render();
function markInitialDataLoaded(source) { pendingInitialData.delete(source); if (!pendingInitialData.size && !initialSyncError) setBadge("ok", "Đã đồng bộ Cloud"); render(); }
function onDataLoadError(source, error) { console.error(`Firestore listener failed (${source}):`, error); initialSyncError = true; setBadge("err", "Lỗi Rules/Mạng"); markInitialDataLoaded(source); }
listenCollection(COLLECTIONS.dresses, (list) => { state.dresses = list; markInitialDataLoaded("dresses"); }, (error) => onDataLoadError("dresses", error));
listenCollection(COLLECTIONS.orders, (list) => { state.orders = list; markInitialDataLoaded("orders"); }, (error) => onDataLoadError("orders", error));
listenCollection(COLLECTIONS.customers, (list) => { state.customers = list; markInitialDataLoaded("customers"); }, (error) => onDataLoadError("customers", error));
listenCollection(COLLECTIONS.fittings, (list) => { state.fittings = list; markInitialDataLoaded("fittings"); }, (error) => onDataLoadError("fittings", error));
listenCollection(COLLECTIONS.logs, (list) => { state.logs = list.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || "")); markInitialDataLoaded("logs"); }, (error) => onDataLoadError("logs", error));
listenSettings((cfg) => { state.settings = { ...state.settings, ...cfg, shippingDaysOnline: cfg.shippingDaysOnline ?? cfg.bufferOnline ?? state.settings.shippingDaysOnline, laundryDays: cfg.laundryDays ?? cfg.bufferOffline ?? state.settings.laundryDays }; markInitialDataLoaded("settings"); }, (error) => onDataLoadError("settings", error));