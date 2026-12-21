/* Math Hub: opt-in private GitHub backup. Existing local storage stays authoritative offline. */
(() => {
  'use strict';
  const API = 'https://api.github.com';
  const FILE = 'math-hub-attempts.json.gz';
  const SETTINGS = 'ink-cloud-v1-repo';
  const SESSION = 'ink-cloud-v1-token';
  const SEEN = 'ink-cloud-v1-baseline:';
  const MAX_BYTES = 15 * 1024 * 1024;
  const MAX_JSON = 80 * 1024 * 1024;
  const encoder = new TextEncoder(), decoder = new TextDecoder('utf-8', {fatal: true});
  const digestCache = new Map();
  const empty = () => ({version: 1, records: [], sheets: [], assets: {}});
  const safeRead = (storage,key) => { try { return storage.getItem(key) || ''; } catch { return ''; } };
  const safeWrite = (storage,key,value) => { try { value ? storage.setItem(key,value) : storage.removeItem(key); } catch {} };
  function canonical(x) {
    if (x === null || typeof x !== 'object') return JSON.stringify(x);
    if (Array.isArray(x)) return '['+x.map(v=>canonical(v) ?? 'null').join(',')+']';
    return '{'+Object.keys(x).filter(k=>x[k]!==undefined).sort().map(k=>JSON.stringify(k)+':'+canonical(x[k])).join(',')+'}';
  }
  async function hash(text) {
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(text))),b=>b.toString(16).padStart(2,'0')).join('');
  }
  async function imageKey(value) {
    if (typeof value !== 'string' || !/^data:image\/(?:png|jpeg|webp);base64,/.test(value)) throw Error('Unsupported worksheet image. Use the local backup instead.');
    if (!digestCache.has(value)) {
      if (digestCache.size >= 250) digestCache.clear();
      digestCache.set(value, hash(value));
    }
    return digestCache.get(value);
  }
  function cleanAttempt(a) {
    const next = {...a};
    if (a.review) {
      next.review = Object.fromEntries(Object.entries(a.review).filter(([,r])=>r && (r.flag || r.note || (r.result && r.result !== 'Unrated'))));
      if (!Object.keys(next.review).length) delete next.review;
    }
    return next;
  }
  async function packImages(obj, assets) {
    if (!Array.isArray(obj.images)) throw Error('Invalid worksheet layout.');
    const refs = [];
    for (const value of obj.images) {
      if (!value) { refs.push(null); continue; }
      const key = await imageKey(value); assets[key] = value; refs.push(key);
    }
    return {...obj,images:refs};
  }
  async function pack(state) {
    const payload = empty(), needed = new Set((state.archive || []).map(a=>a.chapter));
    for (const a of state.archive || []) {
      const attempt = await packImages(cleanAttempt(a),payload.assets);
      payload.records.push({hash:await hash(canonical(attempt)),attempt});
    }
    for (const s of state.custom || []) if (needed.has(s.id)) payload.sheets.push(await packImages(s,payload.assets));
    return payload;
  }
  function unpackImages(obj,assets) {
    if (!Array.isArray(obj.images)) throw Error('Invalid cloud worksheet.');
    return {...obj,images:obj.images.map(key=>{
      if (key === null) return '';
      const img=assets[key];
      if (!/^[0-9a-f]{64}$/.test(key) || typeof img !== 'string' || !/^data:image\/(?:png|jpeg|webp);base64,/.test(img)) throw Error('Cloud backup is missing a worksheet image.');
      return img;
    })};
  }
  async function validate(payload) {
    if (!payload || payload.version !== 1 || !Array.isArray(payload.records) || !Array.isArray(payload.sheets) || !payload.assets || typeof payload.assets !== 'object') throw Error('This is not a Math Hub cloud backup.');
    const ids=new Set();
    for (const rec of payload.records) {
      if (typeof rec?.attempt?.id!=='string' || !rec.attempt.id || ids.has(rec.attempt.id) || rec.hash !== await hash(canonical(rec.attempt))) throw Error('Cloud backup integrity check failed. Your local attempts have not been changed.');
      ids.add(rec.attempt.id); unpackImages(rec.attempt,payload.assets);
    }
    for (const s of payload.sheets) unpackImages(s,payload.assets);
    for (const [key,img] of Object.entries(payload.assets)) if (key !== await imageKey(img)) throw Error('Cloud worksheet image integrity check failed.');
    return payload;
  }
  async function merge(local,remote,baseline) {
    const records=new Map(remote.records.map(r=>[r.attempt.id,r]));
    for (const r of local.records) {
      const id=r.attempt.id, other=records.get(id), old=baseline[id];
      if (!other || other.hash===r.hash || old===other.hash) { records.set(id,r); continue; }
      if (old===r.hash) continue; // no local edits since the last sync
      // If both devices edited the same attempt, preserve both versions rather than lose feedback.
      const copyId=id+'-conflict-'+r.hash.slice(0,16);
      if (!records.has(copyId)) {
        const attempt={...r.attempt,id:copyId,title:r.attempt.title+' (conflict copy)'};
        records.set(copyId,{attempt,hash:await hash(canonical(attempt))});
      }
    }
    const sheets=new Map(remote.sheets.map(s=>[s.id,s]));
    for (const s of local.sheets) if (!sheets.has(s.id) || s.images.length>sheets.get(s.id).images.length) sheets.set(s.id,s);
    const allAssets={...remote.assets,...local.assets}, assets=Object.create(null);
    for (const obj of [...Array.from(records.values(),r=>r.attempt),...sheets.values()]) for (const key of obj.images) if (key!==null) assets[key]=allAssets[key];
    return {version:1,records:Array.from(records.values()),sheets:Array.from(sheets.values()),assets};
  }
  async function gzip(payload) {
    const json=JSON.stringify(payload), bytes=encoder.encode(json);
    if (bytes.byteLength>MAX_JSON) throw Error('Cloud backup is too large. Local work is intact; export a workbook backup.');
    const compressed=await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
    if (compressed.byteLength>MAX_BYTES) throw Error('Cloud backup reached its 15 MB limit. Your local attempts remain saved.');
    return new Uint8Array(compressed);
  }
  async function gunzip(bytes) {
    if (bytes.byteLength>MAX_BYTES) throw Error('Cloud backup exceeds the supported size.');
    const reader=new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
    const chunks=[]; let total=0;
    try {
      while (true) {const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>MAX_JSON)throw Error('Cloud backup exceeds the decompressed size limit.');chunks.push(value);}
    } finally {await reader.cancel().catch(()=>{});reader.releaseLock();}
    const whole=new Uint8Array(total);let offset=0;for(const c of chunks){whole.set(c,offset);offset+=c.byteLength;}
    return validate(JSON.parse(decoder.decode(whole)));
  }
  const toBase64=bytes=>{let text='';for(let i=0;i<bytes.length;i+=32768)text+=String.fromCharCode(...bytes.subarray(i,i+32768));return btoa(text);};
  const fromBase64=text=>Uint8Array.from(atob(text.replace(/\s/g,'')),c=>c.charCodeAt(0));
  const sizeText=bytes=>bytes<1024?bytes+' B':bytes<1024*1024?(bytes/1024).toFixed(1)+' KB':(bytes/1024/1024).toFixed(1)+' MB';
  function signature(p) {return canonical({records:p.records.map(r=>[r.attempt.id,r.hash]).sort((a,b)=>a[0].localeCompare(b[0])),sheets:p.sheets.slice().sort((a,b)=>a.id.localeCompare(b.id)),assets:Object.keys(p.assets).sort()});}
  function baselineMap(payload) {return Object.fromEntries(payload.records.map(r=>[r.attempt.id,r.hash]));}

  // Export pure helpers only to a test environment; the live workbook is never stored in global settings.
  if (typeof document==='undefined') {
    if (typeof module!=='undefined') module.exports={pack,merge,gzip,gunzip,unpackImages,signature,baselineMap,empty};
    return;
  }
  if (typeof $!=='function'||typeof indexedDB==='undefined'||!window.crypto?.subtle||typeof CompressionStream!=='function') return;
  const style=document.createElement('style');style.textContent=`#cloudOpen{white-space:nowrap}#cloudDialog{width:min(535px,94vw);border:1px solid #cbd0c4;border-radius:14px;padding:20px;color:#20231f;background:#f7f8f4}#cloudDialog::backdrop{background:#18231d99}#cloudDialog h2{margin:0;font-size:22px}#cloudDialog p{line-height:1.5;margin:10px 0}#cloudDialog label{display:block;margin:12px 0;font-weight:600}#cloudDialog input{width:100%;padding:10px;border:1px solid #cbd0c4;border-radius:8px;background:white;color:#20231f;margin-top:5px}#cloudDialog .cloudHeading,#cloudDialog .cloudActions{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}#cloudDialog .cloudActions{justify-content:flex-start;margin-top:14px}#cloudDialog .cloudStatus{border:1px solid #ccd7c3;border-radius:9px;padding:12px;background:white;overflow-wrap:anywhere}#cloudDialog a{color:#355916}#cloudDialog ol{padding-left:24px;line-height:1.5}#cloudDialog details{margin:14px 0}`;document.head.append(style);
  const openBtn=document.createElement('button');openBtn.id='cloudOpen';openBtn.textContent='Cloud sync';openBtn.title='Sync saved attempts with your other devices';document.querySelector('header').append(openBtn);
  const dialog=document.createElement('dialog');dialog.id='cloudDialog';
  dialog.innerHTML=`<div class="cloudHeading"><h2>Cloud sync</h2><button id="cloudClose" aria-label="Close cloud sync">Close</button></div><p>Keep your saved attempts on this laptop and other devices. Drafts stay local.</p><p class="cloudStatus" id="cloudState" role="status" aria-live="polite">Not connected. Your attempts are still saved on this device.</p><label>Private storage repository <input id="cloudRepo" type="text" autocomplete="off" placeholder="your-name/math-hub-private-sync" spellcheck="false"></label><label>Fine-grained GitHub access token <input id="cloudToken" type="password" autocomplete="off" placeholder="Enter your token here"></label><div class="cloudActions"><button id="cloudConnect" class="active">Connect &amp; sync</button><button id="cloudNow" disabled>Sync now</button><button id="cloudDisconnect" disabled>Disconnect</button></div><details><summary>One-time setup</summary><ol><li><a href="https://github.com/new?name=math-hub-private-sync" target="_blank" rel="noopener noreferrer">Create a private repository</a> (name it <b>math-hub-private-sync</b> and select Add a README).</li><li><a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer">Create a fine-grained token</a> for only that repository. Grant Contents: Read and write.</li><li>Enter the repository name and token above, then connect on each device. Keep the token private; it is never saved in the code or uploaded with your attempts.</li></ol></details><p style="font-size:13px;color:#566052">Automatic sync runs while this tab is open. Your token is retained only for this browser session. A cloud backup stores one copy of each worksheet image and is compressed; the existing local backup is unaffected.</p>`;
  document.body.append(dialog);
  const el=id=>document.getElementById(id), repoInput=el('cloudRepo'), tokenInput=el('cloudToken');
  let repo=safeRead(localStorage,SETTINGS), token=safeRead(sessionStorage,SESSION), branch='', busy=false, timer, generation=0, cache=null, syncAgain=false;
  repoInput.value=repo||'Arielgohsihua/math-hub-private-sync';
  function status(message,connected=!!token) {el('cloudState').textContent=message;openBtn.textContent=connected?'Cloud sync · on':'Cloud sync';el('cloudNow').disabled=!connected||busy;el('cloudDisconnect').disabled=!connected;el('cloudConnect').disabled=busy;}
  function authHeaders(accept='application/vnd.github+json') {return {'Authorization':'Bearer '+token,'Accept':accept,'X-GitHub-Api-Version':'2022-11-28'};}
  async function request(path,{method='GET',body,accept,etag}={}) {
    const headers=authHeaders(accept);if(body!==undefined)headers['Content-Type']='application/json';if(etag)headers['If-None-Match']=etag;
    const response=await fetch(API+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body),cache:'no-store',redirect:'error',signal:AbortSignal.timeout(30000)});
    if(response.status===401)throw Error('GitHub token expired or is invalid. Reconnect with a new token.');
    if(response.status===403||response.status===429)throw Error('GitHub rejected the request or rate-limited it. Check token permissions and try later.');
    if(response.status!==304 && response.status!==404 && !response.ok && response.status!==409 && response.status!==422)throw Error('GitHub Sync error ('+response.status+'). Your attempts are safe locally.');
    return response;
  }
  const path=()=>'/repos/'+repo.split('/').map(encodeURIComponent).join('/');
  async function verifyRepo(){
    const res=await request(path());if(!res.ok)throw Error('Private storage repository not found. Check its name and token access.');const info=await res.json();
    if(info.private!==true)throw Error('Choose a private repository; practice attempts must not be published with the website.');
    if(info.archived||info.disabled||!info.default_branch)throw Error('Choose an active repository initialized with a README.');
    branch=info.default_branch;
  }
  async function fetchCloud(){
    const url=path()+'/contents/'+FILE+'?ref='+encodeURIComponent(branch);
    const response=await request(url,{etag:cache?.etag});
    if(response.status===304&&cache)return cache;
    if(response.status===404){cache={payload:empty(),sha:null,etag:null,bytes:0};return cache;}
    if(!response.ok)throw Error('Could not read cloud backup.');
    const meta=await response.json();if(meta.type!=='file'||!meta.sha||meta.size>MAX_BYTES)throw Error('Unexpected or oversized cloud backup file.');
    let bytes;
    if(meta.encoding==='base64'&&meta.content)bytes=fromBase64(meta.content);
    else {const raw=await request(url,{accept:'application/vnd.github.raw+json'});if(!raw.ok)throw Error('Cloud backup could not be downloaded.');bytes=new Uint8Array(await raw.arrayBuffer());}
    cache={payload:await gunzip(bytes),sha:meta.sha,etag:response.headers.get('etag'),bytes:bytes.byteLength};return cache;
  }
  async function upload(payload,previous){
    const bytes=await gzip(payload),body={message:'Sync Math Hub saved attempts',content:toBase64(bytes),branch};if(previous.sha)body.sha=previous.sha;
    const response=await request(path()+'/contents/'+FILE,{method:'PUT',body});
    if(response.status===409||response.status===422){cache=null;return null;}
    if(!response.ok)throw Error('Could not write the cloud backup. Check Contents write permission.');
    const result=await response.json();cache={payload,sha:result.content?.sha,etag:null,bytes:bytes.byteLength};return cache;
  }
  const loadBaseline=()=>{try{return JSON.parse(safeRead(localStorage,SEEN+repo))||{};}catch{return {};}};
  const saveBaseline=b=>safeWrite(localStorage,SEEN+repo,JSON.stringify(b));
  function readLocal(){return new Promise((resolve,reject)=>{try{const tx=db.transaction('state'),r=tx.objectStore('state').get('workbook');r.onsuccess=()=>resolve(r.result||{archive:[],custom:[],drafts:{}});r.onerror=()=>reject(Error('Device storage could not be read.'));}catch{reject(Error('Device storage is not ready. Reload and try again.'));}});}
  function canApply(){return document.body.classList.contains('library')&&!document.body.classList.contains('bankView');}
  async function applyCloud(initial,payload){
    const decoded=payload.records.map(r=>unpackImages(r.attempt,payload.assets)),sheets=payload.sheets.map(s=>unpackImages(s,payload.assets));
    // Reuse the workbook's existing, strict transfer validator before touching local storage.
    const planned=planTransfer({version:2,archive:decoded,custom:sheets},[],chapters);
    const nextArchive=planned.added.sort((a,b)=>Date.parse(a.date)-Date.parse(b.date)),extras=planned.extras;
    const nextCustom=[...(initial.custom||[]),...extras];
    const before=JSON.stringify({archive:initial.archive||[],custom:initial.custom||[]});
    if(!canApply())return false;
    return new Promise((resolve,reject)=>{
      let skipped=false;const tx=db.transaction('state','readwrite'),os=tx.objectStore('state'),r=os.get('workbook');
      r.onsuccess=()=>{
        const current=r.result||{archive:[],custom:[],drafts:{}};
        if(!canApply()||before!==JSON.stringify({archive:current.archive||[],custom:current.custom||[]})){skipped=true;return;}
        os.put({archive:nextArchive,custom:nextCustom,drafts:current.drafts||{}},'workbook');
      };
      tx.onabort=()=>reject(Error('Unable to save imported attempts on this device. The cloud copy is intact.'));
      tx.oncomplete=()=>{if(skipped){resolve(false);return;}archive=nextArchive;custom=nextCustom;chapters.push(...extras);if(canApply())menu();resolve(true);};
    });
  }
  function schedule(delay=10000){clearTimeout(timer);if(token)timer=setTimeout(()=>{if(document.visibilityState==='visible')sync();},delay);}
  async function sync(){
    if(!token||!repo)return;
    if(busy){syncAgain=true;return;}
    if(!db){schedule(2000);return;}
    if(document.body.classList.contains('bankView')){status('Return to the worksheet menu to sync safely while reviewing attempts.');return;}
    busy=true;const ticket=generation;status('Syncing saved attempts…');
    try{
      await verifyRepo();
      for(let attempt=0;attempt<3;attempt++){
        if(ticket!==generation)return;
        const initial=await readLocal(),local=await pack(initial),remote=await fetchCloud(),base=loadBaseline();
        const merged=await merge(local,remote.payload,base);
        if(ticket!==generation)return;
        let final=remote;
        if(signature(merged)!==signature(remote.payload)) {final=await upload(merged,remote);if(!final)continue;}
        if(ticket!==generation)return;
        let applied=true;
        if(signature(merged)!==signature(local))applied=await applyCloud(initial,merged);
        if(ticket!==generation)return;
        if(applied){saveBaseline(baselineMap(merged));status('Synced '+merged.records.length+' saved attempt(s) · '+sizeText(final.bytes)+' · '+new Date().toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}));}
        else {const common={...base},cloud=baselineMap(merged);for(const r of local.records)if(cloud[r.attempt.id]===r.hash)common[r.attempt.id]=r.hash;saveBaseline(common);status('Cloud backup saved. Return to the menu to receive attempts from your other device.');schedule(15000);}
        return;
      }
      throw Error('Another device is syncing. Try again in a moment.');
    }catch(err){if(ticket===generation)status((err?.message||'Sync failed.')+' Local work is safe.');}
    finally{busy=false;el('cloudNow').disabled=!token;el('cloudConnect').disabled=false;if(syncAgain){syncAgain=false;schedule(2000);}}
  }
  openBtn.onclick=()=>{if(!dialog.open)dialog.showModal();};el('cloudClose').onclick=()=>dialog.close();
  el('cloudConnect').onclick=async()=>{
    const nextRepo=repoInput.value.trim().replace(/^https:\/\/github\.com\//i,'').replace(/\/$/,'');const nextToken=tokenInput.value.trim();
    if(!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(nextRepo))return status('Enter the private repository as owner/name.',false);
    if(!nextToken.startsWith('github_pat_'))return status('Enter a fine-grained GitHub personal access token.',false);
    if(busy)return;generation++;repo=nextRepo;token=nextToken;branch='';cache=null;busy=true;status('Checking private repository…');
    try{await verifyRepo();safeWrite(localStorage,SETTINGS,repo);safeWrite(sessionStorage,SESSION,token);tokenInput.value='';}
    catch(err){token='';branch='';safeWrite(sessionStorage,SESSION,'');status(err.message,false);return;}
    finally{busy=false;el('cloudConnect').disabled=false;}
    if(document.body.classList.contains('bankView'))menu();
    await sync();
  };
  el('cloudNow').onclick=()=>{if(document.body.classList.contains('bankView'))menu();sync();};
  el('cloudDisconnect').onclick=()=>{if(busy)return;generation++;token='';branch='';cache=null;clearTimeout(timer);safeWrite(sessionStorage,SESSION,'');tokenInput.value='';status('Disconnected. Local attempts and the private cloud backup are unchanged.',false);};
  // Listen for archive actions, not pen input. The interval also catches direct IndexedDB saves.
  document.addEventListener('click',e=>{if(e.target.closest('#saveTry,#retryQ,#fresh,#pdf,#restore,#getAttempts,#home'))schedule();},true);
  document.addEventListener('change',e=>{if(e.target.closest('#archive,#restoreFile,#attemptFile'))schedule();},true);
  window.addEventListener('online',()=>schedule(2000));document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')schedule(2000);});
  setInterval(()=>{if(token&&document.visibilityState==='visible'&&!document.body.classList.contains('bankView'))sync();},75000);
  if(repo&&token){status('Connected for this browser session. Checking cloud backup…');schedule(1200);}else status('Not connected. Your attempts are still saved on this device.',false);
})();
