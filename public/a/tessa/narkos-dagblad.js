/* ============================================================
   Narkos Dagblad — Portrait TV  v4.8
   DevTools Snippet for TESSA Dagblad (tessa.sematic.se)
   Read-only overlay: never writes, clicks or submits in TESSA.
   Designed for a 1080×1920 portrait screen, scales to any size.
   ============================================================ */
(() => {
  /* ---------- settings ---------- */
  const KIOSK = true;          /* true = no buttons, hidden cursor. false = debug toggle visible */
  const SHORT_NAMES = true;    /* "Anna Karin Svensson" -> "Anna KS" */
  const HIDE_ABSENT_REASON = true; /* never show comments/reasons for absent staff */
  const AUTO_TODAY = true;     /* keep the board on the right day by itself */
  const NEXT_DAY_AT = '00:00'; /* when to switch to tomorrow's Dagblad, e.g. '21:30' to show it in the evening */
  const FOLLOW_DAY = true;     /* dim finished shifts, Kväll first once it starts */
  const NIGHT = ['21:30', '06:00']; /* dark, dim theme between these times (screen glare + burn-in); the daylight colours follow it */
  const SHOW_RESTART_NOTE = true; /* after a restart, show for 15 min when and how the board last stopped */
  const SHOW_DEFICIT = false;  /* TESSA's own warning counter in the header */

  /* ---------- re-run safety ---------- */
  if (window.__nk) { try { window.__nk.stop(); } catch (e) {} }
  const state = { timers: [], obs: null, lastChange: null, lostAt: null, want: null, tries: 0, retryAt: 0, sig: null, changed: new Map() };

  /* ---------- helpers ---------- */
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const txt = (r, s) => ($(s, r)?.innerText || '').trim();
  const val = (r, s) => { const e = $(s, r); return ((e && (e.value ?? e.innerText)) || '').trim(); };
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const DOTS = /🟡|🔵|🟣|🟢|🔴|🟠|🟤|⚫|⚪/gu;
  const todayDtm = () => Math.floor((Date.now() - new Date().getTimezoneOffset() * 60000) / 864e5);

  function shortName(full) {
    const p = full.split(/\s+/).filter(Boolean);
    if (!SHORT_NAMES || p.length < 2) return full;
    return p[0] + ' ' + p.slice(1).map(w => w[0].toUpperCase()).join('');
  }

  function phones(label) {
    const grab = re => { const m = label.match(re); return m ? m[1].split(/[,\s]+/).filter(Boolean) : []; };
    return {
      op: grab(/Op\.?\s*tel(?:\s*nr)?:?\s*([\d,\s]+)/i),
      ane: grab(/Ane\.?\s*tel(?:\s*nr)?:?\s*([\d,\s]+)/i),
    };
  }

  /* ---------- TESSA session state (read-only) ---------- */
  function conn() {
    try {
      const M = window.Meteor;
      if (!M) return { ok: true, logged: true };
      const s = typeof M.status === 'function' ? M.status() : null;
      const logged = typeof M.userId === 'function' ? !!M.userId() : true;
      return { ok: !s || !!s.connected, logged };
    } catch (e) { return { ok: true, logged: true }; }
  }

  /* ---------- parse TESSA DOM ---------- */
  function parse() {
    const root = $('#otb');
    if (!root) return null;
    const header = txt(document, '.otb-main-name-header'); /* "Dag: Fredag 9 Oktober 2026, Vecka 41" */
    const hm = header.match(/:\s*(\S+)\s+(\d+)\s+(\S+)\s+(\d{4}),\s*Vecka\s*(\d+)/i);
    const data = {
      day: hm ? hm[1] : '', date: hm ? `${hm[2]} ${hm[3].toLowerCase()}` : header,
      week: hm ? hm[5] : '', deficit: txt(document, '.otb-time-deficit'),
      leads: [], rooms: [], pools: [], absent: [], headerCount: $$('.otb-station-header').length,
    };

    $$('.otb-table-container').forEach(c => {
      if (c.classList.contains('otb-table-container-hidden')) return;
      const main = txt(c, '.otb-main-name-header');
      if (/^Reflektion/i.test(main)) return;              /* skip Reflektion */
      const kvall = /^Kväll/i.test(main);

      $$('.otb-station-header', c).forEach(h => {
        const label = txt(h, '.station-name');
        const table = h.nextElementSibling?.classList.contains('otb-table') ? h.nextElementSibling : null;
        const bulletin = [txt(h, '.otb-header-message-text'), txt(h, '.station-day-bulletin')].filter(Boolean).join(' · ');
        const rows = table ? $$('.otb-entry', table).map(r => {
          const raw = txt(r, '.otb-user-description');
          const fiktiv = /-\s*Fiktiv/i.test(raw);
          const name = raw.replace(DOTS, '').replace(/\s*-\s*Fiktiv/i, '').trim();
          const roles = [];
          if (raw.includes('🟡')) roles.push('ANE');
          if (raw.includes('🔵')) roles.push('OP');
          if (raw.includes('🟣')) roles.push('STÖD');
          const group = txt(r, '.otb-td-employment-group');
          if (!roles.length) roles.push(/usk/i.test(group) ? 'USK' : /tand/i.test(group) ? 'TSK' : group.toUpperCase() || '—');
          const station = txt(r, '.otb-td-station').replace(/^[▰▱■□\s]+/, '');
          const time = txt(r, '.otb-td-time');
          const att = r.querySelector('.otb-attendence')?.className || '';
          const absent = r.classList.contains('otb-removed-output') || /Frånvaro/i.test(txt(r, '.odb-hitch-text-container'));
          return {
            name, short: fiktiv ? name : shortName(name), fiktiv, roles, group, station, time,
            note: val(r, '.shift-note-ta'), comment: val(r, '.comment-cell-ta'),
            online: /\bpp\b/.test(att), absent,
          };
        }) : [];

        const present = rows.filter(r => !r.absent);
        rows.filter(r => r.absent).forEach(r => data.absent.push({ ...r, where: label.replace(/\s*\(.*$/, '') }));

        if (/^Frånvaro/i.test(label)) { present.forEach(r => data.absent.push({ ...r, where: '' })); return; }
        if (/^Vårdledare/i.test(label)) {
          const ph = phones(label);
          present.forEach(r => {
            const side = /ane/i.test(r.station) || r.roles.includes('ANE') && !/op/i.test(r.station) ? 'ane' : 'op';
            data.leads.push({ ...r, side, tel: (ph[side] || [])[0] || (r.station.match(/(\d{5})/) || [])[1] || '' });
          });
          data.leadPhones = ph;
          return;
        }
        const roomM = label.match(/^Sal\s*(\d+)/i);
        if (roomM || /^Robot/i.test(label)) {
          const ph = phones(label);
          const op = [], ane = [];
          present.forEach(r => {
            const isAne = /\bAne$/i.test(r.station) || (!/\bOp$/i.test(r.station) && r.roles[0] === 'ANE');
            (isAne ? ane : op).push(r);
          });
          data.rooms.push({ id: roomM ? roomM[1] : 'Robot', robot: !roomM, kvall, ph, op, ane, bulletin, empty: !present.length });
          return;
        }
        data.pools.push({ name: label, kvall, rows: present, bulletin });
      });
    });

    return data;
  }

  /* ---------- render ---------- */
  const badgeCls = { ANE: 'b-ane', OP: 'b-op', USK: 'b-usk', TSK: 'b-tsk', 'STÖD': 'b-stod' };

  /* Small line icons (one stroke family) instead of emoji, so they render the same on every PC. */
  const svg = (d, cls) => `<svg class="nk-ic ${cls || ''}" viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`;
  const IC = {
    tick: 'M4 13l5.5 5.5L20 6',
    alert: 'M12 3.5 2.5 20h19L12 3.5zM12 10v4.5M12 17.3v.2',
  };

  const mins = t => { const m = /^(\d{1,2}):(\d{2})$/.exec(t || ''); return m ? +m[1] * 60 + +m[2] : null; };
  const nowMins = d => d.getHours() * 60 + d.getMinutes();
  const hm = t => t ? t.toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit' }) : '';
  function span(time) {
    const [a, b] = (time || '').split(/[-–]/).map(x => mins(x.trim()));
    if (a == null || b == null) return null;
    return { s: a, e: b > a ? b : b + 1440 }; /* a night shift ends tomorrow */
  }
  const isNight = d => { const n = nowMins(d), [a, b] = NIGHT.map(mins); return a > b ? (n >= a || n < b) : (n >= a && n < b); };

  /* Light that follows the day: the ground drifts from cool morning through neutral midday to warm
     evening, and through the night from dusk to first light. Stops are placed by share of
     the period, so they follow NIGHT. Every step keeps all text at WCAG AA: src/lib/tessa-light.test.ts. */
  const LIGHT = {
    day: [[0, '#c3cde0'], [0.4, '#ccd0da'], [0.75, '#e0cfc9'], [1, '#e6c8b9']],
    night: [[0, '#181825'], [0.5, '#11111b'], [1, '#1e1e2e']],
  };
  function ground(d) {
    const night = isNight(d), [a, b] = NIGHT.map(mins), from = night ? a : b, to = night ? b : a;
    const wrap = m => (m + 1440) % 1440;
    const p = wrap(nowMins(d) - from) / wrap(to - from);
    const st = LIGHT[night ? 'night' : 'day'];
    const i = Math.max(1, st.findIndex(x => p <= x[0]));
    const [[p0, c0], [p1, c1]] = [st[i - 1], st[i]];
    const ch = (c, k) => parseInt(c.slice(1 + k * 2, 3 + k * 2), 16);
    return `rgb(${[0, 1, 2].map(k => Math.round(ch(c0, k) + (ch(c1, k) - ch(c0, k)) * (p - p0) / (p1 - p0))).join(' ')})`;
  }
  const gone = (r, n) => { const sp = n >= 0 && span(r.time); return !!sp && n >= sp.e; };

  /* Lunch codes, written in TESSA's note or comment by the person who relieves: "L" + the room's
     last digits: L1 = 3701, L3 = 3703, L11 = 3711, LR = Robot (L3701 also works). Optionally the
     initials of the colleague and a time: "L1 SN 11.30". One code covers one person; without
     initials it is the first one not yet covered that the writer may relieve, own role first.
     A code that fits nobody is left as written, so the board never shows cover that is not there. */
  const LUNCH = /(?<![\p{L}\d])[Ll]\s?([Rr]|\d{1,4})(?![\p{L}\d])((?:\s+(?:(?!LR)\p{Lu}{2,4}(?![\p{L}\d])|\d{1,2}[:.]\d{2}(?!\d))){0,2})/gu;
  const COVERS = { ANE: ['ANE'], OP: ['OP', 'USK'], USK: ['USK'], TSK: ['TSK'] };
  const initials = p => p.name.split(/\s+/).filter(Boolean).map(w => w[0].toUpperCase()).join('');
  /* Who someone is at lunch: side is where they work (room column, lead side or pool name). */
  const lunchRole = (p, side) => /tand|tsk/i.test(p.group) ? 'TSK'
    : p.roles.includes('ANE') || /ane/i.test(side) ? 'ANE'
    : /usk/i.test(p.group) ? 'USK'
    : p.roles.includes('OP') || /\bop\b/i.test(side) ? 'OP' : '';
  function lunches(d) {
    const find = code => {
      code = code.toUpperCase();
      const day = d.rooms.filter(r => !r.kvall);
      const hits = code === 'R' ? day.filter(r => r.robot)
        : code.length >= 3 ? day.filter(r => !r.robot && r.id.endsWith(code))
        : day.filter(r => !r.robot && String(parseInt(r.id.slice(-2), 10)) === String(parseInt(code, 10)));
      return hits.length === 1 ? hits[0] : null;
    };
    const jobs = [], people = [];
    const scan = side => p => {
      p.lunch = []; p.relief = []; p.lunchRole = lunchRole(p, side);
      people.push(p);
      ['note', 'comment'].forEach(field => {
        for (const m of (p[field] || '').matchAll(LUNCH)) {
          const t = /(\d{1,2})[:.](\d{2})/.exec(m[2]);
          jobs.push({ p, field, at: m.index, len: m[0].length, room: find(m[1]), ini: /\p{Lu}+/u.exec(m[2])?.[0] || '', time: t ? `${t[1].padStart(2, '0')}:${t[2]}` : '' });
        }
      });
    };
    d.leads.forEach(l => scan(l.side)(l));
    d.rooms.forEach(r => { r.op.forEach(scan('op')); r.ane.forEach(scan('ane')); });
    d.pools.forEach(pl => pl.rows.forEach(scan(pl.name)));
    /* Named codes first, Op SSK last: they can relieve the most, so they take whoever is left. */
    const rank = j => j.ini ? 0 : j.p.lunchRole === 'OP' ? 2 : 1;
    [...jobs].sort((x, y) => rank(x) - rank(y)).forEach(j => {
      const can = !j.room ? [] : (COVERS[j.p.lunchRole] || []).flatMap(role =>
        [...j.room.op, ...j.room.ane].filter(x => x !== j.p && x.lunchRole === role && (!j.ini || initials(x) === j.ini)));
      const who = can.find(x => !x.relief.length) || (j.ini && can[0]);
      if (!who) return;
      j.done = true;
      who.relief.push({ short: j.p.short, time: j.time });
      j.p.lunch.push({ id: j.room.id, short: who.short, time: j.time });
    });
    /* Remove the codes that became tags, from the end so the positions stay right. */
    jobs.filter(j => j.done).reverse().forEach(({ p, field, at, len }) => { p[field] = p[field].slice(0, at) + ' ' + p[field].slice(at + len); });
    people.forEach(p => ['note', 'comment'].forEach(f => { p[f] = (p[f] || '').replace(/\s{2,}/g, ' ').replace(/^[\s,.;·-]+|[\s,.;·-]+$/g, ''); }));
  }

  /* Delight, kept still: when TESSA changes someone's room, time, note or comment, that row gets a
     soft wash that fades out over ten minutes. Nothing moves, so the board never jumps; it just
     shows the corridor what is new since they last looked. The first paint is the baseline. */
  const FRESH_MS = 10 * 60000;
  function freshness(d) {
    const now = Date.now();
    const seen = new Map();
    const note = (r, where) => seen.set(r.name, [where, r.time, r.note, r.comment].join('|'));
    d.leads.forEach(r => note(r, 'VL ' + r.side));
    d.rooms.forEach(room => [...room.op, ...room.ane].forEach(r => note(r, room.id + (room.kvall ? 'k' : ''))));
    d.pools.forEach(p => p.rows.forEach(r => note(r, p.name)));
    if (state.sig) {
      seen.forEach((sig, name) => { if (state.sig.get(name) !== sig) state.changed.set(name, now); });
    }
    state.sig = seen;
    state.changed.forEach((t, name) => { if (now - t > FRESH_MS) state.changed.delete(name); });
  }
  const freshStyle = name => {
    const t = state.changed.get(name);
    if (!t) return '';
    const a = Math.max(0, 1 - (Date.now() - t) / FRESH_MS);
    return ` fresh" style="--fresh:${a.toFixed(2)}`;
  };

  /* A roster line: time, tick if here, name. */
  function person(r, colRole, n) {
    const extra = r.roles.filter(x => x !== colRole);
    const badges = extra.map(x => `<span class="nk-b ${badgeCls[x] || 'b-other'}">${esc(x)}</span>`).join('');
    const left = gone(r, n);
    const time = left ? 'Gått hem' : esc((r.time || '').replace(/-/, '–'));
    const lun = text => `<span class="nk-lun">Lunch ${text}</span>`;
    const at = l => esc(l.short) + (l.time ? ` ${l.time}` : '');
    const tags = [...(r.relief || []).map(l => lun(at(l))), ...(r.lunch || []).map(l => lun(`${esc(l.id)} ${at(l)}`))].join(' ');
    const text = [r.note, r.comment].filter(Boolean).map(esc).join(' · ');
    const sub = [tags, text].filter(Boolean).join(' ');
    return `<div class="nk-p${r.fiktiv ? ' fik' : ''}${left ? ' left' : ''}${freshStyle(r.name)}">
      <span class="nk-time">${time}</span><span class="nk-here">${r.online ? svg(IC.tick) : ''}</span>
      <div class="nk-pl"><span class="nk-n">${esc(r.short)}</span>${badges}</div>
      ${sub ? `<div class="nk-sub">${sub}</div>` : ''}</div>`;
  }

  function message(title, body) {
    document.getElementById('nk').innerHTML = `<div class="nk-msg"><div>${svg(IC.alert, 'big')}<h1>${title}</h1><p>${body}</p></div></div>`;
  }

  function render(d) {
    const el = document.getElementById('nk');
    const now = new Date();
    const night = isNight(now);
    const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const turned = state.night != null && state.night !== night;
    state.night = night;
    /* Dusk and dawn sweep down the board (nk-dusk below); without View Transitions it just switches. */
    if (turned && !calm && document.startViewTransition) {
      document.startViewTransition(() => render(d)).ready.catch(() => {});
      return;
    }
    el.classList.toggle('night', night);
    el.style.setProperty('--ground', ground(now));
    const c = conn();
    if (!c.logged) return message('TESSA är utloggad', 'Logga in på enhetskontot och klicka på bokmärket 📺&nbsp;TV-läge igen.');
    if (!d) return message('Väntar på TESSA…', 'Öppna Dagblad i TESSA.');
    if (!d.headerCount) return message('Kunde inte läsa Dagbladet', 'TESSA kan ha ändrat sidan. Säg till den som satte upp tavlan.');

    const shown = headerDtm();
    const dayTag = shown == null ? '' : shown === targetDtm()
      ? (shown === todayDtm() + 1 ? ' <span class="nk-tag">I morgon</span>' : '')
      : ' <span class="nk-tag warn">Fel dag</span>';
    if (!c.ok && !state.lostAt) state.lostAt = now;
    if (c.ok) state.lostAt = null;
    /* Meteor reconnects on its own after short blips, so only warn after a minute without contact. */
    const lost = !!state.lostAt && now - state.lostAt > 60000;
    lunches(d);
    freshness(d);
    /* At night the day is over; showing everyone as "gone home" helps nobody, so the board rests. */
    const follow = FOLLOW_DAY && !night;
    const n = follow ? nowMins(now) : -1;
    d.rooms.forEach(r => {
      const sp = [...r.op, ...r.ane].map(x => span(x.time)).filter(Boolean);
      r.s = sp.length ? Math.min(...sp.map(x => x.s)) : null;
      r.e = sp.length ? Math.max(...sp.map(x => x.e)) : null;
      r.done = follow && r.e != null && n >= r.e;
      r.started = !follow || r.s == null || n >= r.s;
    });
    /* Rooms come in two labelled groups, Dag and Kväll, so a reorder reads as "Kväll moved up",
       not as rooms shuffling. Kväll goes first once it has started; finished day rooms sink to
       the bottom of Dag. */
    const kv = d.rooms.filter(r => r.kvall);
    const dayRooms = d.rooms.filter(r => !r.kvall);
    const dag = follow ? [...dayRooms.filter(r => !r.done), ...dayRooms.filter(r => r.done)] : dayRooms;
    const kvFirst = follow && kv.some(r => r.started);
    const groups = !kv.length ? [['', dag]] : kvFirst ? [['Kväll', kv], ['Dag', dag]] : [['Dag', dag], ['Kväll', kv]];
    const order = groups.map(([g, rs]) => g + ':' + rs.map(r => r.id + (r.done ? '.' : '')).join(',')).join('|');
    const reordered = state.order != null && state.order !== order;
    state.order = order;

    const lead = side => {
      const label = `<span class="nk-lt">VL ${side === 'ane' ? 'Ane' : 'Op'}</span>`;
      const tel = t => t ? `<span class="nk-tel">${esc(t)}</span>` : '';
      const rows = d.leads.filter(l => l.side === side);
      if (!rows.length) return `<div class="nk-lead ${side}">${label}<span class="nk-ln">—</span>${tel((d.leadPhones?.[side] || [])[0])}</div>`;
      return rows.map(l => `<div class="nk-lead ${side}${freshStyle(l.name)}">${label}<span class="nk-ln">${esc(l.short)}</span>${tel(l.tel)}</div>`).join('');
    };

    const phones = (label, list) => list.length ? `<div class="nk-rph"><b>${label}</b><span>${list.map(n => `<span>${esc(n)}</span>`).join('')}</span></div>` : '';
    const room = r => {
      const pn = r.done ? -1 : n; /* a finished room is dimmed once, not each person again */
      return `
      <section class="nk-room${r.robot ? ' robot' : ''}${r.empty ? ' empty' : ''}${r.done ? ' done' : ''}">
        <div class="nk-rid">
          <div class="nk-num">${esc(r.id)}</div>
          ${phones('Op', r.ph.op)}${phones('Ane', r.ph.ane)}
        </div>
        <div class="nk-col">${r.op.map(x => person(x, 'OP', pn)).join('') || '<div class="nk-none">–</div>'}</div>
        <div class="nk-col">${r.ane.map(x => person(x, 'ANE', pn)).join('') || '<div class="nk-none">–</div>'}</div>
        ${r.bulletin ? `<div class="nk-bull">${esc(r.bulletin)}</div>` : ''}
      </section>`;
    };

    const pool = p => `
      <section class="nk-pool${p.rows.length ? '' : ' empty'}">
        <h3>${esc(p.name)}${p.kvall ? ' <span class="nk-tag">Kväll</span>' : ''}</h3>
        ${p.bulletin ? `<div class="nk-bull">${esc(p.bulletin)}</div>` : ''}
        ${p.rows.map(x => person(x, (/\b(Ane|Op)\b/i.exec(p.name) || [''])[0].toUpperCase(), n)).join('') || '<div class="nk-none">–</div>'}
      </section>`;

    const absent = d.absent.length ? `
      <footer class="nk-abs"><span class="nk-at">Frånvaro</span>
        <span class="nk-al">${d.absent.map(a => `${esc(a.short)}${!HIDE_ABSENT_REASON && a.comment ? ` (${esc(a.comment)})` : ''}`).join(', ')}</span>
      </footer>` : '';

    el.innerHTML = `
      <div class="nk-page">
        ${!lost ? '' : `<div class="nk-stale">${svg(IC.alert)}Ingen kontakt med TESSA sedan ${hm(state.lostAt)}</div>`}
        <header class="nk-top">
          <div class="nk-date"><div class="nk-day">${esc(d.day)}${dayTag}</div><div class="nk-dm">${esc(d.date)}, vecka ${esc(d.week)}</div></div>
          <div class="nk-right">
            ${SHOW_DEFICIT && d.deficit ? `<div class="nk-def">${svg(IC.alert)}${esc(d.deficit.replace(/⚠️|⚠/g, '').trim())}</div>` : ''}
            <div class="nk-clock">${hm(now)}</div>
          </div>
        </header>
        <div class="nk-leads">${lead('ane')}${lead('op')}</div>
        <main class="nk-rooms${reordered && !calm ? ' swap' : ''}">${groups.map(([g, rs]) => `<div class="nk-group"><h2>${g}</h2><span class="op">Op</span><span class="ane">Ane</span></div>` + rs.map(room).join('')).join('')}</main>
        <div class="nk-pools">${d.pools.map(pool).join('')}</div>
        ${absent}
      </div>`;
    fit();
    shift();
  }

  /* A static picture on a TV for weeks can burn in, so every ten minutes the content moves 2 px
     around a small square. It moves inside the page's own padding, so nothing grows and no
     scrollbar can appear; the page is never bigger than the screen. */
  function shift() {
    const [x, y] = [[0, 0], [2, 0], [2, 2], [0, 2]][Math.floor(Date.now() / 600000) % 4];
    const el = document.getElementById('nk');
    el.style.setProperty('--sx', x + 'px');
    el.style.setProperty('--sy', y + 'px');
  }

  /* Scale to the screen, then shrink until everything fits: on an extreme day smaller beats cut off. */
  function fit() {
    const el = document.getElementById('nk');
    const page = el.querySelector('.nk-page');
    if (!page) return;
    const base = Math.min(innerWidth / 1080, innerHeight / 1920);
    let u = base;
    el.style.setProperty('--u', u + 'px');
    while (page.scrollHeight > innerHeight && u > base * 0.6) {
      u *= 0.98;
      el.style.setProperty('--u', u + 'px');
    }
  }

  /* ---------- styles ----------
     Colours: Catppuccin, Latte by day and Mocha by night. One job each: blue = Ane, peach = Op,
       teal = USK and here, green = TSK, mauve = STÖD, yellow = warning and just changed.
     Latte's accents are too pale to read as text, so they are darkened by day; day text borrows
     Mocha's surface colour, because Latte's own grey is weak from across a corridor.
     TV panels: a portrait-mounted panel is seen across its weak viewing axis, which flattens
     near-equal greys, so every room is one solid band from edge to edge, with the ground showing between. Many TVs also halve colour
     resolution, so text is always carried by light against dark, never by hue alone. */
  const css = `
  #nk{--ground:#d9dfe7;--band:#eff1f5;--plate:#1e1e2e;--plate-ink:#eff1f5;--text:#313244;--sub:#4c4f69;
    --op:#913503;--ane:#164bb5;--usk:#0b5a5f;--tsk:#255e19;--stod:#6b28c4;--badge-ink:#fff;--here:#0f7a80;--warn:#df8e1d;--warn-ink:#11111b;--fresh-rgb:247 208 110;--sx:0px;--sy:0px;
    --u:1px;position:fixed;inset:0;z-index:2147483646;background:var(--ground);color:var(--text);overflow:hidden;
    font-family:Bahnschrift,"DIN Alternate","Segoe UI",system-ui,sans-serif;font-stretch:87.5%;font-variant-numeric:tabular-nums;
    font-size:calc(var(--u)*26);line-height:1.25;-webkit-font-smoothing:antialiased;${KIOSK ? 'cursor:none;' : ''}}
  #nk *{box-sizing:border-box;margin:0}
  #nk ::selection{background:var(--warn);color:var(--warn-ink)}
  #nk .nk-ic{width:1em;height:1em;flex:none;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;vertical-align:-.12em}
  /* will-change puts text on its own layer, which switches ClearType off: its colour fringes assume
     an upright panel and turn into blur on a rotated one. */
  #nk .nk-page{will-change:transform;min-height:100vh;padding:calc(var(--u)*36 + var(--sy)) calc(var(--u)*36 - var(--sx)) calc(var(--u)*40 - var(--sy)) calc(var(--u)*36 + var(--sx));display:flex;flex-direction:column;gap:calc(var(--u)*22)}
  #nk .nk-stale{display:flex;align-items:center;gap:.5em;background:var(--warn);color:var(--warn-ink);font-size:calc(var(--u)*30);font-weight:700;padding:calc(var(--u)*14) calc(var(--u)*20)}
  #nk .nk-top{display:flex;justify-content:space-between;align-items:baseline}
  #nk .nk-day,#nk .nk-clock{font-size:calc(var(--u)*96);font-weight:600;line-height:1}
  #nk .nk-dm{font-size:calc(var(--u)*32);color:var(--sub);margin-top:calc(var(--u)*12)}
  #nk .nk-tag{display:inline-block;font-size:calc(var(--u)*24);font-weight:700;color:var(--plate-ink);background:var(--plate);padding:.15em .5em;vertical-align:middle}
  #nk .nk-tag.warn{background:var(--warn);color:var(--warn-ink)}
  #nk .nk-right{display:flex;align-items:center;gap:calc(var(--u)*24)}
  #nk .nk-def{display:flex;align-items:center;gap:.3em;font-size:calc(var(--u)*30);font-weight:700}
  #nk .op{color:var(--op)} #nk .ane{color:var(--ane)}
  #nk .nk-leads{display:grid;grid-template-columns:1fr 1fr;gap:calc(var(--u)*40)}
  #nk .nk-lead{display:flex;align-items:baseline;gap:calc(var(--u)*14)}
  #nk .nk-lt{font-size:calc(var(--u)*28);font-weight:700;white-space:nowrap}
  #nk .nk-ln{font-size:calc(var(--u)*36);font-weight:600;color:var(--text);flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  #nk .nk-tel{font-size:calc(var(--u)*40);font-weight:600;color:var(--text)}
  #nk .nk-rooms{display:flex;flex-direction:column;gap:calc(var(--u)*10);margin:0 calc(var(--u)*-36)}
  /* the side cells carry the page margin, so bars and bands reach the screen edge on the same columns */
  #nk .nk-room,#nk .nk-group{display:grid;grid-template-columns:calc(var(--u)*242) calc((100% - var(--u)*278)/2) 1fr}
  #nk .nk-group{margin-bottom:calc(var(--u)*-10);font-size:calc(var(--u)*28);font-weight:600;line-height:1.1;color:var(--badge-ink)}
  #nk .nk-room+.nk-group{margin-top:calc(var(--u)*12)}
  #nk .nk-group>*{font-size:1em;font-weight:inherit;padding:calc(var(--u)*7) calc(var(--u)*14)}
  #nk .nk-group h2{padding-left:calc(var(--u)*36);background:var(--plate);color:var(--plate-ink)}
  #nk .nk-group .op{background:var(--op);color:inherit} #nk .nk-group .ane{background:var(--ane);color:inherit}
  #nk .nk-room{padding:calc(var(--u)*12) 0;background:var(--band)}
  /* covers the 2 px that shift() opens at the left edge */
  #nk .nk-room{box-shadow:-2px 0 var(--band)} #nk .nk-group h2{box-shadow:-2px 0 var(--plate)}
  #nk .nk-rooms.swap{animation:nk-swap .8s ease-out}
  @keyframes nk-swap{from{opacity:0}to{opacity:1}}
  #nk .nk-rid{grid-row:1/9;padding-left:calc(var(--u)*36);display:flex;flex-direction:column;gap:calc(var(--u)*3)}
  #nk .nk-num{font-size:calc(var(--u)*76);font-weight:600;line-height:.95}
  #nk .nk-rph{display:flex;align-items:baseline;gap:.4em;font-size:calc(var(--u)*24);font-weight:600}
  #nk .nk-rph b{min-width:2em;font-weight:400;color:var(--sub)}
  #nk .nk-rph>span{display:flex;flex-wrap:wrap;column-gap:.5em}
  #nk .nk-col{padding-left:calc(var(--u)*14);display:flex;flex-direction:column;gap:calc(var(--u)*4)}
  #nk .nk-col+.nk-col{padding-right:calc(var(--u)*36)}
  #nk .nk-bull{font-weight:700;font-size:calc(var(--u)*25)}
  #nk .nk-room>.nk-bull{grid-column:2/-1;padding:calc(var(--u)*6) calc(var(--u)*14) 0}
  #nk .nk-p{display:grid;grid-template-columns:calc(var(--u)*128) calc(var(--u)*30) minmax(0,1fr);align-items:baseline}
  #nk .fresh{background:rgb(var(--fresh-rgb) / calc(var(--fresh) * .5))}
  #nk.night .fresh{background:rgb(var(--fresh-rgb) / calc(var(--fresh) * .08))}
  /* too tight for name and role: the role drops below, the name is never cut */
  #nk .nk-pl{display:flex;flex-wrap:wrap;align-items:baseline;gap:0 calc(var(--u)*10);min-width:0}
  #nk .nk-n{font-size:calc(var(--u)*35);font-weight:600;max-width:100%;overflow-wrap:anywhere;line-height:1.15}
  #nk .fik .nk-n{font-style:italic;color:var(--sub);font-weight:500}
  /* here = ticked off, not here = blank, as on a paper list */
  #nk .nk-here{color:var(--here);font-size:calc(var(--u)*25)}
  #nk .nk-here .nk-ic{stroke-width:3.5}
  #nk .nk-b{flex:none;font-size:calc(var(--u)*25);font-weight:600}
  #nk .b-ane{color:var(--ane)} #nk .b-op{color:var(--op)} #nk .b-usk{color:var(--usk)} #nk .b-tsk{color:var(--tsk)} #nk .b-stod{color:var(--stod)} #nk .b-other{color:var(--sub)}
  #nk .nk-time{white-space:nowrap;font-size:calc(var(--u)*25);color:var(--sub)}
  #nk .nk-sub{grid-column:3;font-size:calc(var(--u)*25);line-height:1.2}
  #nk .nk-lun{font-weight:700;margin-right:.5em}
  /* pools are narrow: lunch and notes use the full width, so a lunch stays on one line */
  #nk .nk-pool .nk-lun{display:block}
  #nk .nk-pool .nk-sub{grid-column:1/-1}
  #nk .nk-none{font-size:calc(var(--u)*28);color:var(--sub)}
  /* finished or empty: fade, but switch secondary text to full ink first so it stays readable */
  #nk .nk-room.done,#nk .nk-p.left,#nk .nk-room.empty{--sub:var(--text);--ane:var(--text);--op:var(--text);--usk:var(--text);--tsk:var(--text);--stod:var(--text);--here:var(--text);opacity:.78}
  #nk .nk-pools{columns:3;column-gap:calc(var(--u)*28)}
  #nk .nk-pool{break-inside:avoid;padding-bottom:calc(var(--u)*18);display:flex;flex-direction:column;gap:calc(var(--u)*4)}
  #nk .nk-pool h3{font-size:calc(var(--u)*28);font-weight:700;line-height:1.1;border-bottom:calc(var(--u)*3) solid var(--text);padding-bottom:calc(var(--u)*6);margin-bottom:calc(var(--u)*4)}
  #nk .nk-pool .nk-n{font-size:calc(var(--u)*31)}
  #nk .nk-abs{display:flex;align-items:baseline;gap:calc(var(--u)*16);margin-top:auto;font-size:calc(var(--u)*27)}
  #nk .nk-at{flex:none;font-weight:700}
  #nk .nk-al{color:var(--sub)}
  #nk .nk-msg{position:absolute;inset:0;display:grid;place-content:center;text-align:center;padding:10%;color:var(--sub)}
  #nk .nk-msg h1{font-size:calc(var(--u)*56);font-weight:700;color:var(--text);margin:calc(var(--u)*20) 0 calc(var(--u)*12)}
  #nk .nk-msg p{font-size:calc(var(--u)*30);max-width:24em;line-height:1.4}
  #nk .nk-msg .nk-ic.big{width:calc(var(--u)*72);height:calc(var(--u)*72);color:var(--text)}
  /* Day and night text cannot fade into each other without a moment nobody can read, so the new
     light moves down the board as a soft edge: only the lines under that edge are briefly mixed. */
  ::view-transition-old(root){animation:none}
  ::view-transition-new(root){mix-blend-mode:normal;mask:linear-gradient(#000 45%,transparent 49%) 0 0/100% 250% no-repeat;animation:nk-dusk 14s cubic-bezier(.45,0,.3,1) both}
  @keyframes nk-dusk{from{mask-position:0 100%}to{mask-position:0 0}}
  @media (prefers-reduced-motion: reduce){#nk .nk-rooms.swap{animation:none}}
  /* Night: light on dark, so a lit corridor TV doesn't glare at 3 am. The ground stays above black,
     where TV panels lose detail and smear. */
  #nk.night{--band:#313244;--plate:#45475a;--plate-ink:#cdd6f4;--text:#cdd6f4;--sub:#a6adc8;
    --op:#fab387;--ane:#89b4fa;--usk:#94e2d5;--tsk:#a6e3a1;--stod:#cba6f7;--here:#94e2d5;--warn:#f9e2af;--fresh-rgb:249 226 175}
  #nk.night .nk-group .op{background:#563f37;color:var(--op)} #nk.night .nk-group .ane{background:#304160;color:var(--ane)}
  #nk-tg{position:fixed;right:12px;bottom:12px;z-index:2147483647;font:600 13px system-ui;background:#4c4f69;color:#eff1f5;border:0;border-radius:999px;padding:8px 14px;cursor:pointer;opacity:.7}`;

  /* ---------- mount ---------- */
  document.getElementById('nk-style')?.remove();
  document.getElementById('nk')?.remove();
  document.getElementById('nk-tg')?.remove();
  const st = document.createElement('style'); st.id = 'nk-style'; st.textContent = css; document.head.appendChild(st);
  const el = document.createElement('div'); el.id = 'nk'; document.body.appendChild(el);
  const htmlOverflow = document.documentElement.style.overflow;
  document.documentElement.style.overflow = 'hidden'; /* no scrollbar from TESSA's page behind the board */
  if (!KIOSK) {
    const b = document.createElement('button'); b.id = 'nk-tg'; b.textContent = '⇄ TESSA';
    b.onclick = () => { el.style.display = el.style.display === 'none' ? '' : 'none'; };
    document.body.appendChild(b);
  }

  /* ---------- keep on the right day ----------
     Which day TESSA shows is read from the Dagblad header itself, not the URL, so a URL change
     that TESSA ignores is caught. First try TESSA's router; if the page still shows the wrong
     day 30 s later, press TESSA's own day arrow, the same as a person would. Never reloads,
     so the board keeps running. After four quick tries it waits five minutes and tries again, so
     one bad moment at midnight (TESSA still reconnecting) cannot leave yesterday up all day. */
  const MONTHS = ['januari', 'februari', 'mars', 'april', 'maj', 'juni', 'juli', 'augusti', 'september', 'oktober', 'november', 'december'];
  function headerDtm() {
    const m = /(\d{1,2})\s+([a-zåäö]+)\s+(\d{4})/i.exec(txt(document, '.otb-main-name-header'));
    const mi = m ? MONTHS.indexOf(m[2].toLowerCase()) : -1;
    return mi < 0 ? null : Date.UTC(+m[3], mi, +m[1]) / 864e5;
  }
  function targetDtm() {
    const at = mins(NEXT_DAY_AT);
    return todayDtm() + (at > 0 && nowMins(new Date()) >= at ? 1 : 0);
  }
  function ensureToday() {
    if (!AUTO_TODAY) return;
    const want = targetDtm();
    const have = headerDtm() ?? +new URLSearchParams(location.search).get('viewDtm');
    if (state.want !== want) { state.want = want; state.tries = 0; }
    if (have === want) return;
    if (state.tries >= 4) {
      if (Date.now() < state.retryAt) return;
      state.tries = 0;
    }
    state.tries++;
    if (state.tries === 4) state.retryAt = Date.now() + 5 * 60000;
    try {
      if (state.tries === 1 && window.FlowRouter?.setQueryParams) { FlowRouter.setQueryParams({ viewDtm: String(want) }); return; }
    } catch (e) {}
    const step = want - have;
    const arrow = step === 1 ? $('.js-select-next-day') : step === -1 ? $('.js-select-previous-day') : null;
    if (arrow) arrow.click();
    else { try { window.FlowRouter?.setQueryParams?.({ viewDtm: String(want) }); } catch (e) {} }
  }

  /* ---------- live updates ---------- */
  let tmo;
  const update = () => { clearTimeout(tmo); tmo = setTimeout(() => render(parse()), 400); };
  function watch() {
    state.obs?.disconnect();
    const target = $('#otb') || document.body;
    state.obs = new MutationObserver(m => { if (!m.every(x => el.contains(x.target))) { state.lastChange = new Date(); update(); } });
    state.obs.observe(target, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'value'] });
  }

  /* ---------- black box: why did the board stop? ----------
     TESSA reloading itself, someone closing the tab, and the PC sleeping or restarting all look the
     same in the morning: the board is gone. This keeps a heartbeat in localStorage (it survives a
     reload) and, when the page unloads, a note saying so. The next start reads it and shows one line
     for 15 minutes. Nothing leaves the computer. Run __nk.history() in the console for the details. */
  const BB = 'nk-blackbox';
  const bbRead = () => { try { return JSON.parse(localStorage.getItem(BB) || '{}'); } catch (e) { return {}; } };
  const bbSave = o => { try { localStorage.setItem(BB, JSON.stringify(Object.assign(bbRead(), o))); } catch (e) {} };
  const bbStart = Date.now();
  let bbLast = bbStart;
  const bbWhen = t => new Date(t).toLocaleString('sv-SE', { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  function bbBeat() {
    const now = Date.now();
    /* Timers stand still while the PC sleeps, so a long silence between beats means it did. */
    const gaps = now - bbLast > 120000 ? (bbRead().gaps || []).concat({ from: bbLast, to: now }).slice(-10) : undefined;
    bbLast = now;
    bbSave(Object.assign({ beat: now, started: bbStart, end: null }, gaps ? { gaps } : {}));
  }
  const bbHide = () => bbSave({ end: { at: Date.now(), logged: conn().logged, kind: 'unload' } });
  function bbNote() {
    const prev = bbRead();
    if (!prev.beat || (prev.end && prev.end.kind === 'restart')) return;
    const how = !prev.end ? 'datorn eller webbläsaren stängdes av utan förvarning'
      : prev.end.logged === false ? 'TESSA hade loggat ut och sidan laddades om'
      : 'sidan laddades om eller fliken stängdes';
    const gap = (prev.gaps || []).slice(-1)[0];
    const slept = gap && Date.now() - gap.to < 864e5 ? ` Datorn vilade ${bbWhen(gap.from)}–${hm(new Date(gap.to))}.` : '';
    return `Tavlan startades om. Förra körningen stannade ${bbWhen(prev.beat)}: ${how}.${slept}`;
  }
  const note = SHOW_RESTART_NOTE ? bbNote() : '';
  if (note) {
    const nb = document.createElement('div'); nb.id = 'nk-bb'; nb.textContent = note;
    nb.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;padding:6px 12px;font:14px/1.3 system-ui,sans-serif;background:#fff3cd;color:#664d03;text-align:center';
    document.body.appendChild(nb);
    state.timers.push(setTimeout(() => nb.remove(), 15 * 60000));
  }
  addEventListener('pagehide', bbHide);
  bbBeat();

  ensureToday();
  render(parse());
  watch();
  state.timers.push(setInterval(() => { bbBeat(); ensureToday(); if (!state.obs || !document.contains($('#otb'))) watch(); render(parse()); }, 30000));
  addEventListener('resize', fit);

  window.__nk = {
    stop() { bbSave({ end: { at: Date.now(), kind: 'restart' } }); removeEventListener('pagehide', bbHide); document.getElementById('nk-bb')?.remove(); document.documentElement.style.overflow = htmlOverflow; state.timers.forEach(clearInterval); state.obs?.disconnect(); removeEventListener('resize', fit); el.remove(); st.remove(); document.getElementById('nk-tg')?.remove(); },
    data: parse,
    history: bbRead,
  };
  console.log('%cNarkos Dagblad portrait v4.8 running', 'color:#40a02b;font-weight:bold');
})();
