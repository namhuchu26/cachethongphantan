// Hàm dùng chung cho mọi trang.
//
// Phiên đăng nhập (F1): access token sống 15 phút + refresh token 7 ngày.
// Access token hết hạn → tự đổi refresh token lấy cặp mới rồi gửi lại request, người dùng không thấy gì.
const App = {
  get token() { return localStorage.getItem('accessToken'); },
  get user() { try { return JSON.parse(localStorage.getItem('user') || 'null'); } catch { return null; } },
  get userId() { return this.user?.id || null; },
  hasRole(...roles) { return !!this.user && roles.includes(this.user.role); },
  lastServer: null,
  _refreshing: null,

  saveSession({ accessToken, refreshToken, user }) {
    localStorage.setItem('accessToken', accessToken);
    localStorage.setItem('refreshToken', refreshToken);
    localStorage.setItem('user', JSON.stringify(user));
  },
  clearSession() {
    ['accessToken', 'refreshToken', 'user', 'token', 'userId'].forEach((k) => localStorage.removeItem(k));
  },

  /** Đổi refresh token lấy cặp token mới. Nhiều request cùng hết hạn thì chỉ refresh một lần. */
  refresh() {
    if (!this._refreshing) {
      this._refreshing = (async () => {
        const refreshToken = localStorage.getItem('refreshToken');
        if (!refreshToken) return false;
        const res = await fetch('/api/auth/refresh', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshToken }),
        }).catch(() => null);
        if (!res || !res.ok) { this.clearSession(); return false; }
        this.saveSession(await res.json());
        return true;
      })().finally(() => { setTimeout(() => { this._refreshing = null; }, 0); });
    }
    return this._refreshing;
  },

  /** Gọi REST API qua Nginx. Ghi lại bản Booking nào đã trả lời (header X-Served-By). */
  async api(path, { method = 'GET', body, headers = {}, raw = false, retry = true } = {}) {
    const h = { ...headers };
    let payload;
    if (body instanceof Blob || body instanceof ArrayBuffer) payload = body;
    else if (body !== undefined) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    if (this.token) h.Authorization = `Bearer ${this.token}`;
    const res = await fetch(`/api${path}`, { method, headers: h, body: payload });
    this.lastServer = res.headers.get('X-Served-By');
    document.dispatchEvent(new CustomEvent('served', { detail: this.lastServer }));
    if (res.status === 401 && retry && localStorage.getItem('refreshToken') && !path.startsWith('/auth/')) {
      if (await this.refresh()) return this.api(path, { method, body, headers, raw, retry: false });
    }
    if (raw && res.ok) return res;
    const data = res.status === 204 ? null : await res.json().catch(() => null);
    if (!res.ok) {
      const err = new Error((data && data.error) || `Lỗi ${res.status}`);
      err.status = res.status;
      err.data = data;
      if (res.status === 401 && !path.startsWith('/auth/')) this.clearSession();
      throw err;
    }
    return data;
  },

  async login(email, password) {
    this.saveSession(await this.api('/auth/login', { method: 'POST', body: { email, password } }));
  },
  async register(data) {
    this.saveSession(await this.api('/auth/register', { method: 'POST', body: data }));
  },
  async logout() {
    const refreshToken = localStorage.getItem('refreshToken');
    await this.api('/auth/logout', { method: 'POST', body: { refreshToken } }).catch(() => {});
    this.clearSession();
    location.href = '/index.html';
  },

  /** Trang cần đăng nhập (và đúng vai): chưa đăng nhập → chuyển sang trang đăng nhập */
  requireLogin(...roles) {
    if (!this.user) {
      location.href = `/login.html?next=${encodeURIComponent(location.pathname + location.search)}`;
      return false;
    }
    if (roles.length && !this.hasRole(...roles)) {
      document.body.innerHTML = '<main><div class="panel"><h2>Không có quyền</h2><p class="muted">Trang này chỉ dành cho '
        + `${roles.join(' / ')}.</p><a href="/index.html">← Về trang chủ</a></div></main>`;
      return false;
    }
    return true;
  },

  /** Kết nối Socket.IO. Chỉ dùng WebSocket nên Nginx chia cho bản Booking nào cũng được. */
  socket() {
    return io({ transports: ['websocket'], auth: (cb) => cb({ token: this.token }) });
  },

  money: (n) => `${Number(n || 0).toLocaleString('vi-VN')} đ`,
  time: (d) => new Date(d).toLocaleString('vi-VN', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }),
  date: (d) => new Date(d).toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric' }),
  hm: (d) => new Date(d).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }),
  esc: (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
  /** Giá trị cho <input type="datetime-local"> theo giờ máy */
  toLocalInput(d) {
    const x = new Date(d);
    x.setMinutes(x.getMinutes() - x.getTimezoneOffset());
    return x.toISOString().slice(0, 16);
  },

  STATUS: {
    PENDING: ['Đang xử lý', 'info'], PAID: ['Đã thanh toán', 'ok'], FAILED: ['Thất bại', 'bad'],
    CANCELLING: ['Đang hủy, chờ hoàn tiền', 'warn'], CANCELLED: ['Đã hủy, đã hoàn tiền', 'muted'],
    REFUND_FAILED: ['Hoàn tiền lỗi, đang xử lý', 'bad'],
  },
  statusBadge(s) {
    const [text, cls] = this.STATUS[s] || [s, ''];
    return `<span class="badge ${cls}">${text}</span>`;
  },
  ROLES: { customer: 'Khách', staff: 'Nhân viên', admin: 'Quản trị' },

  // ---------- Icon (nét vẽ kiểu Lucide, inline SVG) ----------
  ICONS: {
    film: '<rect x="2" y="2" width="20" height="20" rx="2.2"/><path d="M7 2v20M17 2v20M2 12h20M2 7h5M2 17h5M17 17h5M17 7h5"/>',
    ticket: '<path d="M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z"/><path d="M13 5v2M13 17v2M13 11v2"/>',
    scan: '<path d="M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2"/><path d="M7 12h10"/>',
    shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
    activity: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
    logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5M21 12H9"/>',
    calendar: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
    clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
    pin: '<path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/>',
    grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/>',
    list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
    chart: '<path d="M3 3v18h18"/><path d="M18 17V9M13 17V5M8 17v-3"/>',
    clipboard: '<rect x="8" y="2" width="8" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/>',
    card: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    x: '<path d="M18 6 6 18M6 6l12 12"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
    menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
    back: '<path d="m15 18-6-6 6-6"/>',
    alert: '<circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/>',
    server: '<rect x="2" y="2" width="20" height="8" rx="2"/><rect x="2" y="14" width="20" height="8" rx="2"/><path d="M6 6h.01M6 18h.01"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5M12 15V3"/>',
    edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
    camera: '<path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/>',
    image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/>',
    lock: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    seat: '<path d="M5 11V6a3 3 0 0 1 3-3h8a3 3 0 0 1 3 3v5"/><path d="M3 11h18v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-5Z"/><path d="M6 18v3M18 18v3"/>',
    zap: '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>',
    refresh: '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>',
    eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
  },
  icon(name, cls = '') {
    return `<svg class="icon ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${this.ICONS[name] || ''}</svg>`;
  },

  // ---------- Poster: ảnh admin tải lên, hoặc poster tự sinh theo tên phim ----------
  PALETTES: [
    ['#ff7a45', '#7a1f3d', '#1b0f2e'], ['#3fb6ff', '#1f3a8a', '#0b1020'], ['#c084fc', '#7c2d92', '#150b26'],
    ['#34d399', '#0f5e55', '#071a1c'], ['#fbbf24', '#b45309', '#1f1005'], ['#f472b6', '#9d174d', '#1d0715'],
  ],
  posterGradient(m) {
    const [a, b, c] = this.PALETTES[(m.id || 0) % this.PALETTES.length];
    return `radial-gradient(120% 80% at 80% 0%, ${a}cc, transparent 55%), radial-gradient(90% 70% at 0% 100%, ${b}, transparent 70%), linear-gradient(160deg, ${b}, ${c})`;
  },
  poster(m, { small = false, cls = '' } = {}) {
    if (m.posterUrl) return `<div class="poster ${cls}"><img src="${m.posterUrl}" alt="${this.esc(m.title)}" loading="lazy"></div>`;
    return `<div class="poster gen ${small ? 'sm' : ''} ${cls}" style="--pg:${this.posterGradient(m)}">
      <span class="p-mark">CINEMADS</span>${m.genre ? `<span class="p-genre">${this.esc(m.genre)}</span>` : ''}
      <span class="p-title">${this.esc(m.title)}</span></div>`;
  },
  initials(name) {
    const parts = String(name || '?').trim().split(/\s+/);
    return ((parts.length > 1 ? parts[0][0] + parts[parts.length - 1][0] : parts[0].slice(0, 2)) || '?').toUpperCase();
  },

  /** Thanh tiêu đề: menu theo vai + bản Booking vừa trả lời */
  header() {
    const u = this.user;
    const el = document.createElement('header');
    el.className = 'top';
    const here = location.pathname === '/' ? '/index.html' : location.pathname;
    const link = (href, icon, text) => `<a href="${href}" class="${here === href ? 'active' : ''}">${this.icon(icon, 'sm')}${text}</a>`;
    el.innerHTML = `
      <button class="menu-toggle" id="menuToggle" aria-label="Menu">${this.icon('menu')}</button>
      <a class="brand" href="/index.html"><span class="logo">${this.icon('film')}</span><span>Cinema<b>DS</b></span></a>
      <nav id="mainNav">
        ${link('/index.html', 'film', 'Lịch chiếu')}
        ${u ? link('/my-tickets.html', 'ticket', 'Vé của tôi') : ''}
        ${this.hasRole('staff', 'admin') ? link('/checkin.html', 'scan', 'Soát vé') : ''}
        ${this.hasRole('admin') ? link('/admin.html', 'shield', 'Quản trị') : ''}
        ${this.hasRole('admin') ? link('/dashboard.html', 'activity', 'Vận hành') : ''}
      </nav>
      <span class="spacer"></span>
      <span class="server-chip" title="Bản Booking Server vừa trả lời request gần nhất (Nginx chia vòng)"><span class="dot"></span><span id="served">booking-?</span></span>
      ${u ? `<div class="user-menu">
          <button class="user-btn" id="userBtn"><span class="avatar">${this.esc(this.initials(u.fullName))}</span><span class="name">${this.esc(u.fullName)}</span></button>
          <div class="dropdown" id="userDrop">
            <div class="head"><b>${this.esc(u.fullName)}</b><div class="muted tiny">${this.esc(u.email)} · ${this.ROLES[u.role]}</div></div>
            <a href="/my-tickets.html">${this.icon('ticket', 'sm')}Vé của tôi</a>
            <a href="/account.html">${this.icon('user', 'sm')}Tài khoản</a>
            <button id="logout">${this.icon('logout', 'sm')}Đăng xuất</button>
          </div></div>`
    : `<a class="btn small" href="/login.html?next=${encodeURIComponent(location.pathname + location.search)}">Đăng nhập</a>`}`;
    document.body.prepend(el);
    el.querySelector('#logout')?.addEventListener('click', () => this.logout());
    el.querySelector('#menuToggle').addEventListener('click', () => el.querySelector('#mainNav').classList.toggle('open'));
    const drop = el.querySelector('#userDrop');
    el.querySelector('#userBtn')?.addEventListener('click', (e) => { e.stopPropagation(); drop.classList.toggle('open'); });
    document.addEventListener('click', () => drop?.classList.remove('open'));
    document.addEventListener('served', (e) => {
      if (e.detail) el.querySelector('#served').textContent = e.detail;
    });
  },

  msg(target, text, kind = 'info') {
    const el = typeof target === 'string' ? document.getElementById(target) : target;
    const icon = { err: 'alert', ok: 'check', info: 'alert', warn: 'alert' }[kind] || 'alert';
    if (el) el.innerHTML = text ? `<div class="msg ${kind}">${this.icon(icon, 'sm')}<div>${text}</div></div>` : '';
  },

  /** Thông báo nổi góc màn hình, tự tắt */
  toast(text, kind = 'ok') {
    let box = document.getElementById('toasts');
    if (!box) { box = document.createElement('div'); box.id = 'toasts'; document.body.append(box); }
    const t = document.createElement('div');
    t.className = `toast ${kind}`;
    t.innerHTML = text;
    box.append(t);
    setTimeout(() => t.remove(), kind === 'err' ? 6000 : 3500);
  },
};
