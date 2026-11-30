/* RV Terminal · headless runner.
   Boots the SAME rv_terminal.html the browser runs, in Node, with real fetch — then:
   sbPull() (previous state) → refresh() (Stripe) → sbPush() (Supabase) → pushSync() (bridge).
   Nothing is ported or re-implemented: the app's own code does the work, so the numbers cannot
   drift from what the page shows. Secrets come from env; nothing is written to disk.
     STRIPE_KEY     restricted READ-ONLY Stripe key
     SB_EMAIL / SB_PASSWORD   the Supabase login the browser uses (RLS pins rows to this user)
     BIN_ID / BIN_KEY         jsonbin main bundle + master key (bridge publish)
     STRIPE_FAKE=<export.json> dry-run: serve that export's subs as Stripe pages instead of calling Stripe */
const fs=require('fs'), vm=require('vm'), path=require('path');
const HTML=path.join(__dirname,'..','rv_terminal.html');
const html=fs.readFileSync(HTML,'utf8');
const script=(html.match(/<script>([\s\S]*?)<\/script>/g)||[]).map(x=>x.replace(/<\/?script>/g,'')).join('\n');
const realIds=new Set([...html.matchAll(/id="([^"]+)"/g)].map(m=>m[1]));
const E=process.env, need=k=>{ if(!E[k]) { console.error('missing env '+k); process.exit(2); } return E[k]; };
const fake=E.STRIPE_FAKE||null;
const STRIPE_KEY=fake? 'rk_test_fake' : need('STRIPE_KEY');
const SB_EMAIL=need('SB_EMAIL'), SB_PASSWORD=need('SB_PASSWORD'), BIN_ID=need('BIN_ID'), BIN_KEY=need('BIN_KEY');

/* ---- DOM stub (same shape the render harness has proven against the whole app) ---- */
const made={};
function El(id){ this.id=id; this._html=''; this._text=''; this.style={}; this.dataset={}; this.value=''; this.checked=false;
  this.classList={add(){},remove(){},toggle(){},contains(){return false}}; this.children=[]; this.hidden=false; this.disabled=false; }
Object.defineProperty(El.prototype,'innerHTML',{get(){return this._html},set(v){this._html=String(v)}});
Object.defineProperty(El.prototype,'textContent',{get(){return this._text},set(v){this._text=String(v)}});
El.prototype.querySelectorAll=function(){ return []; }; El.prototype.querySelector=function(s){ return new El('q'+s); };
['appendChild','prepend','remove','scrollIntoView','setAttribute','removeAttribute','addEventListener','focus','blur','click','insertAdjacentHTML'].forEach(k=>{ El.prototype[k]=function(){}; });
El.prototype.getAttribute=()=>null; El.prototype.closest=()=>null;
El.prototype.getBoundingClientRect=()=>({width:900,height:400,top:0,left:0,right:900,bottom:400});
El.prototype.getContext=()=>({ createLinearGradient:()=>({addColorStop(){}}), canvas:{width:900,height:400} });
const document={ getElementById(id){ return realIds.has(id)? (made[id]||(made[id]=new El(id))) : null; },
  querySelector(s){ const m=/#([A-Za-z0-9_-]+)/.exec(s); return m? (document.getElementById(m[1])||new El('missing')) : new El('q'); },
  querySelectorAll(){ return []; }, createElement(){ return new El('new'); }, addEventListener(){},
  body:new El('body'), documentElement:new El('html'), head:{appendChild(){}}, title:'', readyState:'complete' };
const mem={};
const localStorage={ getItem:k=>Object.prototype.hasOwnProperty.call(mem,k)? mem[k]:null, setItem:(k,v)=>{mem[k]=String(v)}, removeItem:k=>{delete mem[k]}, clear(){}, get length(){return Object.keys(mem).length} };
/* ---- warm state between ticks ----------------------------------------------------------
   This process is recreated every 15 minutes, so it used to re-download the whole of Postgres
   each time just to have something to merge into: rv_subs (~1.7 MB) + rv_sessions (~2.3 MB),
   96 times a day. That is ~11 GB of egress a month against a 5 GB free-tier allowance, and it
   is what put the org 9.46 GB into its quota in ten days (12 Sep 2026).
   The loop reuses one workspace, so keep the store on disk between ticks and pull lean.
   Secrets are NEVER part of it — the seeds below are re-applied from env after the load. */
const STATE=path.join(E.RUNNER_TEMP||require('os').tmpdir(), 'rv-runner-state.json');
const STATE_MAX_AGE=6*3600*1000;      /* older than this, take the full pull again */
let warm=false;
try{
  const st=fs.statSync(STATE);
  if(Date.now()-st.mtimeMs < STATE_MAX_AGE){
    const saved=JSON.parse(fs.readFileSync(STATE,'utf8'));
    if(saved && typeof saved==='object'){
      Object.keys(saved).forEach(k=>{ mem[k]=saved[k]; });
      warm=!!(mem.rv_subs && mem.rv_sessions);
    }
  }
}catch(e){ warm=false; }
function saveState(){
  try{
    const out={}; Object.keys(mem).forEach(k=>{ if(k!=='rv_settings' && k!=='rv_sb') out[k]=mem[k]; });
    fs.writeFileSync(STATE, JSON.stringify(out));
    return true;
  }catch(e){ return false; }
}
/* seed the settings the app reads at load — exactly what the browser has in localStorage.
   These carry the secrets and must always win over anything restored above. */
/* 28 Nov 2026: jsonbin ran out of requests on 27 Nov. Every 5-minute tick spent ~5 of them (boot pull,
   pre-publish read, publish, links/profit/email-flag reads), ~1,500 a day. The bridge is read by the morning
   desk and analysis chats, never by the terminal itself (that reads Supabase), so it is published on the
   :02 and :32 ticks only. On the other ticks the app gets no jsonbin key at all, so it makes no jsonbin calls. */
const _bd=new Date(), BRIDGE_TICK = E.BRIDGE==='1' || (_bd.getUTCMinutes()%30 < 5);
mem.rv_settings=JSON.stringify(BRIDGE_TICK? {key:STRIPE_KEY, binId:BIN_ID, binKey:BIN_KEY, autoRefresh:false} : {key:STRIPE_KEY, autoRefresh:false});
mem.rv_sb=JSON.stringify({email:SB_EMAIL, password:SB_PASSWORD, remember:true, auto:true});
function Chart(){ this.destroy=()=>{}; this.resize=()=>{}; this.update=()=>{}; this.data={datasets:[]}; }
Chart.getChart=()=>null; Chart.register=()=>{};

/* ---- fetch: real, except a dry run answers Stripe from an export ---- */
let stripeCalls=0, jsonbinCalls=0, jsonbinBlocked=0;
/* 28 Nov 2026: 600,000 jsonbin requests went in under three months (packs never reset). Hard ceiling per
   tick, and the count goes in the run log, so a loop can never empty a pack again. */
const JSONBIN_MAX=Number(E.JSONBIN_MAX)||14;   /* a clean bridge tick makes about 8 */
const realFetch=globalThis.fetch;
async function fetchX(url,opt){
  const u=String(url);
  if(u.startsWith('https://api.jsonbin.io')){
    if(jsonbinCalls>=JSONBIN_MAX){ jsonbinBlocked++; return new Response(JSON.stringify({message:'runner jsonbin ceiling'}),{status:429,headers:{'content-type':'application/json'}}); }
    jsonbinCalls++;
  }
  if(u.startsWith('https://api.stripe.com')){ stripeCalls++;
    if(!fake) return realFetch(url,opt);
    const ex=JSON.parse(fs.readFileSync(fake,'utf8'));
    const q=new URL(u).searchParams, after=q.get('starting_after');
    if(u.includes('/v1/subscriptions')){
      /* the export holds SLIMMED subs; hand back rows shaped enough for slimSub to re-slim */
      const rows=(ex.subs||[]).map(s=>({id:s.id, customer:{id:s.cust, email:s.cemail, name:s.cname}, status:s.status,
        created:Math.floor(s.created/1000), current_period_end:s.cpe? Math.floor(s.cpe/1000):null, canceled_at:s.canceled? Math.floor(s.canceled/1000):null,
        cancel_at_period_end:!!s.cape, trial_end:s.trialEnd? Math.floor(s.trialEnd/1000):null, pause_collection:s.paused?{}:null,
        cancellation_details:s.reason?{reason:s.reason}:null, discounts:[], items:{data:[{price:{unit_amount:Math.round((s.gross||s.monthly||0)*100), currency:s.eur?'eur':'gbp', recurring:{interval:'month',interval_count:1}, product:s.prod}}]},
        metadata:{}, latest_invoice:(s.status==='incomplete'||s.status==='incomplete_expired')? null
          : {id:'in_fake_'+s.id, status:'paid', paid:true, amount_paid:Math.round((s.gross||s.monthly||0)*100), currency:s.eur?'eur':'gbp',
             created:Math.floor(s.created/1000), status_transitions:{paid_at:Math.floor(s.created/1000)}, lines:{data:[]}}}));
      const i=after? rows.findIndex(r=>r.id===after)+1 : 0, page=rows.slice(i,i+100);
      return new Response(JSON.stringify({data:page, has_more:i+100<rows.length}),{status:200,headers:{'content-type':'application/json'}}); }
    return new Response(JSON.stringify({data:[],has_more:false}),{status:200,headers:{'content-type':'application/json'}}); }
  return realFetch(url,opt);
}

const win={};
const ctx=vm.createContext(Object.assign(win,{ Chart, document, localStorage, navigator:{clipboard:{writeText:()=>Promise.resolve()},userAgent:'node'},
  location:{hash:'',href:'http://x/',replace(){}}, history:{replaceState(){}}, console,
  setTimeout, clearTimeout, setInterval:()=>0, clearInterval(){}, requestAnimationFrame:()=>0,
  matchMedia:()=>({matches:false,addEventListener(){},addListener(){}}), getComputedStyle:()=>({getPropertyValue:()=>''}),
  fetch:fetchX, TextEncoder, TextDecoder, devicePixelRatio:1, AbortController, Response, URL, Headers,
  alert(){}, confirm:()=>true, prompt:()=>null, addEventListener(){}, removeEventListener(){}, dispatchEvent(){} }));
/* real-run overrides on top of the proven harness context */
Object.assign(ctx,{ fetch:fetchX, setTimeout, clearTimeout, Intl, crypto, Response, URL, URLSearchParams, Headers, AbortController,
  /* Node has no IndexedDB. The app's idb layer already falls back to memory when open() fails;
     this shim makes it fail QUIETLY instead of printing three stack traces per save. */
  indexedDB:{ open(){ const req={}; setTimeout(()=>{ req.error=new Error('no IndexedDB in headless'); if(req.onerror) req.onerror({target:req}); },0); return req; } },
  TextEncoder, TextDecoder, CompressionStream, DecompressionStream, Blob, structuredClone, performance,
  /* zPack()/zUnpack() (the compressed bridge bundle: roster, profit, winback, ledgers) need these —
     without them every publish since the runner went live carried z:null */
  btoa, atob,
  location:{hash:'',href:'headless',search:'',pathname:'/'}, alert(){}, confirm:()=>false, prompt:()=>null });
ctx.window=ctx; ctx.self=ctx; ctx.globalThis=ctx;
const t0=Date.now(), log=m=>console.log(new Date().toISOString().slice(11,19)+'  '+m);
try{ vm.runInContext(script, ctx, {timeout:120000}); }catch(e){ console.error('boot failed: '+e.message); process.exit(1); }
/* 28 Nov 2026 (later): THE jsonbin drain. Every jset() on a synced key calls scheduleSync(), which in the
   runner queues a full bridge publish 4 s later (a read + a ~500 KB write). A refresh writes dozens of keys
   over a few minutes, so one tick published the bridge ~50 times: the log showed 102 jsonbin calls in a
   single run. Only the explicit pushSync() below, after Supabase is saved, is the publish that matters.
   So the debounced one is switched off for every tick (on non-bridge ticks it would otherwise fall through
   to an extra sbPush() racing the explicit one). */
try{ vm.runInContext('scheduleSync=function(){}; try{ clearTimeout(syncTimer); }catch(e){}', ctx); }catch(e){}

(async()=>{
  const run=(code)=>vm.runInContext(code, ctx);
  const out={startedAt:new Date(t0).toISOString(), dryRun:!!fake};
  try{
    log('signing in to Supabase');
    await run("sbAuth({grant:'password', payload:{email:S.sb.email, password:S.sb.password}})");
    /* warm = this workspace already holds subs/sessions from an earlier tick, so only the small
       human-owned tables need fetching (settings, marks, recovery, forecasts, the email log). */
    log(warm? 'pulling changes only (warm state)' : 'pulling previous state (cold)');
    out.warm=warm;
    out.pulled=await run(warm? 'sbPull({lean:true})' : 'sbPull()');
    /* The app runs its expensive 6-hourly "slow lane" (catalogs, invoice sweep, nested decline-code
       expand) whenever window._rvSlowAt is older than 6h — and a fresh Node process always starts at 0,
       so the FIRST run took 8m23s and every scheduled run would have too. 96 x 8 min a day blows the
       free Actions minutes. Take the slow lane only on the first tick of every 6th hour. */
    const d=new Date(), SLOW = E.SLOW==='1' || (d.getUTCHours()%6===0 && d.getUTCMinutes()>=5 && d.getUTCMinutes()<10);   /* 2 Nov 2026: 5-minute slots, so only the :07 tick */
    run('window._rvSlowAt = '+(SLOW? 0 : Date.now())+';');
    out.lane = SLOW? 'slow (6-hourly full pass)' : 'fast';
    log('refreshing from Stripe · '+out.lane+(fake?' (FAKE: '+path.basename(fake)+')':'')); await run('refresh()');
    out.subs=run('S.subs.length'); out.stripeCalls=stripeCalls;
    /* 30 Nov 2026: cancels made after 29 Nov ~16:30 never reached Supabase. The runner HAD them from Stripe,
       but its own copy of "what Supabase holds" (the warm baseline the push diffs against) already said
       cancelled, so the row was never sent again. Every 15 minutes, check the open subscriptions against what
       Supabase really holds (one small read, ~75 KB) and re-send any row that differs. Self-healing, and the
       count goes in the log: "resent" should fall to 0 on the next check once the rows have landed. */
    const RECONCILE = E.RECONCILE==='1' || (d.getUTCMinutes()%15 < 5) || !warm;
    if(RECONCILE){ try{ out.reconcile=await run(`(async function(){
      const r=await sbPage('rv_subs','id,status,cape:data->cape,ca:data->cancelAt,cr:data->cancelRequested,pz:data->paused','status=in.(active,past_due,trialing,paused,incomplete,unpaid)', 5000);
      const by={}; (S.subs||[]).forEach(x=>{ if(x&&x.id) by[x.id]=x; }); const n=v=>v==null? null : Number(v), bad=[];
      (r||[]).forEach(x=>{ const s=by[x.id]; if(!s) return;
        if(s.status!==x.status || !!s.cape!==!!x.cape || n(s.cancelAt)!==n(x.ca) || n(s.cancelRequested)!==n(x.cr) || !!s.paused!==!!x.pz) bad.push(x.id); });
      if(typeof _sbBase!=='undefined' && _sbBase && _sbBase.rv_subs) bad.forEach(id=>{ delete _sbBase.rv_subs[id]; });
      return {checked:(r||[]).length, resent:bad.length}; })()`); }catch(e){ out.reconcile='failed: '+e.message; } } out.mrr=run('Math.round(mrrAt(liveSubsList(), Date.now()))');
    /* SB_DRY=1: sign in + pull only. A dry run must NEVER upsert an old export over the live rows. */
    if(E.SB_DRY){ log('SB_DRY set — skipping sbPush()'); out.pushed='skipped (dry)'; }
    else { log('pushing to Supabase'); out.pushed=await run('sbPush()'); }
    /* 23 Sep 2026: pushSync() swallows a failed jsonbin PUT (a Cloudflare 522 for over 40 min that
       day) and returns false, and this line ignored the return - so three ticks printed ok:true while
       the bridge sat 45 min stale and nothing in the log said so. Supabase is the source of truth, so a
       bridge miss must not fail the tick; it must be VISIBLE. */
    if(!BRIDGE_TICK){ log('bridge publishes on the :02 and :32 ticks only - skipped'); out.bridge='skipped (not a bridge tick)'; }
    else { log('publishing bridge'); out.bridge=await run('pushSync()'); }
    if(out.bridge===false){
      /* say WHY (pushSync only writes the reason to the status line) and try once more after a
         pause - 23 Sep 2026 the PUT failed from two different runner VMs while the same 473 KB
         body went through from a laptop in 2.4 s, so a second attempt is cheap and often enough */
      out.bridgeError=run("(document.getElementById('syncStatus')||{}).textContent||''");
      log('::warning::bridge publish failed: '+out.bridgeError+' - retrying once in 20 s');
      await new Promise(r=>setTimeout(r,20000));
      out.bridge=await run('pushSync()');
      if(out.bridge===false){ out.bridgeError=run("(document.getElementById('syncStatus')||{}).textContent||''"); log('::warning::bridge publish failed again: '+out.bridgeError+' - Supabase is current, the bridge is stale until the next tick'); }
      else log('bridge published on the retry');
    }
    out.jsonbinCalls=jsonbinCalls; if(jsonbinBlocked) out.jsonbinBlocked=jsonbinBlocked;
    out.weekly=run('(function(){ try{ const W=weeklyState(); return {week:W.weekStart, locked:!!(W.locked&&W.locked.lockedAt)}; }catch(e){ return {err:e.message}; } })()');
    out.ok=true;
  }catch(e){ out.ok=false; out.error=e.message; out.stack=String(e.stack||'').split('\n').slice(0,4).join(' | '); }
  /* only keep state from a run that actually completed, so a half-finished tick can never
     become the warm baseline the next one trusts */
  out.stateSaved = out.ok? saveState() : false;
  out.seconds=Math.round((Date.now()-t0)/1000);
  console.log(JSON.stringify(out,null,1)); process.exit(out.ok?0:1);
})();
