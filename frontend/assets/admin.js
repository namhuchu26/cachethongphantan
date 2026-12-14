// Trang quản trị (F4 danh mục, F5 đơn/hoàn tiền, F6 báo cáo, F7 cổng thanh toán).
/* global App */
(() => {
  if (!App.requireLogin('admin')) return;
  App.header();

  const $ = (sel, root = document) => root.querySelector(sel);
  const view = $('#view');
  const esc = App.esc;
  const flash = (text, kind = 'ok') => {
    if (kind === 'ok') { App.msg('flash', ''); App.toast(text); } else App.msg('flash', text, kind);
  };
  const fail = (err) => flash(esc(err.message), 'err');

  // ---------- Hộp thoại dùng chung ----------
  const dlg = $('#dlg');
  const dlgForm = $('#dlgForm');
  /** Mở hộp thoại; onSubmit trả về true (hoặc Promise) để đóng. Lỗi thì hiện trong hộp thoại. */
  function openDialog(title, bodyHtml, onSubmit, { submitText = 'Lưu', onOpen } = {}) {
    dlgForm.innerHTML = `<h3>${title}</h3>${bodyHtml}<div id="dlgMsg"></div>
      <div class="actions"><button type="button" class="secondary" id="dlgCancel">Đóng</button>
      ${onSubmit ? `<button type="submit" id="dlgOk">${submitText}</button>` : ''}</div>`;
    $('#dlgCancel').onclick = () => dlg.close();
    dlgForm.onsubmit = async (e) => {
      e.preventDefault();
      if (!onSubmit) return dlg.close();
      $('#dlgOk').disabled = true;
      try {
        if (await onSubmit(dlgForm) !== false) dlg.close();
      } catch (err) {
        App.msg('dlgMsg', esc(err.message), 'err');
      } finally {
        const ok = $('#dlgOk'); if (ok) ok.disabled = false;
      }
    };
    dlg.showModal();
    onOpen?.(dlgForm);
  }
  const val = (form, name) => form.elements[name].value.trim();

  // Danh mục dùng cho các ô chọn
  let movies = [], rooms = [];
  async function loadRefs() {
    [movies, rooms] = await Promise.all([App.api('/admin/movies'), App.api('/admin/rooms')]);
  }
  const options = (list, sel, labelFn) => list.map((x) => `<option value="${x.id}" ${String(x.id) === String(sel) ? 'selected' : ''}>${esc(labelFn(x))}</option>`).join('');
  const dayStr = (d) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);

  // ================= SUẤT CHIẾU =================
  const stFilter = { from: dayStr(new Date()), days: 14, movieId: '', roomId: '', cancelled: false };
  async function showtimesTab() {
    await loadRefs();
    view.innerHTML = `
      <div class="toolbar">
        <label>Từ ngày <input type="date" id="fFrom" value="${stFilter.from}"></label>
        <select id="fDays">${[1, 7, 14, 30, 90].map((d) => `<option value="${d}" ${d === stFilter.days ? 'selected' : ''}>${d} ngày</option>`).join('')}</select>
        <select id="fMovie"><option value="">Mọi phim</option>${options(movies, stFilter.movieId, (m) => m.title)}</select>
        <select id="fRoom"><option value="">Mọi phòng</option>${options(rooms, stFilter.roomId, (r) => r.name)}</select>
        <label class="muted"><input type="checkbox" id="fCancel" ${stFilter.cancelled ? 'checked' : ''}> Hiện suất đã hủy</label>
        <span class="spacer"></span>
        <button id="addSt">${App.icon('plus', 'sm')}Thêm suất chiếu</button>
      </div>
      <div class="table-wrap" id="stTable"><div class="empty">Đang tải…</div></div>
      <p class="muted" style="font-size:12px">Hai suất cùng phòng không được chồng giờ (kể cả ${15} phút dọn phòng) – PostgreSQL tự chặn bằng ràng buộc EXCLUDE, nên hai admin cùng xếp lịch cũng chỉ một người thành công.</p>`;
    const reload = async () => {
      Object.assign(stFilter, {
        from: $('#fFrom').value, days: Number($('#fDays').value), movieId: $('#fMovie').value,
        roomId: $('#fRoom').value, cancelled: $('#fCancel').checked,
      });
      const from = new Date(`${stFilter.from}T00:00:00`);
      const to = new Date(from.getTime() + stFilter.days * 86400000);
      const q = new URLSearchParams({ from: from.toISOString(), to: to.toISOString() });
      if (stFilter.movieId) q.set('movieId', stFilter.movieId);
      if (stFilter.roomId) q.set('roomId', stFilter.roomId);
      if (stFilter.cancelled) q.set('includeCancelled', '1');
      try {
        const list = await App.api(`/admin/showtimes?${q}`);
        $('#stTable').innerHTML = list.length ? `<table class="list"><thead><tr>
          <th>#</th><th>Giờ chiếu</th><th>Phim · phòng</th><th class="num">Thường / VIP</th>
          <th class="num">Đã bán</th><th>Trạng thái</th><th></th></tr></thead><tbody>${list.map((s) => `
          <tr><td class="faint">${s.id}</td>
          <td class="nowrap"><b>${App.hm(s.start_at)} – ${App.hm(s.end_at)}</b><div class="faint tiny">${App.time(s.start_at).split(' ').slice(1).join(' ')}</div></td>
          <td><b>${esc(s.title)}</b><div class="faint tiny">${esc(s.room)}</div></td>
          <td class="num nowrap">${App.money(s.price)}<div class="faint tiny">${App.money(s.price + s.vip_surcharge)}</div></td>
          <td class="num nowrap">${s.sold}/${s.capacity}<div style="height:4px;background:var(--panel3);border-radius:9px;margin-top:5px;overflow:hidden"><i style="display:block;height:100%;width:${s.capacity ? Math.round((s.sold / s.capacity) * 100) : 0}%;background:var(--accent)"></i></div></td>
          <td>${s.status === 'cancelled' ? '<span class="badge bad">Đã hủy</span>' : new Date(s.start_at) < new Date() ? '<span class="badge muted">Đã chiếu</span>' : '<span class="badge ok">Đang bán</span>'}</td>
          <td><div class="actions"><a class="btn small ghost" href="/seats.html?showtime=${s.id}" target="_blank" title="Xem sơ đồ ghế">${App.icon('eye', 'sm')}</a>${s.status === 'scheduled' ? `
            <button class="secondary small" data-edit="${s.id}">${App.icon('edit', 'sm')}Sửa</button>
            <button class="danger small" data-cancel="${s.id}">Hủy suất</button>` : ''}</div></td></tr>`).join('')}
          </tbody></table>` : '<div class="empty">Không có suất chiếu nào trong khoảng này.</div>';
        $('#stTable').querySelectorAll('[data-edit]').forEach((b) => { b.onclick = () => showtimeDialog(list.find((s) => s.id === Number(b.dataset.edit)), reload); });
        $('#stTable').querySelectorAll('[data-cancel]').forEach((b) => {
          b.onclick = async () => {
            const s = list.find((x) => x.id === Number(b.dataset.cancel));
            if (!confirm(`Hủy suất ${s.id} – ${s.title} lúc ${App.time(s.start_at)}?\n${s.sold} vé đã bán sẽ được hủy và hoàn tiền tự động.`)) return;
            try {
              const r = await App.api(`/admin/showtimes/${s.id}/cancel`, { method: 'POST' });
              flash(`Đã hủy suất ${s.id}. ${r.refundedBookings} đơn đang được hoàn tiền.`);
              reload();
            } catch (err) { fail(err); }
          };
        });
      } catch (err) { $('#stTable').innerHTML = `<div class="msg err">${esc(err.message)}</div>`; }
    };
    ['#fFrom', '#fDays', '#fMovie', '#fRoom', '#fCancel'].forEach((s) => { $(s).onchange = reload; });
    $('#addSt').onclick = () => showtimeDialog(null, reload);
    reload();
  }

  function showtimeDialog(s, done) {
    const start = s ? App.toLocalInput(s.start_at) : App.toLocalInput(new Date(Math.ceil(Date.now() / 3600000) * 3600000 + 3600000));
    openDialog(s ? `Sửa suất chiếu #${s.id}` : 'Thêm suất chiếu', `
      <div class="form-grid">
        <label class="field">Phim<select name="movieId" required>${options(movies.filter((m) => !m.hidden || (s && m.id === s.movie_id)), s?.movie_id, (m) => `${m.title} (${m.durationMin}′)`)}</select></label>
        <label class="field">Phòng<select name="roomId" required>${options(rooms, s?.room_id, (r) => `${r.name} (${r.seats} ghế)`)}</select></label>
        <label class="field">Giờ chiếu<input type="datetime-local" name="startAt" value="${start}" required></label>
        <label class="field">Giá ghế thường (đ)<input type="number" name="price" min="0" step="1000" value="${s?.price ?? 80000}" required></label>
        <label class="field">Phụ thu VIP (đ)<input type="number" name="vip" min="0" step="1000" value="${s?.vip_surcharge ?? 20000}" required></label>
      </div>
      ${s && s.sold ? '<p class="muted" style="font-size:13px">Suất đã bán vé: chỉ đổi được giá. Đổi giá có hiệu lực ngay trên mọi bản Booking (cache được xóa qua Redis Pub/Sub).</p>' : ''}`,
    async (f) => {
      const body = {
        movieId: Number(val(f, 'movieId')), roomId: Number(val(f, 'roomId')),
        startAt: new Date(val(f, 'startAt')).toISOString(), price: Number(val(f, 'price')), vipSurcharge: Number(val(f, 'vip')),
      };
      if (s) await App.api(`/admin/showtimes/${s.id}`, { method: 'PUT', body });
      else await App.api('/admin/showtimes', { method: 'POST', body });
      flash(s ? 'Đã lưu suất chiếu.' : 'Đã thêm suất chiếu.');
      done();
    });
  }

  // ================= PHIM =================
  async function moviesTab() {
    view.innerHTML = `<div class="toolbar"><span class="spacer"></span><button id="addMovie">${App.icon('plus', 'sm')}Thêm phim</button></div><div class="table-wrap" id="mvTable"></div>`;
    const reload = async () => {
      movies = await App.api('/admin/movies');
      $('#mvTable').innerHTML = `<table class="list"><thead><tr><th>Poster</th><th>Tên phim</th><th>Thể loại</th><th class="num">Thời lượng</th>
        <th class="num">Suất sắp tới</th><th>Hiển thị</th><th></th></tr></thead><tbody>${movies.map((m) => `
        <tr><td style="width:62px"><div style="width:46px">${App.poster(m, { small: true })}</div></td>
        <td><b>${esc(m.title)}</b><div class="muted" style="font-size:12px;max-width:380px">${esc(m.description)}</div></td>
        <td>${esc(m.genre)}</td><td class="num">${m.durationMin} phút</td><td class="num">${m.upcomingShowtimes}</td>
        <td>${m.hidden ? '<span class="badge muted">Ẩn</span>' : '<span class="badge ok">Hiện</span>'}</td>
        <td style="white-space:nowrap"><button class="secondary small" data-edit="${m.id}">Sửa</button>
          <label class="btn small secondary" style="cursor:pointer">${App.icon('image', 'sm')}Poster<input type="file" accept="image/png,image/jpeg,image/webp" data-poster="${m.id}" hidden></label></td></tr>`).join('')}
        </tbody></table>`;
      $('#mvTable').querySelectorAll('[data-edit]').forEach((b) => { b.onclick = () => movieDialog(movies.find((m) => m.id === Number(b.dataset.edit)), reload); });
      $('#mvTable').querySelectorAll('[data-poster]').forEach((inp) => {
        inp.onchange = async () => {
          const file = inp.files[0];
          if (!file) return;
          try {
            await App.api(`/admin/movies/${inp.dataset.poster}/poster`, { method: 'PUT', body: file, headers: { 'Content-Type': file.type } });
            flash('Đã cập nhật poster.');
            reload();
          } catch (err) { fail(err); }
        };
      });
    };
    $('#addMovie').onclick = () => movieDialog(null, reload);
    reload().catch(fail);
  }

  function movieDialog(m, done) {
    openDialog(m ? 'Sửa phim' : 'Thêm phim', `
      <label class="field">Tên phim<input name="title" value="${esc(m?.title || '')}" required maxlength="120"></label>
      <div class="form-grid">
        <label class="field">Thể loại<input name="genre" value="${esc(m?.genre || '')}" required maxlength="60"></label>
        <label class="field">Thời lượng (phút)<input type="number" name="duration" min="1" max="600" value="${m?.durationMin || 120}" required></label>
      </div>
      <label class="field">Mô tả<textarea name="description" maxlength="2000">${esc(m?.description || '')}</textarea></label>
      ${m ? `<label class="muted"><input type="checkbox" name="hidden" ${m.hidden ? 'checked' : ''}> Ẩn phim khỏi trang khách</label>` : ''}`,
    async (f) => {
      const body = {
        title: val(f, 'title'), genre: val(f, 'genre'), durationMin: Number(val(f, 'duration')),
        description: val(f, 'description'), hidden: m ? f.elements.hidden.checked : false,
      };
      if (m) await App.api(`/admin/movies/${m.id}`, { method: 'PUT', body });
      else await App.api('/admin/movies', { method: 'POST', body });
      flash('Đã lưu phim.');
      done();
    });
  }

  // ================= PHÒNG CHIẾU =================
  async function roomsTab() {
    view.innerHTML = `<div class="toolbar"><span class="spacer"></span><button id="addRoom">${App.icon('plus', 'sm')}Thêm phòng</button></div><div class="table-wrap" id="rmTable"></div>`;
    const reload = async () => {
      rooms = await App.api('/admin/rooms');
      $('#rmTable').innerHTML = `<table class="list"><thead><tr><th>#</th><th>Tên phòng</th><th class="num">Lưới</th>
        <th class="num">Ghế bán được</th><th class="num">VIP</th><th class="num">Hỏng</th><th></th></tr></thead><tbody>${rooms.map((r) => `
        <tr><td>${r.id}</td><td><b>${esc(r.name)}</b></td><td class="num">${r.rows} × ${r.cols}</td><td class="num">${r.seats}</td>
        <td class="num">${r.vip}</td><td class="num">${r.broken}</td>
        <td><button class="secondary small" data-edit="${r.id}">${r.has_tickets ? 'Xem / đổi tên' : 'Sửa sơ đồ'}</button></td></tr>`).join('')}
        </tbody></table>`;
      $('#rmTable').querySelectorAll('[data-edit]').forEach((b) => {
        b.onclick = async () => { try { roomDialog(await App.api(`/admin/rooms/${b.dataset.edit}`), reload); } catch (err) { fail(err); } };
      });
    };
    $('#addRoom').onclick = () => roomDialog(null, reload);
    reload().catch(fail);
  }

  // Sơ đồ: S thường, V VIP, X hỏng, . lối đi. Bấm vào ô để đổi loại.
  const CYCLE = { S: 'V', V: 'X', X: '.', '.': 'S' };
  function roomDialog(room, done) {
    let grid = room ? room.layout.map((r) => [...r]) : Array.from({ length: 8 }, () => Array(10).fill('S'));
    const locked = room?.hasTickets;
    openDialog(room ? `Phòng: ${esc(room.name)}` : 'Thêm phòng chiếu', `
      <label class="field">Tên phòng<input name="name" value="${esc(room?.name || '')}" required maxlength="60"></label>
      ${locked ? '<div class="msg info">Phòng đã có vé được bán nên không sửa sơ đồ được (vé trỏ tới mã ghế cũ). Chỉ đổi được tên.</div>' : `
      <div class="row" style="margin-bottom:10px">
        <label>Số hàng <input type="number" id="gRows" min="1" max="26" value="${grid.length}" style="width:70px"></label>
        <label>Số cột <input type="number" id="gCols" min="1" max="40" value="${grid[0].length}" style="width:70px"></label>
        <span class="muted" style="font-size:12px">Bấm ô để đổi: <b>thường → VIP → hỏng → lối đi</b>. Bấm nhãn hàng để đổi cả hàng.</span>
      </div>`}
      <div class="layout-editor" id="editor"></div>
      <div class="muted" style="font-size:12px;margin-top:6px" id="gStats"></div>`,
    async (f) => {
      const body = { name: val(f, 'name') };
      if (!locked) body.layout = grid.map((r) => r.join(''));
      if (room) await App.api(`/admin/rooms/${room.id}`, { method: 'PUT', body });
      else await App.api('/admin/rooms', { method: 'POST', body });
      flash('Đã lưu phòng chiếu.');
      done();
    }, {
      onOpen: () => {
        const draw = () => {
          const ed = $('#editor');
          ed.style.gridTemplateColumns = `18px repeat(${grid[0].length}, 24px)`;
          ed.innerHTML = grid.map((row, r) => `<span class="rl" data-row="${r}">${String.fromCharCode(65 + r)}</span>${row.map((c, ci) =>
            `<button type="button" class="cell ${c === '.' ? 'dot' : c}" data-r="${r}" data-c="${ci}">${c === '.' ? '' : ci + 1}</button>`).join('')}`).join('');
          const all = grid.flat();
          $('#gStats').textContent = `${all.filter((c) => c === 'S').length} ghế thường · ${all.filter((c) => c === 'V').length} VIP · ${all.filter((c) => c === 'X').length} hỏng · ${all.filter((c) => c === '.').length} ô lối đi`;
          if (locked) return;
          ed.querySelectorAll('.cell').forEach((b) => { b.onclick = () => { grid[b.dataset.r][b.dataset.c] = CYCLE[grid[b.dataset.r][b.dataset.c]]; draw(); }; });
          ed.querySelectorAll('.rl').forEach((l) => {
            l.style.cursor = 'pointer';
            l.onclick = () => { const r = Number(l.dataset.row); const next = CYCLE[grid[r][0]]; grid[r] = grid[r].map(() => next); draw(); };
          });
        };
        const resize = () => {
          const R = Math.min(26, Math.max(1, Number($('#gRows').value) || 1));
          const C = Math.min(40, Math.max(1, Number($('#gCols').value) || 1));
          grid = Array.from({ length: R }, (_, r) => Array.from({ length: C }, (_, c) => grid[r]?.[c] ?? 'S'));
          draw();
        };
        if (!locked) { $('#gRows').oninput = resize; $('#gCols').oninput = resize; }
        draw();
      },
    });
  }

  // ================= ĐƠN HÀNG =================
  const bkFilter = { q: '', status: '', page: 1 };
  async function bookingsTab() {
    view.innerHTML = `
      <div class="toolbar">
        <input id="bQ" placeholder="Tìm theo mã đặt vé, email, tên khách…" value="${esc(bkFilter.q)}" style="min-width:280px">
        <select id="bStatus"><option value="">Mọi trạng thái</option>${Object.entries(App.STATUS).map(([k, [t]]) => `<option value="${k}" ${k === bkFilter.status ? 'selected' : ''}>${t}</option>`).join('')}</select>
        <button class="secondary" id="bGo">Tìm</button>
      </div>
      <div class="table-wrap" id="bkTable"></div><div class="pager" id="bkPager"></div>`;
    const reload = async () => {
      const q = new URLSearchParams({ q: bkFilter.q, status: bkFilter.status, page: bkFilter.page });
      const { total, items } = await App.api(`/admin/bookings?${q}`);
      $('#bkTable').innerHTML = items.length ? `<table class="list"><thead><tr><th>Đặt lúc</th><th>Khách</th><th>Phim / suất</th>
        <th class="num">Ghế</th><th class="num">Tiền</th><th>Mã</th><th>Trạng thái</th><th></th></tr></thead><tbody>${items.map((b) => `
        <tr><td>${App.time(b.created_at)}</td><td>${esc(b.full_name)}<div class="muted" style="font-size:12px">${esc(b.email)}</div></td>
        <td>${esc(b.title)}<div class="muted" style="font-size:12px">${App.time(b.start_at)} · ${esc(b.room)}</div></td>
        <td class="num">${b.seat_count}</td><td class="num">${App.money(b.total)}</td><td>${b.code || '–'}</td>
        <td>${App.statusBadge(b.status)}${b.refund_error ? `<div class="muted" style="font-size:12px">${esc(b.refund_error)}</div>` : ''}${b.error ? `<div class="muted" style="font-size:12px">${esc(b.error)}</div>` : ''}</td>
        <td style="white-space:nowrap"><button class="secondary small" data-view="${b.id}">Chi tiết</button>
          ${b.status === 'PAID' ? `<button class="danger small" data-cancel="${b.id}">Hủy + hoàn tiền</button>` : ''}
          ${b.status === 'REFUND_FAILED' ? `<button class="small" data-retry="${b.id}">Thử hoàn tiền lại</button>` : ''}</td></tr>`).join('')}
        </tbody></table>` : '<div class="empty">Không có đơn nào.</div>';
      const pages = Math.max(1, Math.ceil(total / 30));
      $('#bkPager').innerHTML = `${total} đơn · <button class="secondary small" ${bkFilter.page <= 1 ? 'disabled' : ''} id="pPrev">‹</button> ${bkFilter.page}/${pages} <button class="secondary small" ${bkFilter.page >= pages ? 'disabled' : ''} id="pNext">›</button>`;
      $('#pPrev').onclick = () => { bkFilter.page--; reload(); };
      $('#pNext').onclick = () => { bkFilter.page++; reload(); };
      $('#bkTable').querySelectorAll('[data-view]').forEach((b) => { b.onclick = () => bookingDetail(b.dataset.view); });
      $('#bkTable').querySelectorAll('[data-cancel]').forEach((b) => {
        b.onclick = async () => {
          const reason = prompt('Lý do hủy (khách sẽ thấy):', 'Quản trị viên hủy theo yêu cầu khách');
          if (reason === null) return;
          try { await App.api(`/admin/bookings/${b.dataset.cancel}/cancel`, { method: 'POST', body: { reason } }); flash('Đã gửi yêu cầu hủy, đang hoàn tiền.'); setTimeout(reload, 1500); } catch (err) { fail(err); }
        };
      });
      $('#bkTable').querySelectorAll('[data-retry]').forEach((b) => {
        b.onclick = async () => { try { await App.api(`/admin/bookings/${b.dataset.retry}/retry-refund`, { method: 'POST' }); flash('Đã gửi lại yêu cầu hoàn tiền.'); setTimeout(reload, 1500); } catch (err) { fail(err); } };
      });
    };
    const go = () => { bkFilter.q = $('#bQ').value.trim(); bkFilter.status = $('#bStatus').value; bkFilter.page = 1; reload().catch(fail); };
    $('#bGo').onclick = go;
    $('#bQ').onkeydown = (e) => { if (e.key === 'Enter') go(); };
    $('#bStatus').onchange = go;
    reload().catch(fail);
  }

  async function bookingDetail(id) {
    try {
      const b = await App.api(`/admin/bookings/${id}`);
      openDialog(`Đơn ${b.id.slice(0, 8)}`, `
        <div class="summary">
          <div class="line"><span>Khách</span><span>${esc(b.customer.fullName)} · ${esc(b.customer.email)}</span></div>
          <div class="line"><span>Phim / suất</span><span>${esc(b.movie)} · ${App.time(b.startAt)} · ${esc(b.room)}</span></div>
          <div class="line"><span>Trạng thái</span><span>${App.statusBadge(b.status)}</span></div>
          <div class="line"><span>Tổng tiền</span><b>${App.money(b.total)}</b></div>
          <div class="line"><span>Mã đặt vé</span><span>${b.code || '–'}</span></div>
          <div class="line"><span>Bản Booking nhận đơn</span><span>${esc(b.servedBy || '–')}</span></div>
          ${b.error ? `<div class="line"><span>Lỗi</span><span>${esc(b.error)}</span></div>` : ''}
          ${b.refund ? `<div class="line"><span>Hoàn tiền</span><span>${esc(b.refund.status)} ${b.refund.gateway_ref ? `(${esc(b.refund.gateway_ref)})` : ''} ${esc(b.refund.error || '')}</span></div>` : ''}
        </div>
        <table class="list"><thead><tr><th>Ghế</th><th class="num">Giá</th><th>Vé</th><th>Soát vé</th></tr></thead><tbody>
        ${b.tickets.map((t) => `<tr><td>${esc(t.seat)}</td><td class="num">${App.money(t.price)}</td><td>${t.status === 'VALID' ? 'Hiệu lực' : 'Đã hủy'}</td>
          <td>${t.checkedInAt ? App.time(t.checkedInAt) : '–'}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">Chưa có vé (đơn chưa thanh toán xong)</td></tr>'}
        </tbody></table>`, null);
    } catch (err) { fail(err); }
  }

  // ================= NGƯỜI DÙNG =================
  const usFilter = { q: '', role: '', page: 1 };
  async function usersTab() {
    view.innerHTML = `
      <div class="toolbar">
        <input id="uQ" placeholder="Tìm theo email, tên, số điện thoại…" value="${esc(usFilter.q)}" style="min-width:260px">
        <select id="uRole"><option value="">Mọi vai</option>${Object.entries(App.ROLES).map(([k, t]) => `<option value="${k}" ${k === usFilter.role ? 'selected' : ''}>${t}</option>`).join('')}</select>
        <button class="secondary" id="uGo">Tìm</button>
      </div>
      <p class="muted" style="font-size:12px">Đổi vai hoặc khóa tài khoản sẽ thu hồi mọi phiên đăng nhập của người đó <b>ngay lập tức trên mọi bản Booking</b> (mốc thu hồi lưu trên Redis).</p>
      <div class="table-wrap" id="usTable"></div><div class="pager" id="usPager"></div>`;
    const reload = async () => {
      const q = new URLSearchParams({ q: usFilter.q, role: usFilter.role, page: usFilter.page });
      const { total, items } = await App.api(`/admin/users?${q}`);
      $('#usTable').innerHTML = `<table class="list"><thead><tr><th>Họ tên</th><th>Email</th><th>Điện thoại</th><th class="num">Đơn đã mua</th>
        <th>Vai</th><th>Trạng thái</th><th>Tạo ngày</th><th></th></tr></thead><tbody>${items.map((u) => `
        <tr><td>${esc(u.fullName)}</td><td>${esc(u.email)}</td><td>${esc(u.phone || '–')}</td><td class="num">${u.paidBookings}</td>
        <td><select data-role="${u.id}" ${u.id === App.userId ? 'disabled' : ''}>${Object.entries(App.ROLES).map(([k, t]) => `<option value="${k}" ${k === u.role ? 'selected' : ''}>${t}</option>`).join('')}</select></td>
        <td>${u.disabled ? '<span class="badge bad">Đã khóa</span>' : '<span class="badge ok">Hoạt động</span>'}</td>
        <td>${App.date(u.createdAt)}</td>
        <td style="white-space:nowrap">${u.id === App.userId ? '<span class="muted">(bạn)</span>' : `
          <button class="secondary small" data-toggle="${u.id}" data-disabled="${u.disabled}">${u.disabled ? 'Mở khóa' : 'Khóa'}</button>
          <button class="secondary small" data-reset="${u.id}" data-email="${esc(u.email)}">Đặt lại mật khẩu</button>`}</td></tr>`).join('')}
        </tbody></table>`;
      const pages = Math.max(1, Math.ceil(total / 30));
      $('#usPager').innerHTML = `${total} người dùng · <button class="secondary small" ${usFilter.page <= 1 ? 'disabled' : ''} id="uPrev">‹</button> ${usFilter.page}/${pages} <button class="secondary small" ${usFilter.page >= pages ? 'disabled' : ''} id="uNext">›</button>`;
      $('#uPrev').onclick = () => { usFilter.page--; reload(); };
      $('#uNext').onclick = () => { usFilter.page++; reload(); };
      $('#usTable').querySelectorAll('[data-role]').forEach((s) => {
        s.onchange = async () => { try { await App.api(`/admin/users/${s.dataset.role}`, { method: 'PUT', body: { role: s.value } }); flash('Đã đổi vai.'); } catch (err) { fail(err); reload(); } };
      });
      $('#usTable').querySelectorAll('[data-toggle]').forEach((b) => {
        b.onclick = async () => {
          const disabled = b.dataset.disabled !== 'true';
          try { await App.api(`/admin/users/${b.dataset.toggle}`, { method: 'PUT', body: { disabled } }); flash(disabled ? 'Đã khóa tài khoản.' : 'Đã mở khóa.'); reload(); } catch (err) { fail(err); }
        };
      });
      $('#usTable').querySelectorAll('[data-reset]').forEach((b) => {
        b.onclick = () => openDialog(`Đặt lại mật khẩu: ${esc(b.dataset.email)}`,
          '<label class="field">Mật khẩu mới (6–72 ký tự)<input name="pw" type="text" minlength="6" maxlength="72" required></label>',
          async (f) => { await App.api(`/admin/users/${b.dataset.reset}/reset-password`, { method: 'POST', body: { newPassword: val(f, 'pw') } }); flash('Đã đặt lại mật khẩu, người dùng bị đăng xuất khỏi mọi thiết bị.'); });
      });
    };
    const go = () => { usFilter.q = $('#uQ').value.trim(); usFilter.role = $('#uRole').value; usFilter.page = 1; reload().catch(fail); };
    $('#uGo').onclick = go;
    $('#uQ').onkeydown = (e) => { if (e.key === 'Enter') go(); };
    $('#uRole').onchange = go;
    reload().catch(fail);
  }

  // ================= BÁO CÁO =================
  async function reportsTab() {
    const today = new Date();
    view.innerHTML = `
      <div class="toolbar">
        <label>Từ <input type="date" id="rFrom" value="${dayStr(new Date(today.getTime() - 13 * 86400000))}"></label>
        <label>Đến <input type="date" id="rTo" value="${dayStr(new Date(today.getTime() + 7 * 86400000))}"></label>
        <button class="secondary" id="rGo">Xem</button><span class="spacer"></span>
        <button class="secondary" id="rCsv">${App.icon('download', 'sm')}Xuất CSV</button>
      </div>
      <div id="rBody"><div class="empty">Đang tải…</div></div>`;
    const qs = () => new URLSearchParams({ from: $('#rFrom').value, to: $('#rTo').value });
    const reload = async () => {
      const r = await App.api(`/admin/reports?${qs()}`);
      const max = Math.max(1, ...r.byDay.map((d) => Number(d.gross)));
      const W = 760, H = 200, bw = W / r.byDay.length;
      const bars = r.byDay.map((d, i) => {
        const g = (Number(d.gross) / max) * (H - 30), rf = (Number(d.refunded) / max) * (H - 30);
        return `<g><title>${App.date(d.day)}: thu ${App.money(d.gross)}, hoàn ${App.money(d.refunded)}</title>
          <rect x="${i * bw + bw * 0.15}" y="${H - 20 - g}" width="${bw * 0.7}" height="${g}" fill="#f5a524" rx="2"></rect>
          ${rf ? `<rect x="${i * bw + bw * 0.15}" y="${H - 20 - rf}" width="${bw * 0.7}" height="${rf}" fill="#d9534f" opacity=".85" rx="2"></rect>` : ''}
          ${r.byDay.length <= 31 && (i % Math.ceil(r.byDay.length / 15) === 0) ? `<text x="${i * bw + bw / 2}" y="${H - 4}" fill="#9aa3b5" font-size="10" text-anchor="middle">${d.day.slice(8, 10)}/${d.day.slice(5, 7)}</text>` : ''}</g>`;
      }).join('');
      $('#rBody').innerHTML = `
        <div class="kpis">
          <div class="card"><div class="label">Doanh thu gộp</div><div class="big">${App.money(r.totals.gross)}</div></div>
          <div class="card"><div class="label">Đã hoàn tiền</div><div class="big">${App.money(r.totals.refunded)}</div><div class="muted">${r.totals.refunds} lượt</div></div>
          <div class="card"><div class="label">Doanh thu thuần</div><div class="big" style="color:var(--mine)">${App.money(r.totals.net)}</div></div>
          <div class="card"><div class="label">Vé bán ra</div><div class="big">${r.totals.tickets}</div></div>
        </div>
        <div class="panel"><div class="panel-title"><h3>Doanh thu theo ngày</h3><span class="legend" style="margin:0"><span><i style="background:#f5a524"></i>Thu vào</span><span><i style="background:#e5484d"></i>Hoàn tiền</span></span></div>
        <svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${bars}<line x1="0" x2="${W}" y1="${H - 20}" y2="${H - 20}" stroke="#262c3c"></line></svg></div>
        <h3 style="margin-top:22px">Theo phim</h3>
        <div class="table-wrap"><table class="list"><thead><tr><th>Phim</th><th class="num">Vé còn hiệu lực</th><th class="num">Vé đã hủy</th><th class="num">Doanh thu</th></tr></thead><tbody>
          ${r.byMovie.map((m) => `<tr><td>${esc(m.title)}</td><td class="num">${m.tickets}</td><td class="num">${m.cancelled}</td><td class="num">${App.money(m.revenue)}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">Chưa có dữ liệu</td></tr>'}
        </tbody></table></div>
        <h3 style="margin-top:16px">Theo suất chiếu</h3>
        <div class="table-wrap"><table class="list"><thead><tr><th>Giờ chiếu</th><th>Phim</th><th>Phòng</th><th class="num">Đã bán</th><th class="num">Lấp đầy</th><th class="num">Đã soát</th><th class="num">Doanh thu</th></tr></thead><tbody>
          ${r.byShowtime.map((s) => `<tr><td>${App.time(s.start_at)}${s.status === 'cancelled' ? ' <span class="badge bad">hủy</span>' : ''}</td><td>${esc(s.title)}</td><td>${esc(s.room)}</td>
            <td class="num">${s.sold}/${s.capacity}</td><td class="num">${(s.occupancy * 100).toFixed(0)}%</td><td class="num">${s.checked_in}</td><td class="num">${App.money(s.revenue)}</td></tr>`).join('') || '<tr><td colspan="7" class="muted">Không có suất chiếu</td></tr>'}
        </tbody></table></div>`;
    };
    $('#rGo').onclick = () => reload().catch(fail);
    $('#rCsv').onclick = async () => {
      try {
        const res = await App.api(`/admin/reports/export.csv?${qs()}`, { raw: true });
        const url = URL.createObjectURL(await res.blob());
        const a = Object.assign(document.createElement('a'), { href: url, download: `doanh-thu-${$('#rFrom').value}-${$('#rTo').value}.csv` });
        a.click();
        URL.revokeObjectURL(url);
      } catch (err) { fail(err); }
    };
    reload().catch(fail);
  }

  // ================= NHẬT KÝ =================
  async function auditTab() {
    const rows = await App.api('/admin/audit');
    view.innerHTML = rows.length ? `<div class="table-wrap"><table class="list"><thead><tr><th>Lúc</th><th>Người làm</th><th>Thao tác</th><th>Đối tượng</th><th>Chi tiết</th></tr></thead><tbody>
      ${rows.map((a) => `<tr><td style="white-space:nowrap">${App.time(a.created_at)}</td><td>${esc(a.actor_email || '–')}</td><td><code>${esc(a.action)}</code></td>
        <td>${esc(a.entity)} ${esc(a.entity_id || '')}</td><td><code style="font-size:11px;word-break:break-all">${esc(JSON.stringify(a.detail))}</code></td></tr>`).join('')}
      </tbody></table></div>` : '<div class="empty">Chưa có thao tác nào.</div>';
  }

  // ================= CỔNG THANH TOÁN (F7) =================
  const MODES = {
    auto: 'Tự động: thành công, trừ khi rơi vào tỉ lệ từ chối / treo bên dưới', success: 'Luôn thành công: mọi lệnh trừ tiền và hoàn tiền đều thành công', decline: 'Luôn từ chối thẻ: đơn mới sẽ thất bại, ghế được nhả',
    hang: 'Treo: trừ tiền xong nhưng không trả lời – Worker quá thời gian chờ, hỏi lại cổng rồi mới chốt (D14)', refund_fail: 'Hoàn tiền lỗi: thanh toán bình thường, nhưng mọi lệnh hoàn tiền bị từ chối',
  };
  async function gatewayTab() {
    const [c, tx] = await Promise.all([App.api('/admin/gateway'), App.api('/admin/gateway/transactions')]);
    view.innerHTML = `
      <form id="gwForm" class="panel"><div class="panel-title"><h3>Chế độ</h3></div>
        <div class="mode-list">${Object.entries(MODES).map(([k, t]) => { const [h, d] = t.split(': '); return `<label><input type="radio" name="mode" value="${k}" ${c.mode === k ? 'checked' : ''}><div><b>${h}</b>${d ? `<span>${d}</span>` : ''}</div></label>`; }).join('')}</div>
        <div class="form-grid" style="margin-top:12px">
          <label class="field">Độ trễ mỗi lệnh (ms)<input type="number" name="delayMs" min="0" max="20000" value="${c.delayMs}"></label>
          <label class="field">Thời gian treo (ms)<input type="number" name="hangMs" min="1000" max="120000" value="${c.hangMs}"></label>
          <label class="field">Tỉ lệ từ chối (0–1, chế độ tự động)<input type="number" name="declineRate" min="0" max="1" step="0.05" value="${c.declineRate}"></label>
          <label class="field">Tỉ lệ treo (0–1, chế độ tự động)<input type="number" name="hangRate" min="0" max="1" step="0.05" value="${c.hangRate}"></label>
        </div>
        <button>Lưu cấu hình</button>
      </form>
      <h3 style="margin-top:4px">100 giao dịch gần nhất ở cổng</h3>
      <div class="table-wrap"><table class="list"><thead><tr><th>Lúc</th><th>Loại</th><th>Idempotency key</th><th class="num">Số tiền</th><th>Kết quả</th></tr></thead><tbody>
        ${tx.map((t) => `<tr><td>${App.time(t.createdAt)}</td><td>${t.type === 'charge' ? 'Trừ tiền' : 'Hoàn tiền'}</td><td><code>${esc(t.idempotencyKey)}</code></td>
          <td class="num">${App.money(t.amount)}</td><td>${t.status === 'succeeded' ? '<span class="badge ok">thành công</span>' : `<span class="badge bad">${esc(t.status)}</span>`}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">Chưa có giao dịch</td></tr>'}
      </tbody></table></div>`;
    $('#gwForm').onsubmit = async (e) => {
      e.preventDefault();
      const f = e.target;
      try {
        await App.api('/admin/gateway', { method: 'PUT', body: {
          mode: f.elements.mode.value, delayMs: Number(f.elements.delayMs.value), hangMs: Number(f.elements.hangMs.value),
          declineRate: Number(f.elements.declineRate.value), hangRate: Number(f.elements.hangRate.value),
        } });
        flash('Đã lưu cấu hình cổng thanh toán.');
      } catch (err) { fail(err); }
    };
  }

  // ---------- Chuyển tab ----------
  const TABS = { showtimes: showtimesTab, movies: moviesTab, rooms: roomsTab, bookings: bookingsTab, users: usersTab, reports: reportsTab, audit: auditTab, gateway: gatewayTab };
  const META = {
    showtimes: ['calendar', 'Suất chiếu', 'Xếp lịch chiếu, đổi giá, hủy suất (vé đã bán tự hoàn tiền).'],
    movies: ['film', 'Phim', 'Danh sách phim, poster, ẩn/hiện trên trang khách.'],
    rooms: ['grid', 'Phòng chiếu', 'Sơ đồ ghế từng phòng: ghế thường, VIP, ghế hỏng, lối đi.'],
    bookings: ['list', 'Đơn hàng', 'Tra cứu đơn, hủy vé cho khách, xử lý hoàn tiền lỗi.'],
    users: ['users', 'Người dùng', 'Đổi vai, khóa tài khoản, đặt lại mật khẩu.'],
    reports: ['chart', 'Báo cáo', 'Doanh thu theo ngày, theo phim, theo suất chiếu.'],
    audit: ['clipboard', 'Nhật ký', 'Ai đã thay đổi gì, lúc nào.'],
    gateway: ['card', 'Cổng thanh toán', 'Cổng thanh toán giả lập (vai ngân hàng). Mọi lệnh có idempotency key: gửi lại cùng key không trừ tiền hai lần.'],
  };
  document.getElementById('side').innerHTML = [['Vận hành rạp', ['showtimes', 'movies', 'rooms']], ['Kinh doanh', ['bookings', 'users', 'reports']], ['Hệ thống', ['audit', 'gateway']]]
    .map(([g, tabs]) => `<div class="group">${g}</div>${tabs.map((t) => `<button data-tab="${t}">${App.icon(META[t][0])}${META[t][1]}</button>`).join('')}`).join('')
    + `<div class="group">Khác</div><button onclick="location.href='/dashboard.html'">${App.icon('activity')}Vận hành hệ thống</button>`;
  function show(tab) {
    if (!TABS[tab]) tab = 'showtimes';
    document.querySelectorAll('#side button[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    document.getElementById('pageTitle').textContent = META[tab][1];
    document.getElementById('pageDesc').textContent = META[tab][2];
    App.msg('flash', '');
    view.innerHTML = '<div class="skeleton" style="height:260px"></div>';
    history.replaceState(null, '', `#${tab}`);
    TABS[tab]().catch((err) => { view.innerHTML = `<div class="msg err">${esc(err.message)}</div>`; });
  }
  document.querySelectorAll('#side button[data-tab]').forEach((b) => { b.onclick = () => show(b.dataset.tab); });
  show(location.hash.slice(1));
})();
