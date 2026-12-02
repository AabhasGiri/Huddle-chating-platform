(() => {
  const $ = (id) => document.getElementById(id);
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} },
    del(k) { try { localStorage.removeItem(k); } catch (e) {} },
  };

  const el = {
    auth: $('auth'), app: $('app'), tabLogin: $('tab-login'), tabRegister: $('tab-register'),
    authForm: $('auth-form'), authUser: $('auth-user'), authPass: $('auth-pass'), authHint: $('auth-hint'),
    authSubmit: $('auth-submit'), authError: $('auth-error'),
    sidebar: $('sidebar'), openSide: $('open-side'), closeSide: $('close-side'),
    newRoomForm: $('new-room-form'), newRoomName: $('new-room-name'), newRoomPass: $('new-room-pass'),
    roomList: $('room-list'), meName: $('me-name'), openAdmin: $('open-admin'), logout: $('logout'),
    roomTitle: $('room-title'), memberLine: $('member-line'), openPeople: $('open-people'), copyLink: $('copy-link'),
    messages: $('messages'), typing: $('typing'), sendForm: $('send-form'), msgInput: $('msg-input'),
    attach: $('attach-btn'), fileInput: $('file-input'),
    dlgPeople: $('dlg-people'), peopleTitle: $('people-title'), peopleList: $('people-list'),
    modSection: $('mod-section'), banList: $('ban-list'), deleteRoom: $('delete-room'),
    dlgPassword: $('dlg-password'), passwordForm: $('password-form'), passwordTitle: $('password-title'),
    passwordInput: $('password-input'), passwordError: $('password-error'),
    dlgAdmin: $('dlg-admin'), adminSearch: $('admin-search'), adminList: $('admin-list'),
    toast: $('toast'),
  };

  const state = { token: null, user: null, socket: null, room: null, rooms: [], users: [], typing: new Set(), mode: 'login', pendingRoom: null };

  // ---------- helpers ----------
  function toast(text) {
    el.toast.textContent = text;
    el.toast.classList.remove('hidden');
    clearTimeout(toast.t);
    toast.t = setTimeout(() => el.toast.classList.add('hidden'), 3200);
  }
  const fmtTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  function node(tag, className, text) {
    const n = document.createElement(tag);
    if (className) n.className = className;
    if (text !== undefined) n.textContent = text;
    return n;
  }
  function miniBtn(label, onClick, warn) {
    const b = node('button', 'mini' + (warn ? ' warn' : ''), label);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  }
  document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));

  // ---------- sign in / create account ----------
  function setMode(mode) {
    state.mode = mode;
    const reg = mode === 'register';
    el.tabLogin.setAttribute('aria-pressed', String(!reg));
    el.tabRegister.setAttribute('aria-pressed', String(reg));
    el.authSubmit.textContent = reg ? 'Create account' : 'Log in';
    el.authPass.autocomplete = reg ? 'new-password' : 'current-password';
    el.authHint.textContent = reg ? 'Username: 3-20 letters, numbers, dot, dash or underscore. Password: at least 8 characters.' : '';
    el.authError.textContent = '';
  }
  el.tabLogin.addEventListener('click', () => setMode('login'));
  el.tabRegister.addEventListener('click', () => setMode('register'));

  el.authForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    el.authError.textContent = '';
    el.authSubmit.disabled = true;
    try {
      const res = await fetch('/api/' + (state.mode === 'register' ? 'register' : 'login'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: el.authUser.value.trim(), password: el.authPass.value }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Something went wrong. Try again.');
      el.authPass.value = '';
      startSession(data.token, data.user);
    } catch (err) {
      el.authError.textContent = err.message;
    } finally {
      el.authSubmit.disabled = false;
    }
  });

  function showAuth(message) {
    if (state.socket) { state.socket.disconnect(); state.socket = null; }
    state.room = null;
    el.app.classList.add('hidden');
    el.auth.classList.remove('hidden');
    el.authError.textContent = message || '';
  }

  function logout(message) {
    store.del('huddle-token');
    state.token = null;
    state.user = null;
    showAuth(message);
  }
  el.logout.addEventListener('click', () => logout());

  function startSession(token, user) {
    state.token = token;
    state.user = user;
    store.set('huddle-token', token);
    el.auth.classList.add('hidden');
    el.app.classList.remove('hidden');
    el.meName.textContent = user.username;
    el.openAdmin.classList.toggle('hidden', user.role !== 'admin');
    connect();
  }

  // ---------- socket ----------
  function connect() {
    if (state.socket) state.socket.disconnect();
    const socket = io({ auth: { token: state.token } });
    state.socket = socket;

    socket.on('connect', () => {
      const params = new URLSearchParams(location.search);
      const target = state.room ? state.room.name : (params.get('room') || 'lobby');
      joinRoom(target);
    });
    socket.on('connect_error', (err) => {
      if (err.message === 'unauthorized') logout('Your session ended. Log in again.');
    });
    socket.on('disconnect', () => { if (state.token) toast('Connection lost. Reconnecting…'); });
    socket.on('rooms', (list) => { state.rooms = list; renderRooms(); });
    socket.on('message', addMessage);
    socket.on('system', (m) => addMessage({ type: 'system', text: m.text }));
    socket.on('message_deleted', (id) => {
      const n = el.messages.querySelector('.msg[data-id="' + id + '"]');
      if (n) n.remove();
    });
    socket.on('users', (users) => { state.users = users; renderMembers(); });
    socket.on('typing', ({ user, typing }) => {
      typing ? state.typing.add(user) : state.typing.delete(user);
      renderTyping();
    });
    socket.on('notice', toast);
    socket.on('removed', (d) => {
      toast(d.banned ? 'You were banned from #' + d.room + '.' : 'You were removed from #' + d.room + '.');
      state.room = null;
      el.dlgPeople.close();
      joinRoom('lobby');
    });
    socket.on('room_deleted', (d) => {
      toast('#' + d.room + ' was deleted.');
      state.room = null;
      el.dlgPeople.close();
      joinRoom('lobby');
    });
    socket.on('suspended', () => logout('This account is suspended.'));
  }

  function joinRoom(name, password) {
    state.socket.emit('join', { room: name, password }, (res) => {
      if (!res.ok) {
        if (res.needPassword) { askPassword(name, res.error); return; }
        toast(res.error || 'Could not join that room.');
        if (!state.room && name !== 'lobby') joinRoom('lobby');
        return;
      }
      if (el.dlgPassword.open) el.dlgPassword.close();
      state.room = res.room;
      state.users = res.users;
      state.typing.clear();
      el.roomTitle.textContent = (res.room.locked ? '🔒 ' : '# ') + res.room.name;
      el.messages.innerHTML = '';
      res.history.forEach(addMessage);
      el.messages.scrollTop = el.messages.scrollHeight;
      renderMembers();
      renderRooms();
      renderTyping();
      history.replaceState(null, '', '?room=' + encodeURIComponent(res.room.name));
      el.sidebar.classList.remove('open');
      el.msgInput.focus();
    });
  }

  function askPassword(name, error) {
    state.pendingRoom = name;
    el.passwordTitle.textContent = 'Private room: ' + name;
    el.passwordError.textContent = error || '';
    el.passwordInput.value = '';
    if (!el.dlgPassword.open) el.dlgPassword.showModal();
    el.passwordInput.focus();
  }
  el.passwordForm.addEventListener('submit', (e) => {
    e.preventDefault();
    joinRoom(state.pendingRoom, el.passwordInput.value);
  });

  // ---------- rooms ----------
  function renderRooms() {
    el.roomList.innerHTML = '';
    state.rooms.forEach((r) => {
      const li = document.createElement('li');
      const b = node('button');
      b.type = 'button';
      if (state.room && r.name === state.room.name) b.setAttribute('aria-current', 'true');
      b.append(node('span', 'rname', (r.locked ? '🔒 ' : '# ') + r.name), node('span', 'count', r.count + ' online'));
      b.addEventListener('click', () => joinRoom(r.name));
      li.appendChild(b);
      el.roomList.appendChild(li);
    });
  }

  el.newRoomForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = el.newRoomName.value.trim();
    const password = el.newRoomPass.value;
    if (!name) return;
    state.socket.emit('create_room', { room: name, password }, (res) => {
      if (!res.ok) { toast(res.error); return; }
      el.newRoomName.value = '';
      el.newRoomPass.value = '';
      joinRoom(res.room, password);
    });
  });

  el.openSide.addEventListener('click', () => el.sidebar.classList.add('open'));
  el.closeSide.addEventListener('click', () => el.sidebar.classList.remove('open'));

  el.copyLink.addEventListener('click', async () => {
    if (!state.room) return;
    const link = location.origin + '/?room=' + encodeURIComponent(state.room.name);
    try { await navigator.clipboard.writeText(link); toast(state.room.locked ? 'Invite link copied. Share the password separately.' : 'Invite link copied'); }
    catch (e) { toast(link); }
  });

  // ---------- messages ----------
  function addMessage(m) {
    const nearBottom = el.messages.scrollHeight - el.messages.scrollTop - el.messages.clientHeight < 90;
    if (m.type === 'system') {
      el.messages.appendChild(node('div', 'sys', m.text));
      if (nearBottom) el.messages.scrollTop = el.messages.scrollHeight;
      return;
    }
    const mine = m.userId === state.user.id;
    const d = node('div', 'msg' + (mine ? ' mine' : ''));
    d.dataset.id = m.id;

    const who = node('span', 'who', mine ? 'You' : m.user);
    who.appendChild(node('time', '', fmtTime(m.time)));
    if (mine || (state.room && state.room.canModerate)) {
      const del = node('button', 'link-btn', 'Delete');
      del.type = 'button';
      del.addEventListener('click', () => {
        if (confirm('Delete this message for everyone?')) state.socket.emit('delete_message', m.id);
      });
      who.appendChild(del);
    }
    d.appendChild(who);

    if (m.text) d.appendChild(node('div', '', m.text)); // textContent: safe from HTML injection
    if (m.image) {
      const a = node('a');
      a.href = m.image; a.target = '_blank'; a.rel = 'noopener';
      const img = node('img');
      img.src = m.image; img.loading = 'lazy'; img.alt = 'Image shared by ' + m.user;
      img.addEventListener('load', () => { if (nearBottom) el.messages.scrollTop = el.messages.scrollHeight; });
      a.appendChild(img);
      d.appendChild(a);
    }
    el.messages.appendChild(d);
    if (nearBottom || mine) el.messages.scrollTop = el.messages.scrollHeight;
  }

  let typingTimer;
  el.msgInput.addEventListener('input', () => {
    state.socket.emit('typing', true);
    clearTimeout(typingTimer);
    typingTimer = setTimeout(() => state.socket.emit('typing', false), 1500);
  });
  el.sendForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = el.msgInput.value.trim();
    if (!text) return;
    state.socket.emit('message', { text });
    state.socket.emit('typing', false);
    el.msgInput.value = '';
  });

  function renderTyping() {
    const names = [...state.typing];
    el.typing.textContent = names.length === 0 ? '' : names.length === 1 ? names[0] + ' is typing…' : names.slice(0, 2).join(' and ') + ' are typing…';
  }

  // ---------- images ----------
  el.attach.addEventListener('click', () => el.fileInput.click());
  el.fileInput.addEventListener('change', async () => {
    const file = el.fileInput.files[0];
    el.fileInput.value = '';
    if (!file) return;
    if (!/^image\/(jpeg|png|gif|webp)$/.test(file.type)) { toast('Choose a JPG, PNG, GIF or WebP image.'); return; }
    if (file.size > 5 * 1024 * 1024) { toast('Images can be up to 5 MB.'); return; }
    toast('Uploading image…');
    const fd = new FormData();
    fd.append('image', file);
    try {
      const res = await fetch('/api/upload', { method: 'POST', headers: { Authorization: 'Bearer ' + state.token }, body: fd });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Upload failed.');
      state.socket.emit('message', { text: el.msgInput.value.trim(), image: data.url });
      el.msgInput.value = '';
      el.toast.classList.add('hidden');
    } catch (err) {
      toast(err.message);
    }
  });

  // ---------- people & moderation ----------
  function renderMembers() {
    const n = state.users.length;
    el.memberLine.textContent = n + (n === 1 ? ' person here' : ' people here');
    if (el.dlgPeople.open && state.room) renderPeople();
  }

  function openPeople() {
    if (!state.room) return;
    el.peopleTitle.textContent = 'People in ' + state.room.name;
    renderPeople();
    el.modSection.classList.toggle('hidden', !state.room.canModerate);
    el.deleteRoom.classList.toggle('hidden', !state.room.canDelete);
    if (state.room.canModerate) refreshBans();
    el.dlgPeople.showModal();
  }
  el.openPeople.addEventListener('click', openPeople);

  function renderPeople() {
    el.peopleList.innerHTML = '';
    state.users.forEach((u) => {
      const li = document.createElement('li');
      li.appendChild(node('span', '', u.username + (u.username === state.user.username ? ' (you)' : '')));
      if (u.badge) li.appendChild(node('span', 'badge' + (u.badge === 'admin' ? ' admin' : ''), u.badge));
      const canAct = state.room.canModerate && u.username !== state.user.username && u.badge !== 'admin' &&
        (u.badge !== 'owner' || state.user.role === 'admin');
      if (canAct) {
        li.appendChild(miniBtn('Remove', () => moderate('kick', u.username)));
        li.appendChild(miniBtn('Ban', () => { if (confirm('Ban ' + u.username + ' from this room?')) moderate('ban', u.username); }, true));
      }
      el.peopleList.appendChild(li);
    });
  }
  function moderate(action, username) {
    state.socket.emit(action, { username }, (res) => {
      if (!res.ok) { toast(res.error); return; }
      if (action === 'ban') refreshBans();
    });
  }

  function refreshBans() {
    state.socket.emit('list_bans', (res) => {
      el.banList.innerHTML = '';
      const bans = (res && res.bans) || [];
      if (bans.length === 0) { el.banList.appendChild(node('li', 'empty', 'No one is banned.')); return; }
      bans.forEach((name) => {
        const li = document.createElement('li');
        li.appendChild(node('span', '', name));
        li.appendChild(miniBtn('Unban', () => state.socket.emit('unban', { username: name }, refreshBans)));
        el.banList.appendChild(li);
      });
    });
  }

  el.deleteRoom.addEventListener('click', () => {
    if (!confirm('Delete this room and all its messages? This cannot be undone.')) return;
    state.socket.emit('delete_room', null, (res) => { if (!res.ok) toast(res.error); });
  });

  // ---------- admin ----------
  function loadAdminUsers() {
    state.socket.emit('admin_users', { q: el.adminSearch.value }, (res) => {
      el.adminList.innerHTML = '';
      if (!res.ok) { toast(res.error); return; }
      if (res.users.length === 0) { el.adminList.appendChild(node('li', 'empty', 'No accounts found.')); return; }
      res.users.forEach((u) => {
        const li = document.createElement('li');
        li.appendChild(node('span', '', u.username));
        if (u.role === 'admin') li.appendChild(node('span', 'badge admin', 'admin'));
        if (u.banned) li.appendChild(node('span', 'badge', 'suspended'));
        if (u.role !== 'admin') {
          li.appendChild(miniBtn(u.banned ? 'Restore' : 'Suspend', () => {
            state.socket.emit('admin_set_ban', { username: u.username, banned: !u.banned }, (r) => {
              if (!r.ok) toast(r.error);
              loadAdminUsers();
            });
          }, !u.banned));
        }
        el.adminList.appendChild(li);
      });
    });
  }
  el.openAdmin.addEventListener('click', () => { el.adminSearch.value = ''; loadAdminUsers(); el.dlgAdmin.showModal(); });
  let searchTimer;
  el.adminSearch.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(loadAdminUsers, 250); });

  // ---------- start ----------
  (async function init() {
    setMode('login');
    const saved = store.get('huddle-token');
    if (!saved) { showAuth(); return; }
    try {
      const res = await fetch('/api/me', { headers: { Authorization: 'Bearer ' + saved } });
      if (!res.ok) throw new Error();
      const data = await res.json();
      startSession(saved, data.user);
    } catch (e) {
      store.del('huddle-token');
      showAuth();
    }
  })();
})();
