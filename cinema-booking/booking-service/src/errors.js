class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

// Bọc handler async để lỗi được chuyển cho middleware xử lý lỗi của Express
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Kiểm tra dữ liệu vào (viết tay, không dùng thư viện)
const check = {
  str(v, name, { min = 1, max = 200, optional = false } = {}) {
    if (v === undefined || v === null || v === '') {
      if (optional) return '';
      throw new HttpError(400, `Thiếu ${name}`);
    }
    const s = String(v).trim();
    if (s.length < min || s.length > max) throw new HttpError(400, `${name} phải dài ${min}–${max} ký tự`);
    return s;
  },
  int(v, name, { min = -Infinity, max = Infinity } = {}) {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${name} không hợp lệ`);
    return n;
  },
  email(v) {
    const s = check.str(v, 'Email', { max: 120 }).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) throw new HttpError(400, 'Email không hợp lệ');
    return s;
  },
  password(v, name = 'Mật khẩu') {
    if (typeof v !== 'string' || v.length < 6 || v.length > 72) throw new HttpError(400, `${name} phải dài 6–72 ký tự`);
    return v;
  },
  date(v, name) {
    const d = new Date(v);
    if (!v || Number.isNaN(d.getTime())) throw new HttpError(400, `${name} không hợp lệ`);
    return d;
  },
};

module.exports = { HttpError, wrap, check };
