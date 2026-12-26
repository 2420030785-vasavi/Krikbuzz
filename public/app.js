'use strict';

(() => {
  const MATCH_ID = 'demo';
  const $ = (id) => document.getElementById(id);

  let token = '';
  try { token = localStorage.getItem('kb_token') || ''; } catch {}

  let currentUser = null;
  let lastSeq = 0;
  let currentInnings = 1;
  let currentOverKey = '';
  let latestMatch = null;
  let authMode = 'login';
  let ws = null;
  let reconnectDelay = 1000;
  let toastTimer = null;

  function showToast(message, kind = 'info') {
    const el = $('toast');
    if (!message) {
      el.hidden = true;
      return;
    }
    el.textContent = message;
    el.className = 'toast' + (kind === 'error' ? ' error' : kind === 'success' ? ' success' : '');
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 4500);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function dotClass(outcome) {
    if (outcome === 'W') return 'dot oW';
    if (outcome === '6') return 'dot o6';
    if (outcome === '4') return 'dot o4';
    if (outcome === 'Wd' || outcome === 'Nb') return 'dot oExtra';
    return 'dot';
  }

  // ---- Navigation ----
  const tabs = ['live', 'predict', 'chat', 'ask', 'account'];
  function switchTab(name) {
    if (!tabs.includes(name)) return;
    tabs.forEach((t) => {
      const btn = $('tab-' + t);
      const panel = $('panel-' + t);
      const active = t === name;
      btn.classList.toggle('on', active);
      btn.setAttribute('aria-selected', String(active));
      panel.classList.toggle('on', active);
      panel.hidden = !active;
    });
    if (name === 'predict') {
      loadLeaderboard();
      if (currentUser) loadMyPredictions();
    }
    if (name === 'account') {
      loadProfile();
    }
  }

  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });
  $('topUserBtn').addEventListener('click', () => switchTab('account'));

  // ---- API helper ----
  async function api(url, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = 'Bearer ' + token;
    const res = await fetch(url, { ...options, headers });
    let data = {};
    try { data = await res.json(); } catch {}
    return { ok: res.ok, status: res.status, data };
  }

  // ---- Scoreboard & Feed ----
  function updatePredictBanner() {
    if (!latestMatch) return;
    const nextInn = latestMatch.nextOpenInnings || latestMatch.innings || 1;
    const nextOver = latestMatch.nextOpenOver || ((latestMatch.overStarted ? latestMatch.currentOver + 1 : latestMatch.currentOver) || 1);
    $('predictWindowBadge').textContent = `Inn ${nextInn % 2 === 1 ? 1 : 2} · Over ${nextOver}`;
    $('predictStatus').textContent = `Locking when over ${nextOver} begins. Your pick applies to innings #${nextInn}, over ${nextOver}.`;
  }

  function renderMatchHeader(m) {
    latestMatch = m;
    currentInnings = m.innings || 1;
    $('matchTitle').textContent = m.title || 'Deccan Dynamos vs Coastal Comets';
    $('scoreText').textContent = `${m.runs}/${m.wickets}`;
    const dispInn = m.displayInnings || (currentInnings % 2 === 1 ? 1 : 2);
    $('inningsText').textContent = `${m.battingShort || ''} · Innings ${dispInn}${m.cycle > 1 ? ` · Match #${m.cycle}` : ''}`;
    $('oversText').textContent = `${m.overs} / ${m.oversLimit || 20}`;
    $('crrText').textContent = Number(m.runRate || 0).toFixed(2);
    if (m.target) {
      $('targetWrap').hidden = false;
      $('targetText').textContent = String(m.target);
    } else {
      $('targetWrap').hidden = true;
    }
    if (m.striker) $('strikerText').textContent = `${m.striker}*`;
    if (m.bowler) $('bowlerText').textContent = m.bowler;
    updatePredictBanner();
  }

  function renderBall(ball) {
    if (!ball || typeof ball.seq !== 'number' || ball.seq <= lastSeq) return;
    lastSeq = ball.seq;
    $('feedLoading').hidden = true;

    const score = ball.score || {};
    const dispInn = ball.displayInnings || (ball.innings % 2 === 1 ? 1 : 2);
    latestMatch = {
      ...(latestMatch || {}),
      id: MATCH_ID,
      innings: ball.innings,
      displayInnings: dispInn,
      cycle: ball.cycle || Math.ceil(ball.innings / 2),
      battingTeam: ball.battingTeam,
      battingShort: ball.battingShort,
      runs: ball.teamRuns ?? score.runs ?? 0,
      wickets: ball.teamWickets ?? score.wickets ?? 0,
      overs: ball.overs ?? score.overs ?? '0.0',
      oversLimit: 20,
      runRate: ball.runRate ?? score.runRate ?? 0,
      target: ball.target ?? score.target ?? null,
      currentOver: ball.inningsEnded ? 1 : (ball.overCompleted ? ball.over + 1 : ball.over),
      overStarted: !ball.inningsEnded && !ball.overCompleted,
      nextOpenInnings: ball.inningsEnded ? ball.innings + 1 : ball.innings,
      nextOpenOver: ball.inningsEnded ? 1 : ball.over + 1,
      striker: ball.batter,
      bowler: ball.bowler,
    };
    renderMatchHeader(latestMatch);

    // Over dots
    const overKey = `${ball.innings}-${ball.over}`;
    if (overKey !== currentOverKey) {
      currentOverKey = overKey;
      $('overDots').replaceChildren();
      $('overStripLabel').textContent = `OVER ${ball.over}`;
    }
    $('overDots').append(el('span', dotClass(ball.outcome), ball.outcome));

    // Feed item
    const li = el('li', ball.outcome === 'W' ? 'highlight-W' : ball.outcome === '6' ? 'highlight-6' : ball.outcome === '4' ? 'highlight-4' : '');
    li.id = `ball-${ball.seq}`;
    const dot = el('span', dotClass(ball.outcome), ball.outcome);
    const body = el('div', 'ball-body');
    const meta = el('div', 'ball-meta');
    meta.append(el('strong', '', ball.overLabel));
    meta.append(el('span', '', `· ${ball.batter} vs ${ball.bowler}`));
    const badge = el('span', 'src-badge' + (ball.commentarySource === 'ai' ? ' ai' : ''), ball.commentarySource === 'ai' ? 'AI' : 'LIVE');
    badge.id = `badge-${ball.seq}`;
    meta.append(badge);
    const txt = el('div', 'ball-text', ball.commentary || '');
    txt.id = `text-${ball.seq}`;
    body.append(meta, txt);
    li.append(dot, body);
    const feed = $('ballFeed');
    feed.prepend(li);
    while (feed.children.length > 80) feed.lastChild.remove();
  }

  function renderScorecard(card) {
    if (!card) return;
    const batBody = $('battersBody');
    batBody.replaceChildren();
    if (!card.batters?.length) {
      const tr = el('tr');
      const td = el('td', 'muted', 'No batter data yet.');
      td.colSpan = 6;
      tr.append(td);
      batBody.append(tr);
    } else {
      for (const b of card.batters) {
        const tr = el('tr');
        tr.append(el('td', '', `${b.name}${b.out ? '' : '*'}`));
        tr.append(el('td', '', b.runs));
        tr.append(el('td', '', b.balls));
        tr.append(el('td', '', b.fours));
        tr.append(el('td', '', b.sixes));
        tr.append(el('td', '', b.strikeRate));
        batBody.append(tr);
      }
    }

    const bowlBody = $('bowlersBody');
    bowlBody.replaceChildren();
    if (!card.bowlers?.length) {
      const tr = el('tr');
      const td = el('td', 'muted', 'No bowler data yet.');
      td.colSpan = 5;
      tr.append(td);
      bowlBody.append(tr);
    } else {
      for (const bw of card.bowlers) {
        const tr = el('tr');
        tr.append(el('td', '', bw.name));
        tr.append(el('td', '', bw.overs));
        tr.append(el('td', '', bw.runs));
        tr.append(el('td', '', bw.wickets));
        tr.append(el('td', '', bw.economy));
        bowlBody.append(tr);
      }
    }
  }

  $('toggleScorecardBtn').addEventListener('click', async () => {
    const drawer = $('scorecardDrawer');
    const opening = drawer.hidden;
    drawer.hidden = !opening;
    $('toggleScorecardBtn').setAttribute('aria-expanded', String(opening));
    if (opening) {
      const { ok, data } = await api(`/api/matches/${MATCH_ID}`);
      if (ok && data.scorecard) renderScorecard(data.scorecard);
    }
  });

  // ---- Leaderboard & Predictions ----
  function renderLeaderboard(rows) {
    const ul = $('leaderboardList');
    ul.replaceChildren();
    if (!rows || rows.length === 0) {
      ul.append(el('li', 'muted', 'No predictions scored yet. Make the first pick!'));
      return;
    }
    rows.forEach((r) => {
      const li = el('li');
      const left = el('div', 'leader-left');
      const rankCls = r.rank === 1 ? 'rank-badge rank-1' : r.rank === 2 ? 'rank-badge rank-2' : r.rank === 3 ? 'rank-badge rank-3' : 'rank-badge';
      left.append(el('span', rankCls, r.rank));
      left.append(el('span', 'leader-name', r.name));
      const right = el('strong', 'gold', `${r.points} pts`);
      li.append(left, right);
      ul.append(li);
    });
  }

  async function loadLeaderboard() {
    const { ok, data } = await api(`/api/matches/${MATCH_ID}/leaderboard`);
    if (ok) renderLeaderboard(data.leaderboard);
  }

  async function loadMyPredictions() {
    if (!token) {
      $('myPredictionsCard').hidden = true;
      return;
    }
    const { ok, data } = await api(`/api/matches/${MATCH_ID}/predictions/me`);
    if (!ok) {
      $('myPredictionsCard').hidden = true;
      return;
    }
    $('myPredictionsCard').hidden = false;
    const ul = $('myPredictionsList');
    ul.replaceChildren();
    const list = data.predictions || [];
    if (!list.length) {
      ul.append(el('li', 'muted', 'No picks yet. Choose a bucket above!'));
      return;
    }
    list.slice(0, 8).forEach((p) => {
      const li = el('li');
      const label = `Inn ${p.innings} · Over ${p.over} → ${p.bucket}`;
      li.append(el('span', '', label));
      if (p.status === 'settled') {
        const badge = el('span', p.points === 10 ? 'pill gold-pill' : 'pill', `${p.actualRuns} runs (+${p.points})`);
        li.append(badge);
      } else {
        li.append(el('span', 'pill', 'Pending'));
      }
      ul.append(li);
    });
  }

  document.querySelectorAll('.bucket-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!currentUser) {
        showToast('Log in on the Account tab to make predictions.', 'error');
        switchTab('account');
        return;
      }
      if (!latestMatch) return;
      const innings = latestMatch.nextOpenInnings || latestMatch.innings || 1;
      const over = latestMatch.nextOpenOver || ((latestMatch.overStarted ? latestMatch.currentOver + 1 : latestMatch.currentOver) || 1);
      const bucket = btn.dataset.bucket;
      btn.disabled = true;
      const { ok, data } = await api(`/api/matches/${MATCH_ID}/predictions`, {
        method: 'POST',
        body: JSON.stringify({ innings, over, bucket }),
      });
      btn.disabled = false;
      if (ok) {
        showToast(`Saved: Over ${over} → ${bucket} runs`, 'success');
        loadMyPredictions();
        loadProfile();
      } else {
        showToast(data.error || 'Could not save prediction.', 'error');
      }
    });
  });

  // ---- Chat ----
  function renderChatMessage(m) {
    const ul = $('chatList');
    const empty = ul.querySelector('.empty-chat');
    if (empty) empty.remove();
    const li = el('li');
    li.append(el('span', 'chat-author', m.name));
    li.append(el('span', '', m.text));
    ul.prepend(li);
    while (ul.children.length > 60) ul.lastChild.remove();
  }

  function renderChatHistory(messages) {
    const ul = $('chatList');
    ul.replaceChildren();
    if (!messages || !messages.length) {
      ul.append(el('li', 'empty-state empty-chat', 'No messages yet. Start the cheer!'));
      return;
    }
    messages.forEach(renderChatMessage);
  }

  $('chatInput').addEventListener('input', () => {
    $('chatCount').textContent = `${$('chatInput').value.length}/300`;
  });

  async function sendChat() {
    if (!currentUser) {
      showToast('Log in to join the fan chat.', 'error');
      switchTab('account');
      return;
    }
    const text = $('chatInput').value.trim();
    if (!text) return;
    $('chatSendBtn').disabled = true;
    const { ok, data } = await api(`/api/matches/${MATCH_ID}/chat`, {
      method: 'POST',
      body: JSON.stringify({ text }),
    });
    $('chatSendBtn').disabled = false;
    if (ok) {
      $('chatInput').value = '';
      $('chatCount').textContent = '0/300';
    } else {
      showToast(data.error || 'Message could not be sent.', 'error');
    }
  }
  $('chatSendBtn').addEventListener('click', sendChat);
  $('chatInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendChat(); });

  // ---- Ask the match ----
  async function askQuestion(prefill) {
    if (!currentUser) {
      showToast('Log in to ask the match.', 'error');
      switchTab('account');
      return;
    }
    const question = (prefill ?? $('askInput').value).trim();
    if (!question) return;
    $('askSendBtn').disabled = true;
    const { ok, data } = await api(`/api/matches/${MATCH_ID}/ask`, {
      method: 'POST',
      body: JSON.stringify({ question }),
    });
    $('askSendBtn').disabled = false;
    if (!ok) {
      showToast(data.error || 'Could not answer right now.', 'error');
      return;
    }
    $('askInput').value = '';
    const ul = $('askList');
    const li = el('li');
    const qRow = el('div', 'qa-q');
    qRow.append(el('span', '', question + ' '));
    const src = data.source || 'facts';
    qRow.append(el('span', 'src-badge ' + src, src === 'refusal' ? 'Guardrail' : src === 'ai' ? 'AI' : 'Facts'));
    li.append(qRow, el('div', 'qa-a', data.answer));
    ul.prepend(li);
    while (ul.children.length > 25) ul.lastChild.remove();
  }
  $('askSendBtn').addEventListener('click', () => askQuestion());
  $('askInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') askQuestion(); });
  document.querySelectorAll('.chip-btn').forEach((btn) => {
    btn.addEventListener('click', () => askQuestion(btn.dataset.q));
  });

  // ---- Auth & Account ----
  function setAuthMode(mode) {
    authMode = mode;
    $('modeLoginBtn').classList.toggle('on', mode === 'login');
    $('modeSignupBtn').classList.toggle('on', mode === 'signup');
    $('nameField').hidden = mode !== 'signup';
    $('authSubmitBtn').textContent = mode === 'signup' ? 'Create account' : 'Log in';
    $('authPassword').autocomplete = mode === 'signup' ? 'new-password' : 'current-password';
  }
  $('modeLoginBtn').addEventListener('click', () => setAuthMode('login'));
  $('modeSignupBtn').addEventListener('click', () => setAuthMode('signup'));

  function renderProfile(data) {
    currentUser = data ? (data.user || data) : null;
    const signedIn = Boolean(currentUser);
    $('profileCard').hidden = !signedIn;
    $('authCard').hidden = signedIn;
    $('adminPanel').hidden = !(signedIn && currentUser.role === 'admin');
    $('topUserBtn').textContent = signedIn ? currentUser.name : 'Log in';

    if (signedIn) {
      $('profileAvatar').textContent = (currentUser.name || '?')[0].toUpperCase();
      $('profileName').textContent = currentUser.name;
      $('profileEmail').textContent = currentUser.email;
      $('profileRole').textContent = currentUser.role;
      $('statPoints').textContent = String(data.points ?? 0);
      $('statExact').textContent = String(data.exact ?? 0);
      $('statTotal').textContent = String(data.total ?? 0);
    }
  }

  async function loadProfile() {
    if (!token) {
      renderProfile(null);
      return;
    }
    const { ok, status, data } = await api(`/api/auth/me?matchId=${MATCH_ID}`);
    if (ok) {
      renderProfile(data);
    } else if (status === 401) {
      token = '';
      try { localStorage.removeItem('kb_token'); } catch {}
      renderProfile(null);
    }
  }

  $('authForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = $('authEmail').value.trim();
    const password = $('authPassword').value;
    const name = $('authName').value.trim();
    const url = authMode === 'signup' ? '/api/auth/signup' : '/api/auth/login';
    const body = authMode === 'signup' ? { email, password, name } : { email, password };

    $('authSubmitBtn').disabled = true;
    const { ok, data } = await api(url, { method: 'POST', body: JSON.stringify(body) });
    $('authSubmitBtn').disabled = false;

    if (!ok) {
      showToast(data.error || 'Authentication failed.', 'error');
      return;
    }
    token = data.token;
    try { localStorage.setItem('kb_token', token); } catch {}
    $('authPassword').value = '';
    showToast(`Welcome, ${data.user.name}!`, 'success');
    await loadProfile();
    await loadMyPredictions();
  });

  $('logoutBtn').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
    token = '';
    try { localStorage.removeItem('kb_token'); } catch {}
    renderProfile(null);
    $('myPredictionsCard').hidden = true;
    showToast('Logged out.', 'info');
  });

  // Admin simulate buttons
  document.querySelectorAll('[data-sim]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const outcome = btn.dataset.sim || undefined;
      btn.disabled = true;
      const { ok, data } = await api(`/api/matches/${MATCH_ID}/simulate`, {
        method: 'POST',
        body: JSON.stringify(outcome ? { outcome } : {}),
      });
      btn.disabled = false;
      if (!ok) {
        showToast(data.error || 'Simulate failed.', 'error');
      } else {
        showToast(`Bowled ${data.balls[0]?.outcome || 'ball'}`, 'success');
      }
    });
  });

  // ---- Initial Load & WebSocket ----
  async function hydrate() {
    try {
      const { ok, data } = await api(`/api/matches/${MATCH_ID}`);
      if (ok && data.match) {
        renderMatchHeader(data.match);
        renderScorecard(data.scorecard);
        (data.recentBalls || []).forEach(renderBall);
        renderLeaderboard(data.leaderboard);
        renderChatHistory(data.chat);
      }
    } catch {
      $('feedLoading').textContent = 'Could not load match snapshot. Retrying via live stream…';
    }
  }

  function connectWS() {
    const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    const wsUrl = `${proto}${location.host}/ws?matchId=${encodeURIComponent(MATCH_ID)}&since=${lastSeq}`;
    const chip = $('connStatus');
    chip.textContent = lastSeq > 0 ? 'Syncing' : 'Connecting';
    chip.className = 'conn-chip warn';

    ws = new WebSocket(wsUrl);
    ws.onopen = () => {
      reconnectDelay = 1000;
      chip.textContent = 'Connected';
      chip.className = 'conn-chip ok';
    };
    ws.onmessage = (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.type === 'ball') {
        renderBall(msg);
      } else if (msg.type === 'commentary') {
        const txt = $('text-' + msg.seq);
        const badge = $('badge-' + msg.seq);
        if (txt) txt.textContent = msg.text;
        if (badge) {
          badge.textContent = 'AI';
          badge.className = 'src-badge ai';
        }
      } else if (msg.type === 'over_complete') {
        if (msg.leaderboard) renderLeaderboard(msg.leaderboard);
        if (currentUser) loadMyPredictions();
        if (currentUser) loadProfile();
      } else if (msg.type === 'leaderboard') {
        renderLeaderboard(msg.leaderboard);
      } else if (msg.type === 'chat_history') {
        renderChatHistory(msg.messages);
      } else if (msg.type === 'chat') {
        renderChatMessage(msg);
      }
    };
    ws.onclose = () => {
      chip.textContent = 'Reconnecting';
      chip.className = 'conn-chip warn';
      setTimeout(connectWS, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 1.5, 8000);
    };
  }

  (async () => {
    await Promise.all([loadProfile(), hydrate()]);
    connectWS();
  })();
})();
