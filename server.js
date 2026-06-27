<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<title>GoElektrik Power — Control Room</title>
<link rel="manifest" href="/manifest-owner.webmanifest" />
<meta name="theme-color" content="#0e1726" />
<link rel="apple-touch-icon" href="/icon-192.png" />
<meta name="apple-mobile-web-app-capable" content="yes" />
<meta name="mobile-web-app-capable" content="yes" />
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
<meta name="apple-mobile-web-app-title" content="GoElektrik" />
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Space+Grotesk:wght@500;600;700&display=swap" rel="stylesheet" />
<style>
  :root{
    --canvas:#e9edf2;
    --ink:#0e1726;
    --ink-soft:#475569;
    --line:#d6dde6;
    --card:#ffffff;
    --energy:#f59300;       /* electric amber */
    --ok:#10b981;
    --low:#f59e0b;
    --out:#ef4444;
    --off:#64748b;
    --radius:16px;
    --shadow:0 1px 2px rgba(14,23,38,.06), 0 8px 24px rgba(14,23,38,.06);
  }
  *{box-sizing:border-box}
  html,body{margin:0}
  body{
    font-family:Inter,system-ui,sans-serif;
    background:var(--canvas);
    color:var(--ink);
    -webkit-font-smoothing:antialiased;
    min-height:100vh;
  }
  .num{font-family:"Space Grotesk",Inter,sans-serif;font-feature-settings:"tnum" 1;}

  /* ---------- top bar ---------- */
  header{
    background:var(--ink);
    color:#fff;
    padding:14px 18px;
    display:flex;align-items:center;gap:10px;
    position:sticky;top:0;z-index:20;
    padding-top:max(14px,env(safe-area-inset-top));
  }
  .bolt{width:26px;height:26px;flex:none;color:var(--energy)}
  .brand{font-family:"Space Grotesk";font-weight:700;font-size:17px;letter-spacing:-.01em}
  .brand small{display:block;font-family:Inter;font-weight:400;font-size:11px;color:#9aa6b6;letter-spacing:.02em}
  header .spacer{flex:1}
  .who{font-size:13px;color:#c7cfda}
  .link-btn{background:none;border:none;color:#9aa6b6;font:inherit;font-size:13px;cursor:pointer;padding:6px 8px;border-radius:8px}
  .link-btn:hover{color:#fff;background:rgba(255,255,255,.08)}

  main{max-width:880px;margin:0 auto;padding:18px 16px 80px;}

  /* ---------- summary strip ---------- */
  .summary{
    display:flex;gap:10px;margin-bottom:16px;flex-wrap:wrap;
  }
  .stat{
    background:var(--card);border:1px solid var(--line);border-radius:12px;
    padding:10px 14px;flex:1;min-width:90px;
  }
  .stat .v{font-family:"Space Grotesk";font-weight:700;font-size:22px;line-height:1}
  .stat .l{font-size:11px;color:var(--ink-soft);margin-top:4px;text-transform:uppercase;letter-spacing:.04em}
  .stat.alert .v{color:var(--out)}

  .toolbar{display:flex;align-items:center;justify-content:space-between;margin-bottom:14px}
  .toolbar h2{font-family:"Space Grotesk";font-size:15px;margin:0;letter-spacing:.02em;color:var(--ink-soft);text-transform:uppercase}

  /* ---------- buttons ---------- */
  .btn{
    font:inherit;font-weight:600;font-size:14px;border-radius:10px;border:1px solid var(--line);
    background:var(--card);color:var(--ink);padding:9px 14px;cursor:pointer;
    display:inline-flex;align-items:center;gap:7px;transition:transform .05s, background .15s;
  }
  .btn:active{transform:translateY(1px)}
  .btn.primary{background:var(--energy);border-color:var(--energy);color:#231600}
  .btn.primary:hover{filter:brightness(1.03)}
  .btn.ghost{background:transparent}
  .btn.danger{color:var(--out);border-color:#f3c2c2}
  .btn.sm{padding:7px 11px;font-size:13px;border-radius:9px}
  .btn:disabled{opacity:.5;cursor:not-allowed}

  /* ---------- room cards ---------- */
  .rooms{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:14px}
  .room{
    position:relative;background:var(--card);border:1px solid var(--line);
    border-radius:var(--radius);box-shadow:var(--shadow);overflow:hidden;
  }
  .room .spine{position:absolute;left:0;top:0;bottom:0;width:4px;background:var(--off)}
  .room.s-ok .spine{background:var(--ok)} .room.s-low .spine{background:var(--low)} .room.s-out .spine{background:var(--out)}
  /* live current pulse on powered rooms */
  .room.live::after{
    content:"";position:absolute;left:4px;right:0;top:0;height:2px;
    background:linear-gradient(90deg,transparent, var(--energy), transparent);
    background-size:50% 100%;background-repeat:no-repeat;
    animation:flow 2.4s linear infinite;
  }
  @keyframes flow{from{background-position:-50% 0}to{background-position:150% 0}}
  @media (prefers-reduced-motion: reduce){.room.live::after{animation:none;opacity:.5}}

  .room .body{padding:16px 16px 14px 18px}
  .room .top{display:flex;justify-content:space-between;align-items:flex-start;gap:8px}
  .room .name{font-family:"Space Grotesk";font-weight:600;font-size:17px;margin:0}
  .pill{font-size:11px;font-weight:600;padding:3px 9px;border-radius:999px;white-space:nowrap}
  .pill.on{background:#dcfce7;color:#047857} .pill.off{background:#eef1f4;color:var(--off)}

  .balance{margin:12px 0 4px}
  .balance .v{font-family:"Space Grotesk";font-weight:700;font-size:34px;line-height:1}
  .balance .u{font-size:14px;color:var(--ink-soft);font-weight:500;margin-left:4px}
  .s-ok .balance .v{color:var(--ink)} .s-low .balance .v{color:var(--low)} .s-out .balance .v{color:var(--out)}
  .statusline{font-size:12.5px;color:var(--ink-soft);margin-bottom:12px;min-height:18px}
  .statusline b{color:var(--ink)}
  .liveload{font-size:12px;color:var(--energy);font-weight:600;margin:-6px 0 12px}
  .predict{font-size:12px;color:var(--ink-soft);margin:-6px 0 12px;font-weight:500}
  .predict.dim{opacity:.55;font-style:italic;font-weight:400}

  .tenant{font-size:13px;color:var(--ink-soft);border-top:1px dashed var(--line);padding-top:11px;margin-top:2px}
  .tenant .n{color:var(--ink);font-weight:500}
  .tenant .none{color:var(--off)}

  .actions{display:flex;flex-wrap:wrap;gap:7px;margin-top:13px}
  .meta{font-size:11px;color:#94a3b8;margin-top:11px;display:flex;justify-content:space-between;align-items:center;gap:8px}
  .icowrap{display:flex;gap:4px}
  .iconbtn{border:none;background:none;color:#94a3b8;cursor:pointer;padding:4px;border-radius:6px;line-height:0}
  .iconbtn:hover{background:#f1f4f8;color:var(--ink)}
  .iconbtn svg{width:17px;height:17px}

  .empty{
    background:var(--card);border:1px dashed var(--line);border-radius:var(--radius);
    padding:46px 24px;text-align:center;color:var(--ink-soft);
  }
  .empty h3{font-family:"Space Grotesk";color:var(--ink);margin:0 0 6px}

  /* ---------- login ---------- */
  .auth-wrap{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px}
  .auth{background:var(--card);border:1px solid var(--line);border-radius:20px;box-shadow:var(--shadow);
    width:100%;max-width:380px;padding:30px 26px}
  .auth .logo{display:flex;align-items:center;gap:9px;margin-bottom:22px}
  .auth .logo .bolt{color:var(--energy)}
  .auth h1{font-family:"Space Grotesk";font-size:20px;margin:0;letter-spacing:-.01em}
  .auth p.sub{margin:2px 0 0;font-size:13px;color:var(--ink-soft)}
  label{display:block;font-size:12.5px;font-weight:500;color:var(--ink-soft);margin:14px 0 6px}
  input,select{
    width:100%;font:inherit;font-size:15px;padding:11px 12px;border:1px solid var(--line);
    border-radius:11px;background:#fbfcfd;color:var(--ink);
  }
  input:focus,select:focus{outline:2px solid var(--energy);outline-offset:1px;border-color:transparent}
  .auth .btn{width:100%;justify-content:center;margin-top:20px;padding:12px}
  .auth .toggle{text-align:center;margin-top:16px;font-size:13px;color:var(--ink-soft)}
  .auth .toggle a{color:var(--energy);font-weight:600;cursor:pointer;text-decoration:none}
  .msg{font-size:13px;margin-top:14px;padding:10px 12px;border-radius:10px;display:none}
  .msg.err{display:block;background:#fef2f2;color:#b91c1c;border:1px solid #fecaca}
  .msg.ok{display:block;background:#ecfdf5;color:#047857;border:1px solid #a7f3d0}

  /* ---------- modal ---------- */
  .overlay{position:fixed;inset:0;background:rgba(14,23,38,.45);display:none;align-items:flex-end;justify-content:center;z-index:50;padding:0}
  .overlay.show{display:flex}
  @media(min-width:560px){.overlay{align-items:center;padding:24px}}
  .modal{background:var(--card);width:100%;max-width:440px;border-radius:20px 20px 0 0;
    padding:22px 22px 26px;box-shadow:0 -10px 40px rgba(0,0,0,.2);max-height:92vh;overflow:auto}
  @media(min-width:560px){.modal{border-radius:20px}}
  .modal h3{font-family:"Space Grotesk";margin:0 0 4px;font-size:18px}
  .modal .desc{font-size:13px;color:var(--ink-soft);margin:0 0 16px}
  .modal .row{display:flex;gap:10px;margin-top:18px}
  .ins-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:18px}
  .ins-stat{background:var(--surface-2,#f5f6f8);border:1px solid var(--line);border-radius:12px;padding:12px 14px}
  .ins-stat .v{font-family:"Space Grotesk";font-size:19px;font-weight:700;color:var(--ink)}
  .ins-stat .l{font-size:11.5px;color:var(--ink-soft);margin-top:2px}
  .ins-head{font-family:"Space Grotesk";font-size:13px;text-transform:uppercase;letter-spacing:.03em;color:var(--ink-soft);margin:4px 0 8px}
  .ins-alerts{display:flex;flex-direction:column;gap:7px;max-height:230px;overflow:auto}
  .ins-alert{display:flex;align-items:flex-start;gap:9px;font-size:13.5px;color:var(--ink);background:var(--surface-2,#f5f6f8);border:1px solid var(--line);border-radius:10px;padding:9px 11px}
  .ins-alert .d{width:9px;height:9px;border-radius:50%;margin-top:4px;flex:none}
  .ins-ok{font-size:13.5px;color:#1a7f5a;background:rgba(26,127,90,.08);border:1px solid rgba(26,127,90,.25);border-radius:10px;padding:11px 13px}
  .modal .row .btn{flex:1;justify-content:center;padding:12px}
  .preview{background:#fff7ec;border:1px solid #fde4bf;border-radius:11px;padding:11px 13px;
    font-size:14px;margin-top:12px;color:#92400e}
  .preview b{font-family:"Space Grotesk";font-size:17px}
  .cred{background:#0e1726;color:#fff;border-radius:12px;padding:16px;margin:14px 0}
  .cred .k{font-size:11px;color:#9aa6b6;text-transform:uppercase;letter-spacing:.05em;margin-top:10px}
  .cred .k:first-child{margin-top:0}
  .cred .val{font-family:"Space Grotesk";font-size:20px;font-weight:600;display:flex;align-items:center;justify-content:space-between;gap:10px}
  .copy{background:rgba(255,255,255,.12);border:none;color:#fff;font:inherit;font-size:12px;padding:5px 9px;border-radius:7px;cursor:pointer}
  .copy:hover{background:rgba(255,255,255,.22)}
  .hint{font-size:12px;color:var(--ink-soft);margin-top:8px}
  details.adv{margin-top:16px;border-top:1px solid var(--line);padding-top:6px}
  details.adv summary{font-size:13px;color:var(--energy);font-weight:600;cursor:pointer;padding:8px 0;list-style:none}
  details.adv summary::-webkit-details-marker{display:none}

  .toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%) translateY(20px);
    background:var(--ink);color:#fff;padding:12px 18px;border-radius:12px;font-size:14px;
    opacity:0;transition:.25s;z-index:80;box-shadow:var(--shadow);pointer-events:none}
  .toast.show{opacity:1;transform:translateX(-50%) translateY(0)}
</style>
</head>
<body>

<!-- =================== LOGIN =================== -->
<div id="loginView" class="auth-wrap">
  <div class="auth">
    <div class="logo">
      <svg class="bolt" viewBox="0 0 24 24" fill="currentColor"><path d="M13 2 4.5 13.5H11l-1.5 8.5L20 9.5h-6.5L13 2z"/></svg>
      <div><h1>GoElektrik Power</h1><p class="sub" id="authSub">Owner sign in</p></div>
    </div>
    <label for="u">Username</label>
    <input id="u" autocomplete="username" />
    <label for="p" id="pLabel">Password</label>
    <input id="p" type="password" autocomplete="current-password" />
    <button class="btn primary" id="authBtn" onclick="doAuth()">Sign in</button>
    <div class="msg" id="authMsg"></div>
    <div class="toggle" id="authToggle">
      First time here? <a onclick="toggleSetup(true)">Create your owner account</a>
    </div>
  </div>
</div>

<!-- =================== APP =================== -->
<div id="appView" style="display:none">
  <header>
    <svg class="bolt" viewBox="0 0 24 24" fill="currentColor"><path d="M13 2 4.5 13.5H11l-1.5 8.5L20 9.5h-6.5L13 2z"/></svg>
    <div class="brand">GoElektrik Power<small>Control Room</small></div>
    <div class="spacer"></div>
    <span class="who" id="who"></span>
    <button class="link-btn" onclick="logout()">Sign out</button>
  </header>

  <main>
    <div class="summary" id="summary"></div>
    <div class="toolbar">
      <h2>Rooms</h2>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn sm" onclick="openInsights()">📊 Insights</button>
        <button class="btn sm" onclick="openTuyaSetup()">🔌 Connect device</button>
        <button class="btn sm" onclick="openPaymentSetup()">💳 Payment</button>
        <button class="btn primary sm" onclick="openRoomForm()">+ Add room</button>
      </div>
    </div>
    <div class="rooms" id="rooms"></div>
  </main>
</div>

<!-- modal + toast -->
<div class="overlay" id="overlay" onclick="if(event.target===this)closeModal()">
  <div class="modal" id="modal"></div>
</div>
<div class="toast" id="toast"></div>

<script>
const $ = (s,el=document)=>el.querySelector(s);
let TOKEN = (()=>{ try{return localStorage.getItem('ge_token')||''}catch{return ''} })();
let SETUP_MODE = false;
let ROOMS = [];

function saveToken(t){ TOKEN=t; try{localStorage.setItem('ge_token',t)}catch{} }
function clearToken(){ TOKEN=''; try{localStorage.removeItem('ge_token')}catch{} }

const idr = n => 'Rp ' + new Intl.NumberFormat('id-ID').format(Math.round(n||0));
const kwh = n => Number(n||0).toFixed(2);
const fmtDate = iso => new Date(iso).toLocaleDateString('en-GB',{day:'numeric',month:'short',year:'numeric'});
const esc = s => String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));

async function api(method, path, body){
  let res;
  try{
    res = await fetch(path,{
      method,
      headers:{'Content-Type':'application/json', ...(TOKEN?{Authorization:'Bearer '+TOKEN}:{})},
      body: body?JSON.stringify(body):undefined
    });
  }catch(e){ throw new Error("Can't reach the server. Is the backend running?"); }
  let data={}; try{ data = await res.json(); }catch{}
  if(res.status===401){ logout(); throw new Error(data.error||'Session expired — sign in again'); }
  if(!res.ok) throw new Error(data.error||'Something went wrong');
  return data;
}

/* ---------------- auth ---------------- */
function toggleSetup(on){
  SETUP_MODE=on;
  $('#authSub').textContent = on?'Create owner account':'Owner sign in';
  $('#authBtn').textContent = on?'Create account':'Sign in';
  $('#pLabel').textContent  = on?'Choose a password':'Password';
  $('#p').setAttribute('autocomplete', on?'new-password':'current-password');
  $('#authToggle').innerHTML = on
    ? `Already set up? <a onclick="toggleSetup(false)">Sign in instead</a>`
    : `First time here? <a onclick="toggleSetup(true)">Create your owner account</a>`;
  showAuthMsg('');
}
function showAuthMsg(text, ok){
  const m=$('#authMsg'); m.className='msg'+(text?(ok?' ok':' err'):''); m.textContent=text;
}
async function doAuth(){
  const username=$('#u').value.trim(), password=$('#p').value;
  if(!username||!password){ showAuthMsg('Enter a username and password.'); return; }
  $('#authBtn').disabled=true;
  try{
    if(SETUP_MODE){
      await api('POST','/api/owner/setup',{username,password});
      showAuthMsg('Account created. Signing you in…', true);
    }
    const r = await api('POST','/api/owner/login',{username,password});
    saveToken(r.token);
    enterApp(r.username);
  }catch(e){ showAuthMsg(e.message); }
  finally{ $('#authBtn').disabled=false; }
}
function enterApp(name){
  $('#loginView').style.display='none';
  $('#appView').style.display='block';
  $('#who').textContent = name||'';
  loadRooms();
}
function logout(){
  clearToken();
  $('#appView').style.display='none';
  $('#loginView').style.display='flex';
  $('#u').value=''; $('#p').value=''; showAuthMsg('');
}

/* ---------------- rooms ---------------- */
async function loadRooms(){
  try{
    const {rooms} = await api('GET','/api/owner/rooms');
    ROOMS = rooms; render();
  }catch(e){ toast(e.message); }
}
function render(){
  // summary
  const total=ROOMS.length, out=ROOMS.filter(r=>r.status==='out').length, low=ROOMS.filter(r=>r.status==='low').length;
  $('#summary').innerHTML = total ? `
    <div class="stat"><div class="v num">${total}</div><div class="l">Rooms</div></div>
    <div class="stat${low?' ':''}"><div class="v num" style="color:${low?'var(--low)':'inherit'}">${low}</div><div class="l">Running low</div></div>
    <div class="stat${out?' alert':''}"><div class="v num">${out}</div><div class="l">Out of power</div></div>` : '';

  const wrap=$('#rooms');
  if(!total){
    wrap.innerHTML = `<div class="empty"><h3>No rooms yet</h3>
      <p>Add your first room and link its Tuya breaker to start tracking electricity.</p>
      <button class="btn primary" style="margin-top:14px" onclick="openRoomForm()">+ Add room</button></div>`;
    return;
  }
  wrap.innerHTML = ROOMS.map(roomCard).join('');
}
function statusText(r){
  if(r.status==='out') return `<b>Out of power</b> — relay off`;
  if(r.status==='low') return `Running low`;
  return r.is_on ? `Powered` : `Power off`;
}
function roomCard(r){
  const live = r.is_on && r.status!=='out' ? ' live':'';
  const t = r.tenant;
  const liveHTML = (r.is_on && r.live_power!=null)
    ? `<div class="liveload">≈ ${Math.round(r.live_power)} W now</div>` : '';
  const tenantHTML = t
    ? `<div class="tenant"><span class="n">${esc(t.name)}</span> · until ${fmtDate(t.rental_end)}</div>`
    : `<div class="tenant"><span class="none">No tenant assigned</span></div>`;
  const tenantActions = t
    ? `<button class="btn sm ghost" onclick="openExtend(${t.id},'${esc(t.name)}')">Extend</button>
       <button class="btn sm ghost" onclick="checkout(${r.id},'${esc(t.name)}')">Check out</button>`
    : `<button class="btn sm ghost" onclick="openAddTenant(${r.id})">Add tenant</button>`;
  return `
  <div class="room s-${r.status}${live}">
    <div class="spine"></div>
    <div class="body">
      <div class="top">
        <h3 class="name">${esc(r.name)}</h3>
        <span class="pill ${r.is_on?'on':'off'}">${r.is_on?'Power on':'Power off'}</span>
      </div>
      <div class="balance"><span class="v num">${kwh(r.balance_kwh)}</span><span class="u">kWh left</span></div>
      <div class="statusline">${statusText(r)} · ${idr(r.price_per_kwh)}/kWh</div>
      ${r.days_left!=null && r.balance_kwh>0 ? `<div class="predict">≈ ${r.days_left} days left at recent usage</div>` : (r.balance_kwh>0 ? `<div class="predict dim">learning usage…</div>` : '')}
      ${liveHTML}
      <div class="actions">
        <button class="btn sm primary" onclick="openTopup(${r.id})">Top up</button>
        <button class="btn sm" onclick="openAddKwh(${r.id})">Add kWh</button>
        <button class="btn sm ghost" onclick="togglePower(${r.id}, ${r.is_on?0:1})">${r.is_on?'Turn off':'Turn on'}</button>
        ${tenantActions}
      </div>
      ${tenantHTML}
      <div class="meta">
        <span>${r.tuya_device_id?('Device '+esc(r.tuya_device_id.slice(0,10))+'…'):'No device linked'}</span>
        <span class="icowrap">
          <button class="iconbtn" title="Room settings" onclick="openRoomForm(${r.id})">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
          </button>
          <button class="iconbtn" title="Delete room" onclick="deleteRoom(${r.id},'${esc(r.name)}')">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/></svg>
          </button>
        </span>
      </div>
    </div>
  </div>`;
}

/* ---------------- modal plumbing ---------------- */
function openModal(html){ $('#modal').innerHTML=html; $('#overlay').classList.add('show'); }
function closeModal(){ $('#overlay').classList.remove('show'); }
function toast(msg){ const t=$('#toast'); t.textContent=msg; t.classList.add('show'); clearTimeout(t._t); t._t=setTimeout(()=>t.classList.remove('show'),2600); }
function roomById(id){ return ROOMS.find(r=>r.id===id); }

/* ---- top up (rupiah) ---- */
function openTopup(id){
  const r=roomById(id);
  openModal(`
    <h3>Top up — ${esc(r.name)}</h3>
    <p class="desc">Enter the rupiah the tenant paid. It converts to kWh at ${idr(r.price_per_kwh)}/kWh.</p>
    <label>Amount paid (Rp)</label>
    <input id="m_idr" type="number" inputmode="numeric" placeholder="e.g. 100000" oninput="topupPreview(${r.price_per_kwh})" />
    <div class="preview" id="m_prev">That adds <b>0.00 kWh</b></div>
    <div class="row">
      <button class="btn ghost" onclick="closeModal()">Cancel</button>
      <button class="btn primary" onclick="submitTopup(${id})">Confirm top up</button>
    </div>`);
}
function topupPreview(price){
  const v=Number($('#m_idr').value||0);
  $('#m_prev').innerHTML = `That adds <b>${kwh(v/price)} kWh</b>`;
}
async function submitTopup(id){
  const idrAmount=Number($('#m_idr').value||0);
  if(idrAmount<=0){ toast('Enter an amount'); return; }
  try{ const r=await api('POST',`/api/owner/rooms/${id}/topup`,{idr_amount:idrAmount});
    closeModal(); toast(`Added ${kwh(r.added_kwh)} kWh`); loadRooms();
  }catch(e){ toast(e.message); }
}

/* ---- add kWh directly ---- */
function openAddKwh(id){
  const r=roomById(id);
  openModal(`
    <h3>Add electricity — ${esc(r.name)}</h3>
    <p class="desc">Add kWh directly to this room (no payment recorded).</p>
    <label>kWh to add</label>
    <input id="m_kwh" type="number" inputmode="decimal" placeholder="e.g. 50" />
    <div class="row">
      <button class="btn ghost" onclick="closeModal()">Cancel</button>
      <button class="btn primary" onclick="submitAddKwh(${id})">Add kWh</button>
    </div>`);
}
async function submitAddKwh(id){
  const v=Number($('#m_kwh').value||0);
  if(v<=0){ toast('Enter a kWh amount'); return; }
  try{ const r=await api('POST',`/api/owner/rooms/${id}/add-electricity`,{kwh:v});
    closeModal(); toast(`Balance now ${kwh(r.balance_kwh)} kWh`); loadRooms();
  }catch(e){ toast(e.message); }
}

/* ---- power toggle ---- */
async function togglePower(id,on){
  try{ await api('POST',`/api/owner/rooms/${id}/switch`,{on:!!on});
    toast(on?'Turning on':'Turning off'); loadRooms();
  }catch(e){ toast(e.message); }
}

/* ---- add tenant ---- */
function openAddTenant(roomId){
  const r=roomById(roomId);
  openModal(`
    <h3>Add tenant — ${esc(r.name)}</h3>
    <p class="desc">Create a login for the person renting this room.</p>
    <label>Tenant name</label>
    <input id="m_name" placeholder="e.g. Budi" />
    <label>Rental length</label>
    <select id="m_months">
      <option value="1">1 month</option><option value="2">2 months</option>
      <option value="3">3 months</option><option value="6">6 months</option>
      <option value="12">12 months</option>
    </select>
    <div class="row">
      <button class="btn ghost" onclick="closeModal()">Cancel</button>
      <button class="btn primary" onclick="submitTenant(${roomId})">Create login</button>
    </div>`);
}
async function submitTenant(roomId){
  const name=$('#m_name').value.trim(), months=$('#m_months').value;
  if(!name){ toast('Enter a name'); return; }
  try{
    const r=await api('POST','/api/owner/tenants',{room_id:roomId,name,months});
    const wa = encodeURIComponent(
      `Halo ${name}! Ini akun listrik kamar Anda di GoElektrik Power.\n\nUsername: ${r.username}\nKode: ${r.code}\n\nLogin untuk cek sisa listrik kapan saja. Top up lewat saya ya. Terima kasih!`);
    openModal(`
      <h3>Login created</h3>
      <p class="desc">Give these to ${esc(name)}. The code is shown only once — copy it now.</p>
      <div class="cred">
        <div class="k">Username</div>
        <div class="val">${esc(r.username)} <button class="copy" onclick="copyText('${esc(r.username)}')">Copy</button></div>
        <div class="k">Access code</div>
        <div class="val">${esc(r.code)} <button class="copy" onclick="copyText('${esc(r.code)}')">Copy</button></div>
      </div>
      <a class="btn primary" style="width:100%;justify-content:center" href="https://wa.me/?text=${wa}" target="_blank" rel="noopener">Send on WhatsApp</a>
      <button class="btn ghost" style="width:100%;justify-content:center;margin-top:8px" onclick="closeModal();loadRooms()">Done</button>`);
  }catch(e){ toast(e.message); }
}

/* ---- extend duration ---- */
function openExtend(tenantId,name){
  openModal(`
    <h3>Extend rental — ${esc(name)}</h3>
    <p class="desc">Add time to this tenant's rental.</p>
    <label>Extend by</label>
    <select id="m_ext">
      <option value="1">1 month</option><option value="2">2 months</option>
      <option value="3">3 months</option><option value="6">6 months</option>
      <option value="12">12 months</option>
    </select>
    <div class="row">
      <button class="btn danger" onclick="endRental(${tenantId},'${esc(name)}')">End rental</button>
      <button class="btn primary" onclick="submitExtend(${tenantId})">Extend</button>
    </div>`);
}
async function submitExtend(id){
  const months=$('#m_ext').value;
  try{ const r=await api('POST',`/api/owner/tenants/${id}/extend`,{months});
    closeModal(); toast(`Now until ${fmtDate(r.rental_end)}`); loadRooms();
  }catch(e){ toast(e.message); }
}
async function endRental(id,name){
  if(!confirm(`End the rental for ${name}? Their login stops working.`)) return;
  try{ await api('DELETE',`/api/owner/tenants/${id}`); closeModal(); toast('Rental ended'); loadRooms(); }
  catch(e){ toast(e.message); }
}

/* ---- add / edit room ---- */
function openRoomForm(id){
  const r = id?roomById(id):null;
  const editing = !!r;
  openModal(`
    <h3>${editing?'Room settings':'Add room'}</h3>
    <p class="desc">${editing?'Update this room and its Tuya device.':'Name the room and set its price. Link the Tuya device below.'}</p>
    <label>Room name</label>
    <input id="r_name" placeholder="e.g. Room 1" value="${editing?esc(r.name):''}" />
    <label>Price per kWh (Rp)</label>
    <input id="r_price" type="number" inputmode="numeric" value="${editing?r.price_per_kwh:1500}" />
    <details class="adv" ${editing?'':'open'}>
      <summary>Link Tuya device</summary>
      <label>Tuya device ID</label>
      <input id="r_dev" placeholder="from the Smart Life app" value="${editing?esc(r.tuya_device_id||''):''}" />
      <label>Switch code <span class="hint">(relay on/off DP)</span></label>
      <input id="r_sw" value="${editing?esc(r.switch_code||'switch'):'switch'}" />
      <label>Energy code <span class="hint">(cumulative kWh DP)</span></label>
      <input id="r_en" value="${editing?esc(r.energy_code||'forward_energy_total'):'forward_energy_total'}" />
      <label>Reading divisor <span class="hint">(raw → kWh; usually 100)</span></label>
      <input id="r_div" type="number" value="${editing?(r.energy_divisor??100):100}" />
    </details>
    <div class="row">
      <button class="btn ghost" onclick="closeModal()">Cancel</button>
      <button class="btn primary" onclick="submitRoom(${id||0})">${editing?'Save':'Add room'}</button>
    </div>`);
}
async function submitRoom(id){
  const payload={
    name:$('#r_name').value.trim(),
    price_per_kwh:Number($('#r_price').value||1500),
    tuya_device_id:$('#r_dev').value.trim()||null,
    switch_code:$('#r_sw').value.trim()||'switch',
    energy_code:$('#r_en').value.trim()||'forward_energy_total',
    energy_divisor:Number($('#r_div').value||100),
  };
  if(!payload.name){ toast('Enter a room name'); return; }
  try{
    if(id) await api('PATCH',`/api/owner/rooms/${id}`,payload);
    else   await api('POST','/api/owner/rooms',payload);
    closeModal(); toast(id?'Room updated':'Room added'); loadRooms();
  }catch(e){ toast(e.message); }
}
async function deleteRoom(id,name){
  if(!confirm(`Delete ${name}? This removes the room and its tenant.`)) return;
  try{ await api('DELETE',`/api/owner/rooms/${id}`); toast('Room deleted'); loadRooms(); }
  catch(e){ toast(e.message); }
}
async function checkout(roomId,name){
  if(!confirm(`Check out ${name}?\n\nThis cuts the power, sets the balance to 0 (any leftover kWh counts as your revenue), and frees the room for the next tenant. This can't be undone.`)) return;
  try{ const r=await api('POST',`/api/owner/rooms/${roomId}/checkout`);
    toast(r.burnt_kwh>0?`Checked out · ${kwh(r.burnt_kwh)} kWh kept`:'Checked out'); loadRooms();
  }catch(e){ toast(e.message); }
}

/* ---------------- Insights (reports + smart alerts) ---------------- */
async function openInsights(){
  openModal(`<h3>Insights</h3><p class="desc">Loading your report…</p>`);
  let data;
  try{ data=await api('GET','/api/owner/insights'); }
  catch(e){ openModal(`<h3>Insights</h3><p class="desc" style="color:var(--out)">${esc(e.message)}</p><div class="row"><button class="btn" onclick="closeModal()">Close</button></div>`); return; }
  const s=data.summary;
  const occ = s.rooms_total ? Math.round(s.rooms_occupied/s.rooms_total*100) : 0;
  const stat=(v,l)=>`<div class="ins-stat"><div class="v num">${v}</div><div class="l">${l}</div></div>`;
  const badge={out:'#e5484d',soon:'#f5a623',low:'#f5a623',spike:'#d6409f',expire:'#3b82f6'};
  const alertsHTML = data.alerts.length
    ? data.alerts.map(a=>`<div class="ins-alert"><span class="d" style="background:${badge[a.level]||'#888'}"></span><span>${esc(a.msg)}</span></div>`).join('')
    : `<div class="ins-ok">✓ All good — no alerts right now.</div>`;
  openModal(`
    <h3>Insights</h3>
    <p class="desc">This month's money and electricity, plus anything that needs your attention. Predictions learn from each room's real usage.</p>
    <div class="ins-grid">
      ${stat(idr(s.revenue_month), 'Collected this month')}
      ${stat(s.rooms_occupied+'/'+s.rooms_total, 'Rooms occupied ('+occ+'%)')}
      ${stat(kwh(s.kwh_delivered_month)+' kWh', 'Electricity sold')}
      ${stat(kwh(s.kwh_used_month)+' kWh', 'Electricity used')}
    </div>
    <div class="ins-head">Alerts</div>
    <div class="ins-alerts">${alertsHTML}</div>
    <div class="row"><button class="btn primary" onclick="closeModal()">Done</button></div>`);
}

/* ---------------- Payment (QRIS) ---------------- */
let pendingQris=null;
async function openPaymentSetup(){
  pendingQris=null;
  let p={qris:null,payment_note:''};
  try{ p=await api('GET','/api/owner/payment'); }catch{}
  openModal(`
    <h3>Payment setup</h3>
    <p class="desc">Upload your QRIS so tenants can scan and pay you directly. The money goes to your account — it never passes through anyone else.</p>
    <label>Your QRIS image</label>
    <div style="margin:6px 0">
      <img id="p_preview" src="${p.qris||''}" style="${p.qris?'':'display:none;'}max-width:180px;border-radius:12px;border:1px solid var(--line)" />
    </div>
    <input type="file" accept="image/*" id="p_file" onchange="loadQrisFile(event)" style="font-size:13px" />
    <label style="margin-top:14px">Note to tenants (optional)</label>
    <input id="p_note" placeholder="e.g. Setelah bayar, kirim bukti ke WA 08xx" value="${esc(p.payment_note||'')}" />
    <div class="row">
      <button class="btn ghost" onclick="closeModal()">Cancel</button>
      <button class="btn primary" onclick="savePayment()">Save</button>
    </div>`);
}
function loadQrisFile(e){
  const f=e.target.files[0]; if(!f) return;
  if(f.size>2*1024*1024){ toast('Image too big (max 2MB)'); return; }
  const r=new FileReader();
  r.onload=()=>{ pendingQris=r.result; const img=document.getElementById('p_preview'); img.src=r.result; img.style.display='block'; };
  r.readAsDataURL(f);
}
async function savePayment(){
  const payload={ payment_note: document.getElementById('p_note').value };
  if(pendingQris) payload.qris=pendingQris;
  try{ await api('POST','/api/owner/payment',payload); closeModal(); toast('Payment info saved'); }
  catch(e){ toast(e.message); }
}

function copyText(t){ navigator.clipboard?.writeText(t).then(()=>toast('Copied')).catch(()=>toast('Copy failed')); }

/* ---------------- Tuya connection ---------------- */
async function openTuyaSetup(){
  let st={configured:false,region:'us',access_id_hint:''};
  try{ st=await api('GET','/api/owner/tuya'); }catch{}
  openModal(`
    <h3>Connect your Tuya device</h3>
    <p class="desc">Paste the two keys from your Tuya IoT project, save, then test a device. The app detects the rest for you.</p>
    <div style="font-size:12.5px;margin-bottom:6px;color:${st.configured?'var(--ok)':'var(--ink-soft)'}">
      ${st.configured?('✓ Keys saved ('+esc(st.access_id_hint)+')'):'No keys saved yet'}
    </div>
    <label>Access ID / Client ID</label>
    <input id="t_id" placeholder="${st.access_id_hint?esc(st.access_id_hint):'from your Tuya Cloud project'}" />
    <label>Access Secret / Client Secret</label>
    <input id="t_secret" type="password" placeholder="${st.configured?'leave blank to keep current':''}" />
    <label>Data center</label>
    <select id="t_region">
      <option value="us">Western America (us)</option>
      <option value="cn">China (cn)</option>
      <option value="eu">Europe (eu)</option>
      <option value="in">India (in)</option>
    </select>
    <button class="btn primary" style="width:100%;justify-content:center;margin-top:16px" onclick="saveTuyaKeys()">Save keys</button>
    <details class="adv" open style="margin-top:18px">
      <summary>Test a device</summary>
      <label>Tuya device ID</label>
      <input id="t_dev" placeholder="from the Smart Life app" />
      <button class="btn" style="width:100%;justify-content:center;margin-top:12px" onclick="testTuyaDevice()">Test device</button>
      <div id="t_result"></div>
    </details>
    <button class="btn ghost" style="width:100%;justify-content:center;margin-top:12px" onclick="closeModal()">Close</button>`);
  const sel=document.getElementById('t_region'); if(sel) sel.value=st.region||'us';
}
async function saveTuyaKeys(){
  const access_id=document.getElementById('t_id').value.trim();
  const access_secret=document.getElementById('t_secret').value;
  const region=document.getElementById('t_region').value;
  if(!access_id && !access_secret){ toast('Paste your keys first'); return; }
  try{ await api('POST','/api/owner/tuya',{access_id,access_secret,region}); toast('Keys saved'); }
  catch(e){ toast(e.message); }
}
async function testTuyaDevice(){
  const device_id=document.getElementById('t_dev').value.trim();
  const box=document.getElementById('t_result');
  if(!device_id){ toast('Enter a device ID'); return; }
  box.innerHTML='<div class="hint" style="margin-top:12px">Testing…</div>';
  try{
    const r=await api('POST','/api/owner/tuya/test',{device_id});
    const d=r.detected;
    const dps=(r.datapoints||[]).map(x=>`<div style="display:flex;justify-content:space-between;font-size:12px;padding:3px 0;border-bottom:1px solid var(--line)"><span style="color:var(--ink-soft)">${esc(x.code)}</span><span class="num">${typeof x.value==='boolean'?(x.value?'on':'off'):esc(x.value)}</span></div>`).join('');
    const roomOpts=ROOMS.map(rm=>`<option value="${rm.id}">${esc(rm.name)}</option>`).join('');
    box.innerHTML=`
      <div class="preview" style="margin-top:14px;background:#ecfdf5;border-color:#a7f3d0;color:#047857">
        ✓ Connected${r.device?(' · '+esc(r.device.name)+(r.device.online?' (online)':' (offline)')):''}<br>
        Power switch: <b>${esc(d.switch_code)}</b> · Energy: <b>${esc(d.energy_code)}</b>
      </div>
      <details class="adv" style="margin-top:10px"><summary>See all readings (${(r.datapoints||[]).length})</summary>${dps}</details>
      <label style="margin-top:14px">Attach this device to:</label>
      <select id="t_room">${roomOpts||'<option value="">No rooms yet — add one first</option>'}</select>
      <button class="btn primary" style="width:100%;justify-content:center;margin-top:12px"
        onclick='attachDevice("${esc(device_id)}", ${JSON.stringify(d)})'>Attach to room</button>`;
  }catch(e){
    box.innerHTML=`<div class="preview" style="margin-top:14px;background:#fef2f2;border-color:#fecaca;color:#b91c1c">✕ ${esc(e.message)}</div>`;
  }
}
async function attachDevice(deviceId, d){
  const sel=document.getElementById('t_room');
  const roomId=sel&&sel.value;
  if(!roomId){ toast('Add a room first'); return; }
  try{
    await api('PATCH','/api/owner/rooms/'+roomId,{
      tuya_device_id:deviceId, switch_code:d.switch_code, energy_code:d.energy_code, energy_divisor:d.energy_divisor
    });
    toast('Device linked to room'); closeModal(); loadRooms();
  }catch(e){ toast(e.message); }
}

/* ---------------- boot ---------------- */
(async function(){
  if(TOKEN){
    try{ const {rooms}=await api('GET','/api/owner/rooms'); ROOMS=rooms;
      $('#loginView').style.display='none'; $('#appView').style.display='block'; render();
    }catch{ logout(); }
  }
  // submit on Enter in login
  ['u','p'].forEach(id=>$('#'+id).addEventListener('keydown',e=>{if(e.key==='Enter')doAuth();}));
})();
</script>
<script>if('serviceWorker' in navigator){window.addEventListener('load',()=>navigator.serviceWorker.register('/sw.js').catch(()=>{}));}</script>
</body>
</html>
